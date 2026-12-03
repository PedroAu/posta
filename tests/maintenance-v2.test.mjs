import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import express from "express";
import { createMaintenanceV2 } from "../server/maintenance-v2.mjs";
import { createV2SendFlow } from "../server/send-v2-flow.mjs";
import { createExperimentalReservedDlqSend } from "../server/intake/dlq-read-reservation.mjs";
import { singleAttemptRetryStrategy } from "../server/intake/single-attempt-retry.mjs";
import { createDeliveryCore } from "../server/delivery-core.mjs";
import { capturedAttemptId } from "../server/attempt-delivery-binding.mjs";
import { createOperationRuntimeV2 } from "../server/operation-runtime-v2.mjs";
import { applyUp, loadMigrations } from "../server/migrations/runner.mjs";
import { activateMaintenance } from "../server/maintenance.mjs";
import { queueFixture, grantFixtureConsent } from "./helpers/queue-fixture.mjs";

const identity = { installationId: "fixture-installation", hostId: "fixture-host", bootId: "fixture-boot" };
const appUrl = "https://posta.example.com";

function syntheticFence(f) {
  return {
    async withSendFence(inside) {
      f.authority.held = true;
      try { return await inside(f.authority.capability); } finally { f.authority.held = false; }
    },
  };
}

function guardedFinish(f, attempt, outcome, providerId) {
  f.authority.held = true;
  const section = f.sections.get(attempt);
  const result = f.v2.finish(attempt, outcome, providerId, section);
  f.v2.closeSendSection(section);
  return result;
}

function guardedClaimWorker(f, token, input) {
  f.authority.held = true;
  const section = f.v2.openSendSection(f.authority.capability);
  try {
    const attempt = f.v2.claimWorker(token, input, section);
    f.sections.set(attempt, section);
    return attempt;
  } catch (error) {
    f.v2.closeSendSection(section);
    throw error;
  }
}

function guardedClaimSesTest(f, token, request, work, input) {
  f.authority.held = true;
  const section = f.v2.openSendSection(f.authority.capability);
  try {
    const attempt = f.v2.claimSesTest(token, request, work, input, section);
    f.sections.set(attempt, section);
    return attempt;
  } catch (error) {
    f.v2.closeSendSection(section);
    throw error;
  }
}

function guardedStart(f, attempt) {
  f.authority.held = true;
  return f.v2.markStarted(attempt, f.sections.get(attempt));
}

function httpScope(cookie) {
  const request = new EventEmitter();
  const response = new EventEmitter();
  request.headers = { cookie };
  request.res = response;
  response.req = request;
  request.complete = true;
  return request;
}

async function listen(app) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return server;
}

function timeout(promise) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("fixture HTTP timeout")), 3000); })]).finally(() => clearTimeout(timer));
}

async function fixture(t, { queue = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "posta-v2-fixture-"));
  const path = join(dir, "fixture.sqlite");
  const f = await queueFixture({ dbPath: path, count: 2 });
  t.after(async () => { await f.close(); rmSync(dir, { recursive: true, force: true }); });
  applyUp({ db: f.store.db, databasePath: path, migrations: await loadMigrations(), backupDirectory: join(dir, "backup"), env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" } });
  grantFixtureConsent(f, "marketing");
  const url = `/api/campaigns/${f.campaign.id}/revisions`;
  const revision = await f.request(url, "POST", { purpose: "marketing", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
  assert.equal(revision.status, 201);
  assert.equal((await f.request(`${url}/${revision.data.id}/approve`, "POST", {})).status, 200);
  if (queue) assert.equal((await f.control("send")).status, 200);
  const authority = { capability: Object.freeze({}), held: false, generation: "fixture-generation" };
  authority.verify = (candidate) => ({ valid: candidate === authority.capability, held: authority.held, generation: authority.generation });
  const v2 = await createMaintenanceV2({ store: f.store, identity, appUrl, testPolicy: { enabled: true, owner: "owner@example.com", sender: "owner@example.com" }, verifySendFence: (candidate) => authority.verify(candidate) });
  return { ...f, path, authority, v2, sections: new WeakMap() };
}

async function runtimeFor(f, send, withSendFence = syntheticFence(f).withSendFence) {
  return createOperationRuntimeV2({
    store: f.store,
    identity,
    appUrl,
    testPolicy: { enabled: true, owner: "owner@example.com", sender: "owner@example.com" },
    verifySendFence: (capability) => f.authority.verify(capability),
    withSendFence,
    send,
  });
}

test("runtime V2 conecta worker a claim, envio e encerramento da operação", async (t) => {
  const f = await fixture(t);
  const sent = [];
  const runtime = await runtimeFor(f, async (job) => { sent.push(job); return "provider-synthetic"; });
  const job = f.jobs()[0];
  assert.deepEqual(await runtime.runWorker({ tenant: f.tenant, jobId: job.id }), { status: "accepted" });
  const attempt = f.store.db.prepare("SELECT attempt_id,state FROM maintenance_send_attempts WHERE job_id=?").get(job.id);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, job.id);
  assert.equal(capturedAttemptId(sent[0]), attempt.attempt_id);
  assert.equal(Object.isFrozen(sent[0]), true);
  assert.equal(attempt.state, "accepted");
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_operations WHERE kind='worker' ORDER BY rowid DESC LIMIT 1").get().state, "closed");
});

test("runtime V2 preserva estado incerto e bloqueia novo claim", async (t) => {
  const f = await fixture(t);
  let sends = 0;
  const runtime = await runtimeFor(f, async () => { sends++; throw new Error("provider result unknown"); });
  const jobs = f.jobs();
  assert.deepEqual(await runtime.runWorker({ tenant: f.tenant, jobId: jobs[0].id }), { status: "uncertain" });
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(jobs[0].id).state, "uncertain");
  await assert.rejects(runtime.runWorker({ tenant: f.tenant, jobId: jobs[1].id }), /reconciliação/);
  assert.equal(sends, 1);
});

test("worker V2 não chama SES se intermediário copiar e perder o vínculo da tentativa", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const diagnostics = { mode: "ses", owner: "owner@example.com", status: () => ({ ready: true }), refresh: async () => {}, remaining: () => 10 };
  const adapter = createDeliveryCore({ APP_URL: appUrl, VERIFIED_SENDER_EMAIL: "owner@example.com" }, diagnostics, { sesClient: { async send() { calls++; return { MessageId: "fixture" }; } } });
  const runtime = await runtimeFor(f, job => adapter.sendV2({ ...job }));
  const jobs = f.jobs();
  assert.deepEqual(await runtime.runWorker({ tenant: f.tenant, jobId: jobs[0].id }), { status: "uncertain" });
  assert.equal(calls, 0);
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(jobs[0].id).state, "uncertain");
  await assert.rejects(runtime.runWorker({ tenant: f.tenant, jobId: jobs[1].id }), /reconciliação/);
});

test("resposta SMTP com outro destinatário preserva tentativa incerta", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const diagnostics = { mode: "smtp", owner: "owner@example.com", status: () => ({ ready: true }), refresh: async () => {}, remaining: () => 10 };
  const adapter = createDeliveryCore({ APP_URL: appUrl }, diagnostics, { transport: { async sendMail() { calls++; return { accepted: ["other@example.invalid"], rejected: [] }; } } });
  const runtime = await runtimeFor(f, adapter.sendV2);
  const jobs = f.jobs();
  assert.deepEqual(await runtime.runWorker({ tenant: f.tenant, jobId: jobs[0].id }), { status: "uncertain" });
  const row = f.store.db.prepare("SELECT state,provider_id FROM maintenance_send_attempts WHERE job_id=?").get(jobs[0].id);
  assert.deepEqual({ ...row }, { state: "uncertain", provider_id: null });
  await assert.rejects(runtime.runWorker({ tenant: f.tenant, jobId: jobs[1].id }), /reconciliação/);
  assert.equal(calls, 1);
});

test("runtime V2 mantém lease e tentativa se a guarda liberar uma chamada em voo", async (t) => {
  const f = await fixture(t);
  let resolveSend;
  const runtime = await runtimeFor(f, () => new Promise((resolve) => { resolveSend = resolve; }), (inside) => {
    f.authority.held = true;
    inside(f.authority.capability).catch(() => {});
    f.authority.held = false;
  });
  const job = f.jobs()[0];
  await assert.rejects(runtime.runWorker({ tenant: f.tenant, jobId: job.id }), /pendente/);
  resolveSend("late-provider-result");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "prepared");
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_operations WHERE kind='worker' ORDER BY rowid DESC LIMIT 1").get().state, "open");
});

test("runtime V2 mantém capability HTTP privada e encerra após trabalho SES", async (t) => {
  const f = await fixture(t, { queue: false });
  const contact = await f.request("/api/contacts", "POST", { name: "Owner", email: "owner@example.com", tag: "Cursos", consent: true });
  assert.equal(contact.status, 201);
  const sent = [];
  const runtime = await runtimeFor(f, async (job) => { sent.push(job); return "provider-test"; });
  const app = express();
  app.use(express.json());
  app.use(runtime.admitHttp);
  app.post("/send-test", async (req, res, next) => {
    try {
      const result = await runtime.withHttpWork(req, (work) => work.sendTest({ campaignId: f.campaign.id, confirmName: f.campaign.name }));
      res.json(result);
    } catch (error) { next(error); }
  });
  const server = await listen(app);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await timeout(fetch(`http://127.0.0.1:${server.address().port}/send-test`, { method: "POST", headers: { Cookie: f.cookie, "Content-Type": "application/json" }, body: "{}" }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "accepted" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].email, "owner@example.com");
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE channel='ses-test'").get().state, "accepted");
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_operations WHERE kind='http' ORDER BY rowid DESC LIMIT 1").get().state, "closed");
});

test("runtime V2 conserva lease HTTP após desconexão até terminar envio em voo", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Owner", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  let finishSend;
  let notifyStarted;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  const runtime = await runtimeFor(f, () => new Promise((resolve) => { finishSend = resolve; notifyStarted(); }));
  const app = express();
  app.use(express.json());
  app.use(runtime.admitHttp);
  const settled = new Promise((resolve) => app.post("/send-test", async (req, res) => {
    try {
      const result = await runtime.withHttpWork(req, (work) => work.sendTest({ campaignId: f.campaign.id, confirmName: f.campaign.name }));
      if (!res.destroyed) res.json(result);
    } finally { resolve(); }
  }));
  const server = await listen(app);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const abort = new AbortController();
  const response = fetch(`http://127.0.0.1:${server.address().port}/send-test`, { method: "POST", headers: { Cookie: f.cookie, "Content-Type": "application/json" }, body: "{}", signal: abort.signal }).catch(() => {});
  await timeout(started);
  abort.abort();
  await response;
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_operations WHERE kind='http' ORDER BY rowid DESC LIMIT 1").get().state, "open");
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE channel='ses-test'").get().state, "prepared");
  finishSend("provider-test");
  await timeout(settled);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE channel='ses-test'").get().state, "accepted");
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_operations WHERE kind='http' ORDER BY rowid DESC LIMIT 1").get().state, "closed");
});

test("V2 exige catálogo íntegro e identidade explícita antes de admitir operação", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    await assert.rejects(() => createMaintenanceV2({ store: { db }, identity, appUrl }));
    await assert.rejects(() => createMaintenanceV2({ store: { db }, identity: { ...identity, hostId: "" }, appUrl }));
  } finally { db.close(); }
});

test("claim, início, leitura e finish exigem a mesma seção interna ativa", async (t) => {
  const f = await fixture(t);
  const token = f.v2.acquire("worker");
  const job = f.jobs()[0];
  assert.throws(() => f.v2.claimWorker(token, { tenant: f.tenant, jobId: job.id }), /Guarda/);
  const attempt = guardedClaimWorker(f, token, { tenant: f.tenant, jobId: job.id });
  const boundSection = f.sections.get(attempt);
  assert.throws(() => f.v2.claimWorker(token, { tenant: f.tenant, jobId: f.jobs()[1].id }, boundSection), /Tentativa/);
  assert.throws(() => f.v2.markStarted(attempt), /Tentativa/);
  assert.throws(() => f.v2.deliveryJob(attempt), /Tentativa/);
  assert.throws(() => f.v2.finish(attempt, "not_started"), /inválido/);
  assert.throws(() => f.v2.finish(attempt, "not_started", undefined, () => true), /inválido/);
  assert.throws(() => f.v2.finish(attempt, "not_started", undefined, {}), /inválido/);
  f.authority.held = true;
  assert.throws(() => f.v2.openSendSection({}), /Guarda/);
  const wrongSection = f.v2.openSendSection(f.authority.capability);
  assert.equal(JSON.stringify(wrongSection), "{}");
  assert.throws(() => f.v2.markStarted(attempt, wrongSection), /Tentativa/);
  assert.throws(() => f.v2.finish(attempt, "not_started", undefined, wrongSection), /inválido/);
  const otherV2 = await createMaintenanceV2({ store: f.store, identity, appUrl, verifySendFence: (candidate) => f.authority.verify(candidate) });
  const otherSection = otherV2.openSendSection(f.authority.capability);
  assert.throws(() => otherV2.markStarted(attempt, otherSection), /Tentativa/);
  otherV2.closeSendSection(otherSection);
  f.v2.closeSendSection(wrongSection);
  assert.equal(f.v2.bindSendAttempt, undefined);
  guardedFinish(f, attempt, "not_started");
  f.v2.release(token);
});

for (const nextGeneration of ["fixture-generation", "new-generation"]) {
 test(`tentativa iniciada não é religada após perda da seção: ${nextGeneration}`, async (t) => {
  const f = await fixture(t);
  const token = f.v2.acquire("worker");
  const job = f.jobs()[0];
  const attempt = guardedClaimWorker(f, token, { tenant: f.tenant, jobId: job.id });
  const section = f.sections.get(attempt);
  guardedStart(f, attempt);
  f.v2.closeSendSection(section);
  f.authority.generation = nextGeneration;
  const replacement = f.v2.openSendSection(f.authority.capability);
  assert.throws(() => f.v2.markStarted(attempt, replacement), /Tentativa/);
  assert.throws(() => f.v2.deliveryJob(attempt, replacement), /Tentativa/);
  assert.throws(() => f.v2.finish(attempt, "accepted", "synthetic-provider", replacement), /inválido/);
  assert.throws(() => f.v2.finish(attempt, "uncertain", undefined, replacement), /inválido/);
  assert.throws(() => f.v2.finish(attempt, "accepted", "synthetic-provider", section), /Guarda/);
  f.v2.closeSendSection(replacement);
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "prepared");
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "processing");
  assert.throws(() => f.v2.release(token), /pendente/);
 });
}

test("V2 sem verificador confiável recusa abrir seção de envio", async (t) => {
  const f = await fixture(t);
  const v2 = await createMaintenanceV2({ store: f.store, identity, appUrl });
  assert.throws(() => v2.openSendSection({}), /Guarda/);
  const token = v2.acquire("worker");
  const job = f.jobs()[0];
  assert.throws(() => v2.claimWorker(token, { tenant: f.tenant, jobId: job.id }), /Guarda/);
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "queued");
  v2.release(token);
  f.authority.verify = () => Promise.resolve({ valid: true, held: true, generation: "fixture" });
  assert.throws(() => f.v2.openSendSection(f.authority.capability), /Guarda/);
  f.authority.verify = () => Promise.reject(new Error("verificador assíncrono"));
  assert.throws(() => f.v2.openSendSection(f.authority.capability), /Guarda/);
  await new Promise((resolve) => setImmediate(resolve));
});

test("claim SES não cria job ou tentativa sem seção vinculada", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const scope = httpScope(f.cookie);
  const token = f.v2.acquire("http", scope);
  const work = f.v2.beginHttpWork(token, scope);
  assert.throws(() => f.v2.claimSesTest(token, scope, work, { campaignId: f.campaign.id, confirmName: f.campaign.name }), /Guarda/);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE mode='ses-test'").get().n, 0);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts").get().n, 0);
  f.v2.endHttpWork(token, work);
  f.v2.release(token);
});

test("fluxo V2 recusa antes do claim quando a guarda não admite envio", async (t) => {
  const f = await fixture(t);
  const token = f.v2.acquire("worker");
  let sends = 0;
  const flow = createV2SendFlow({ maintenance: f.v2, ...syntheticFence(f), withSendFence: () => { throw new Error("fechado"); }, send: async () => { sends++; } });
  const job = f.jobs()[0];
  await assert.rejects(flow.worker(token, { tenant: f.tenant, jobId: job.id }), /fechado/);
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "queued");
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts").get().n, 0);
  assert.equal(sends, 0);
  f.v2.release(token);
});

test("reserva DLQ pendente bloqueia claim e transporte do fluxo V2", async (t) => {
  const f = await fixture(t);
  const token = f.v2.acquire("worker");
  let sends = 0;
  const flow = createV2SendFlow({ maintenance: f.v2, ...syntheticFence(f), send: async () => { sends++; return "fixture"; } });
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send() { throw new Error("reservation already exists"); } };
  const guarded = createExperimentalReservedDlqSend({ client, table: "fixture-table", installationId: "fixture", timeoutMs: 500, sendFlow: flow });
  const job = f.jobs()[0];
  await assert.rejects(guarded.worker(token, { tenant: f.tenant, jobId: job.id }), /reconciliation/);
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "queued");
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts").get().n, 0);
  assert.equal(sends, 0);
  guarded.close();
  f.v2.release(token);
});

test("fluxo V2 transmite o job revalidado e preserva resultado incerto", async (t) => {
  const f = await fixture(t);
  const token = f.v2.acquire("worker");
  const original = f.jobs()[0];
  let captured;
  const flow = createV2SendFlow({
    maintenance: f.v2,
    ...syntheticFence(f),
    send: async (job) => { captured = job; throw new Error("resultado ambíguo"); },
  });
  assert.deepEqual(await flow.worker(token, { tenant: f.tenant, jobId: original.id }), { status: "uncertain" });
  assert.equal(captured.id, original.id);
  assert.equal(captured.status, "processing");
  assert.equal(Object.isFrozen(captured), true);
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(original.id).state, "uncertain");
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE id=?").get(original.id).status, "failed");
  await assert.rejects(flow.worker(token, { tenant: f.tenant, jobId: f.jobs()[1].id }), /reconciliação/);
  f.v2.release(token);
});

test("fluxo V2 cancela tentativa não iniciada quando elegibilidade muda após claim", async (t) => {
  const f = await fixture(t);
  const token = f.v2.acquire("worker");
  const job = f.jobs()[0];
  let sends = 0;
  const maintenance = {
    ...f.v2,
    claimWorker(capability, selector, section) {
      const attempt = f.v2.claimWorker(capability, selector, section);
      f.store.suppress(f.tenant, job.email);
      return attempt;
    },
  };
  const flow = createV2SendFlow({ maintenance, ...syntheticFence(f), send: async () => { sends++; } });
  await assert.rejects(flow.worker(token, { tenant: f.tenant, jobId: job.id }));
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "not_started");
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "suppressed");
  assert.equal(sends, 0);
  f.v2.release(token);
});

test("guarda que retém callback não inicia tentativa após a operação retornar", async (t) => {
  const f = await fixture(t);
  const token = f.v2.acquire("worker");
  let callback;
  let sends = 0;
  const flow = createV2SendFlow({ maintenance: f.v2, ...syntheticFence(f), withSendFence: (inside) => { callback = inside; }, send: async () => { sends++; } });
  await assert.rejects(flow.worker(token, { tenant: f.tenant, jobId: f.jobs()[0].id }), /Guarda/);
  await assert.rejects(callback(), /Guarda/);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts").get().n, 0);
  assert.equal(sends, 0);
  f.v2.release(token);
});

test("guarda que retorna antes da chamada externa termina sem confirmar resultado", async (t) => {
  const f = await fixture(t);
  const token = f.v2.acquire("worker");
  const job = f.jobs()[0];
  let finishSend;
  const pendingSend = new Promise((resolve) => { finishSend = resolve; });
  const flow = createV2SendFlow({
    maintenance: f.v2,
    withSendFence: (inside) => { f.authority.held = true; inside(f.authority.capability); f.authority.held = false; },
    send: () => pendingSend,
  });
  await assert.rejects(flow.worker(token, { tenant: f.tenant, jobId: job.id }), /Guarda/);
  finishSend("synthetic-accepted");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "prepared");
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "processing");
  assert.throws(() => f.v2.release(token), /pendente/);
});

for (const disposition of ["resolved", "rejected"]) {
  test(`guarda liberada não confirma promessa ${disposition} imediatamente`, async (t) => {
    const f = await fixture(t);
    const token = f.v2.acquire("worker");
    const job = f.jobs()[0];
    let attempts = 0;
    const maintenance = { ...f.v2, finish(...args) { attempts++; return f.v2.finish(...args); } };
    const flow = createV2SendFlow({
      maintenance,
      withSendFence: (inside) => { f.authority.held = true; inside(f.authority.capability); f.authority.held = false; },
      send: () => disposition === "resolved" ? Promise.resolve("synthetic-id") : Promise.reject(new Error("falha sintética")),
    });
    await assert.rejects(flow.worker(token, { tenant: f.tenant, jobId: job.id }), /Guarda/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(attempts, 0);
    assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "prepared");
    assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "processing");
    assert.throws(() => f.v2.release(token), /pendente/);
  });
}

test("troca de geração durante envio não confirma tentativa", async (t) => {
  const f = await fixture(t);
  const token = f.v2.acquire("worker");
  const job = f.jobs()[0];
  f.authority.generation = "generation-1";
  const flow = createV2SendFlow({
    maintenance: f.v2,
    ...syntheticFence(f),
    send: async () => { f.authority.generation = "generation-2"; return "synthetic-id"; },
  });
  await assert.rejects(flow.worker(token, { tenant: f.tenant, jobId: job.id }), /Guarda/);
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "prepared");
  assert.throws(() => f.v2.release(token), /pendente/);
});

test("perda da guarda antes do commit do resultado reverte job e tentativa", async (t) => {
  const f = await fixture(t);
  const token = f.v2.acquire("worker");
  const job = f.jobs()[0];
  let checks = 0;
  f.authority.verify = (candidate) => ({ valid: candidate === f.authority.capability, held: ++checks < 13, generation: "fixture-generation" });
  const flow = createV2SendFlow({
    maintenance: f.v2,
    ...syntheticFence(f),
    send: async () => "synthetic-id",
  });
  await assert.rejects(flow.worker(token, { tenant: f.tenant, jobId: job.id }), /Guarda/);
  assert.equal(checks, 13);
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "prepared");
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "processing");
  assert.throws(() => f.v2.release(token), /pendente/);
});

test("perda da guarda antes do commit de not_started conserva tentativa bloqueante", async (t) => {
  const f = await fixture(t);
  const token = f.v2.acquire("worker");
  const job = f.jobs()[0];
  let checks = 0;
  let sends = 0;
  f.authority.verify = (candidate) => ({ valid: candidate === f.authority.capability, held: ++checks < 8, generation: "fixture-generation" });
  const maintenance = { ...f.v2, claimWorker(cap, selector, section) { const attempt = f.v2.claimWorker(cap, selector, section); f.store.suppress(f.tenant, job.email); return attempt; } };
  const flow = createV2SendFlow({
    maintenance,
    ...syntheticFence(f),
    send: async () => { sends++; },
  });
  await assert.rejects(flow.worker(token, { tenant: f.tenant, jobId: job.id }), /reconciliação/);
  assert.equal(checks, 8);
  assert.equal(sends, 0);
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "prepared");
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "processing");
  assert.throws(() => f.v2.release(token), /pendente/);
});

test("guarda com entrada duplicada não repete chamada ao provedor", async (t) => {
  const f = await fixture(t);
  const token = f.v2.acquire("worker");
  const job = f.jobs()[0];
  let sends = 0;
  const flow = createV2SendFlow({
    maintenance: f.v2,
    withSendFence: async (inside) => { f.authority.held = true; try { await inside(f.authority.capability); await inside(f.authority.capability); } finally { f.authority.held = false; } },
    send: async () => { sends++; return "synthetic-id"; },
  });
  await assert.rejects(flow.worker(token, { tenant: f.tenant, jobId: job.id }), /Guarda/);
  assert.equal(sends, 1);
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "accepted");
  f.v2.release(token);
});

test("fluxo V2 do teste SES usa somente a mensagem vinculada à tentativa", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const request = httpScope(f.cookie);
  const token = f.v2.acquire("http", request);
  const work = f.v2.beginHttpWork(token, request);
  let captured;
  const flow = createV2SendFlow({ maintenance: f.v2, ...syntheticFence(f), send: async (job) => { captured = job; return "synthetic-id"; } });
  assert.deepEqual(await flow.sesTest(token, request, work, { campaignId: f.campaign.id, confirmName: f.campaign.name }), { status: "accepted" });
  assert.equal(captured.mode, "ses-test");
  assert.equal(captured.email, "owner@example.com");
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(captured.id).state, "accepted");
  f.v2.endHttpWork(token, work);
  f.v2.release(token);
});

test("resposta SES malformada após chamada deixa tentativa incerta e impede novo envio", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const request = httpScope(f.cookie);
  const token = f.v2.acquire("http", request);
  const work = f.v2.beginHttpWork(token, request);
  let calls = 0, sentTags, observedAttempt;
  const diagnostics = { mode: "ses", owner: "owner@example.com", status: () => ({ ready: true, testReady: true }), refresh: async () => {}, remaining: () => 10 };
  const provider = createDeliveryCore({ APP_URL: appUrl, VERIFIED_SENDER_EMAIL: "owner@example.com" }, diagnostics, { sesClient: { async send(command) {
    calls++; sentTags = command.input.EmailTags;
    observedAttempt = f.store.db.prepare("SELECT attempt_id,job_id,state FROM maintenance_send_attempts WHERE channel='ses-test'").get();
    return { MessageId: "invalid\nid" };
  } } });
  const flow = createV2SendFlow({ maintenance: f.v2, ...syntheticFence(f), send: provider.sendV2 });
  const input = { campaignId: f.campaign.id, confirmName: f.campaign.name };
  assert.deepEqual(await flow.sesTest(token, request, work, input), { status: "uncertain" });
  const row = f.store.db.prepare("SELECT a.attempt_id,a.job_id,a.state,a.provider_id,j.status FROM maintenance_send_attempts a JOIN jobs j ON j.id=a.job_id WHERE a.channel='ses-test'").get();
  assert.equal(observedAttempt.state, "prepared");
  assert.equal(observedAttempt.attempt_id, row.attempt_id);
  assert.equal(observedAttempt.job_id, row.job_id);
  assert.deepEqual(sentTags, [{ Name: "posta_job", Value: row.job_id }, { Name: "posta_attempt", Value: row.attempt_id }]);
  assert.deepEqual({ state: row.state, provider_id: row.provider_id, status: row.status }, { state: "uncertain", provider_id: null, status: "failed" });
  await assert.rejects(flow.sesTest(token, request, work, input), /reconciliação/);
  assert.equal(calls, 1);
  f.v2.endHttpWork(token, work);
  f.v2.release(token);
});

test("capacidade worker vincula lease, claim e tentativa; resultado aceito é atômico", async (t) => {
  const f = await fixture(t);
  const db = f.store.db;
  const cap = f.v2.acquire("worker");
  assert.equal(JSON.stringify(cap), "{}");
  assert.throws(() => guardedClaimWorker(f, {}, { tenant: f.tenant, jobId: f.jobs()[0].id }), /Capacidade/);
  const job = f.jobs()[0];
  const attempt = guardedClaimWorker(f, cap, { tenant: f.tenant, jobId: job.id });
  const row = db.prepare("SELECT o.kind,o.state AS operation,a.state AS attempt,j.status FROM maintenance_operations o JOIN maintenance_send_attempts a ON a.operation_id=o.operation_id JOIN jobs j ON j.id=a.job_id WHERE j.id=?").get(job.id);
  assert.deepEqual({ ...row }, { kind: "worker", operation: "open", attempt: "prepared", status: "processing" });
  assert.throws(() => f.v2.release(cap), /pendente/);
  assert.throws(() => guardedClaimWorker(f, cap, { tenant: f.tenant, jobId: f.jobs()[1].id }), /reconciliação/);
  assert.throws(() => guardedFinish(f, attempt, "accepted", "synthetic-provider"), /inválido/);
  guardedStart(f, attempt);
  assert.throws(() => guardedFinish(f, attempt, "not_started"), /inválido/);
  guardedFinish(f, attempt, "accepted", "synthetic-provider");
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "accepted");
  assert.equal(db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "accepted");
  f.v2.release(cap);
  f.v2.release(cap);
  assert.throws(() => guardedClaimWorker(f, cap, { tenant: f.tenant, jobId: f.jobs()[1].id }), /Capacidade/);
  assert.equal(f.calls.length, 0);
});

test("resultado incerto ou desconexão bloqueia outra tentativa, inclusive em outra instância", async (t) => {
  const f = await fixture(t);
  const cap = f.v2.acquire("worker");
  const job = f.jobs()[0];
  const attempt = guardedClaimWorker(f, cap, { tenant: f.tenant, jobId: job.id });
  guardedStart(f, attempt);
  guardedFinish(f, attempt, "uncertain");
  f.v2.release(cap);
  const secondDb = new DatabaseSync(f.path);
  try {
    const v2 = await createMaintenanceV2({ store: { db: secondDb, get: f.store.get }, identity, appUrl, verifySendFence: (candidate) => f.authority.verify(candidate) });
    const next = v2.acquire("worker");
    f.authority.held = true;
    const section = v2.openSendSection(f.authority.capability);
    assert.throws(() => v2.claimWorker(next, { tenant: f.tenant, jobId: f.jobs()[1].id }, section), /reconciliação/);
    v2.closeSendSection(section);
    v2.release(next);
  } finally { secondDb.close(); }
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "uncertain");
  assert.equal(f.calls.length, 0);
});

test("supressão após claim impede início; tentativa não iniciada e job são revertidos juntos", async (t) => {
  const f = await fixture(t);
  const cap = f.v2.acquire("worker");
  const job = f.jobs()[0];
  const attempt = guardedClaimWorker(f, cap, { tenant: f.tenant, jobId: job.id });
  f.store.suppress(f.tenant, job.email);
  assert.throws(() => guardedStart(f, attempt));
  guardedFinish(f, attempt, "not_started");
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "suppressed");
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "not_started");
  f.v2.release(cap);
});

test("histórico ausente após claim impede iniciar e preserva tentativa auditada", async (t) => {
  const f = await fixture(t);
  const cap = f.v2.acquire("worker"), job = f.jobs()[0];
  const attempt = guardedClaimWorker(f, cap, { tenant: f.tenant, jobId: job.id });
  f.store.db.exec("DROP TABLE campaign_schedule_auto_attempts");
  assert.throws(() => guardedStart(f, attempt), /Histórico de tentativas indisponível/);
  guardedFinish(f, attempt, "not_started");
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "not_started");
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "queued");
  assert.equal(f.calls.length, 0);
  f.v2.release(cap);
});

test("supressão com caixa diferente após claim impede chamada ao provedor", async (t) => {
  const f = await fixture(t);
  const cap = f.v2.acquire("worker"), job = f.jobs()[0];
  const attempt = guardedClaimWorker(f, cap, { tenant: f.tenant, jobId: job.id });
  f.store.db.prepare('INSERT INTO suppressions VALUES(?,?,?)').run(f.tenant,job.email.toUpperCase(),new Date().toISOString());
  assert.throws(() => guardedStart(f, attempt));
  guardedFinish(f, attempt, "not_started");
  assert.equal(f.store.db.prepare('SELECT status FROM jobs WHERE id=?').get(job.id).status, 'suppressed');
  assert.equal(f.calls.length, 0);
  f.v2.release(cap);
});

test("ativação da manutenção bloqueia claim e o início posterior sem apagar lease", async (t) => {
  const f = await fixture(t);
  const cap = f.v2.acquire("worker");
  const attempt = guardedClaimWorker(f, cap, { tenant: f.tenant, jobId: f.jobs()[0].id });
  assert.equal(activateMaintenance(f.store.db, "fixture").drained, false);
  assert.throws(() => guardedStart(f, attempt), /manutenção/);
  assert.throws(() => f.v2.release(cap), /pendente/);
  assert.equal(f.calls.length, 0);
});

test("erro na inserção da tentativa desfaz claim e mantém operação íntegra", async (t) => {
  const f = await fixture(t);
  const db = f.store.db;
  const cap = f.v2.acquire("worker");
  const job = f.jobs()[0];
  db.exec("CREATE TEMP TRIGGER fail_attempt BEFORE INSERT ON maintenance_send_attempts BEGIN SELECT RAISE(ABORT,'fixture'); END");
  assert.throws(() => guardedClaimWorker(f, cap, { tenant: f.tenant, jobId: job.id }));
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "queued");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts").get().n, 0);
  db.exec("DROP TRIGGER fail_attempt");
  f.v2.release(cap);
  assert.equal(f.calls.length, 0);
});

test("falha no commit lógico após início preserva tentativa prepared e impede release", async (t) => {
  const f = await fixture(t);
  const db = f.store.db;
  const cap = f.v2.acquire("worker");
  const job = f.jobs()[0];
  const attempt = guardedClaimWorker(f, cap, { tenant: f.tenant, jobId: job.id });
  guardedStart(f, attempt);
  db.exec("CREATE TEMP TRIGGER fail_job_finish BEFORE UPDATE OF status ON jobs WHEN NEW.status='accepted' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  assert.throws(() => guardedFinish(f, attempt, "accepted", "synthetic-provider"));
  assert.equal(db.prepare("SELECT state FROM maintenance_send_attempts WHERE job_id=?").get(job.id).state, "prepared");
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status, "processing");
  assert.throws(() => f.v2.release(cap), /pendente/);
  db.exec("DROP TRIGGER fail_job_finish");
  guardedFinish(f, attempt, "uncertain");
  f.v2.release(cap);
  assert.equal(f.calls.length, 0);
});

test("teste SES V2 deriva usuário e tenant da sessão e vincula capability à requisição", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const scope = httpScope(f.cookie);
  const token = f.v2.acquire("http", scope);
  const work = f.v2.beginHttpWork(token, scope);
  const input = { campaignId: f.campaign.id, confirmName: f.campaign.name };
  assert.throws(() => guardedClaimSesTest(f, token, scope, work, { ...input, tenant: "foreign" }), /indisponível/);
  assert.throws(() => guardedClaimSesTest(f, token, httpScope(f.cookie), work, input), /indisponível/);
  const attempt = guardedClaimSesTest(f, token, scope, work, input);
  const db = f.store.db;
  const row = db.prepare("SELECT a.tenant_id,a.channel,a.state,j.mode,j.status,o.kind FROM maintenance_send_attempts a JOIN jobs j ON j.id=a.job_id JOIN maintenance_operations o ON o.operation_id=a.operation_id").get();
  assert.deepEqual({ ...row }, { tenant_id: f.tenant, channel: "ses-test", state: "prepared", mode: "ses-test", status: "processing", kind: "http" });
  assert.throws(() => f.v2.release(token), /pendente/);
  guardedStart(f, attempt);
  guardedFinish(f, attempt, "accepted", "synthetic-ses");
  f.v2.endHttpWork(token, work);
  f.v2.release(token);
  assert.equal(db.prepare("SELECT status FROM jobs WHERE mode='ses-test'").get().status, "accepted");
  assert.equal(f.calls.length, 0);
});

test("teste SES V2 recusa sessão revogada ou descadastro após a admissão", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const scope = httpScope(f.cookie);
  const token = f.v2.acquire("http", scope);
  const sessionToken = f.cookie.split("=")[1];
  const work = f.v2.beginHttpWork(token, scope);
  const attempt = guardedClaimSesTest(f, token, scope, work, { campaignId: f.campaign.id, confirmName: f.campaign.name });
  f.store.db.prepare("UPDATE sessions SET expires=0 WHERE token=?").run(sessionToken);
  assert.throws(() => guardedStart(f, attempt), /indisponível/);
  f.store.suppress(f.tenant, "owner@example.com");
  guardedFinish(f, attempt, "not_started");
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE mode='ses-test'").get().status, "suppressed");
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE channel='ses-test'").get().state, "not_started");
  f.v2.endHttpWork(token, work);
  f.v2.release(token);
  assert.equal(f.calls.length, 0);
});

test("teste SES V2 recusa conteúdo de job adulterado antes do início", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const scope = httpScope(f.cookie);
  const token = f.v2.acquire("http", scope);
  const work = f.v2.beginHttpWork(token, scope);
  const attempt = guardedClaimSesTest(f, token, scope, work, { campaignId: f.campaign.id, confirmName: f.campaign.name });
  f.store.db.prepare("UPDATE jobs SET html='alterado' WHERE mode='ses-test'").run();
  assert.throws(() => guardedStart(f, attempt), /indisponível/);
  guardedFinish(f, attempt, "not_started");
  assert.equal(f.store.db.prepare("SELECT status FROM jobs WHERE mode='ses-test'").get().status, "cancelled");
  f.v2.endHttpWork(token, work);
  f.v2.release(token);
  assert.equal(f.calls.length, 0);
});

test("teste SES V2 recusa sessão de outro usuário e falha no insert reverte job e tentativa", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const otherCookie = await f.register("other@example.invalid");
  const scope = httpScope(otherCookie);
  const token = f.v2.acquire("http", scope);
  const work = f.v2.beginHttpWork(token, scope);
  const input = { campaignId: f.campaign.id, confirmName: f.campaign.name };
  assert.throws(() => guardedClaimSesTest(f, token, scope, work, { ...input, sessionToken: f.cookie.split("=")[1] }), /indisponível/);
  assert.throws(() => guardedClaimSesTest(f, token, scope, work, input), /indisponível/);
  f.v2.endHttpWork(token, work);
  f.v2.release(token);
  const ownerScope = httpScope(f.cookie);
  const ownerToken = f.v2.acquire("http", ownerScope);
  const ownerWork = f.v2.beginHttpWork(ownerToken, ownerScope);
  f.store.db.exec("CREATE TEMP TRIGGER fail_ses_attempt BEFORE INSERT ON maintenance_send_attempts BEGIN SELECT RAISE(ABORT,'fixture'); END");
  assert.throws(() => guardedClaimSesTest(f, ownerToken, ownerScope, ownerWork, input));
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE mode='ses-test'").get().n, 0);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts").get().n, 0);
  f.store.db.exec("DROP TRIGGER fail_ses_attempt");
  f.v2.endHttpWork(ownerToken, ownerWork);
  f.v2.release(ownerToken);
  assert.equal(f.calls.length, 0);
});

test("capability HTTP rejeita escopo abortado, destruído e cookie divergente", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  for (const property of ["aborted", "destroyed"]) {
    const scope = httpScope(f.cookie);
    if (property === "destroyed") scope.complete = false;
    scope[property] = true;
    assert.throws(() => f.v2.acquire("http", scope), /encerrado/);
  }
  const responseClosed = httpScope(f.cookie);
  responseClosed.res.destroyed = true;
  assert.throws(() => f.v2.acquire("http", responseClosed), /encerrado/);
  const duplicateCookie = httpScope(`${f.cookie}; ${f.cookie}`);
  assert.throws(() => f.v2.acquire("http", duplicateCookie), /ambíguo/);
  const scope = httpScope(f.cookie);
  const token = f.v2.acquire("http", scope);
  const work = f.v2.beginHttpWork(token, scope);
  scope.headers.cookie = "posta_session=" + "a".repeat(64);
  assert.throws(() => guardedClaimSesTest(f, token, scope, work, { sessionToken: f.cookie.split("=")[1], campaignId: f.campaign.id, confirmName: f.campaign.name }), /indisponível/);
  f.v2.endHttpWork(token, work);
  f.v2.release(token);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE mode='ses-test'").get().n, 0);
});

test("resposta encerrada não libera trabalho em voo nem permite iniciar tentativa pendente", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const scope = httpScope(f.cookie);
  const token = f.v2.acquire("http", scope);
  const work = f.v2.beginHttpWork(token, scope);
  const attempt = guardedClaimSesTest(f, token, scope, work, { campaignId: f.campaign.id, confirmName: f.campaign.name });
  scope.res.emit("close");
  assert.throws(() => guardedStart(f, attempt), /encerrado/);
  assert.throws(() => f.v2.release(token), /pendente/);
  assert.throws(() => f.v2.endHttpWork(token, work), /pendente/);
  guardedFinish(f, attempt, "not_started");
  f.v2.endHttpWork(token, work);
  f.v2.release(token);
  assert.equal(f.calls.length, 0);
});

test("chamada já iniciada após aborto conserva lease até resultado e fim do trabalho", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const scope = httpScope(f.cookie);
  const token = f.v2.acquire("http", scope);
  const work = f.v2.beginHttpWork(token, scope);
  const attempt = guardedClaimSesTest(f, token, scope, work, { campaignId: f.campaign.id, confirmName: f.campaign.name });
  guardedStart(f, attempt);
  scope.emit("aborted");
  assert.throws(() => f.v2.release(token), /pendente/);
  assert.throws(() => f.v2.endHttpWork(token, work), /pendente/);
  guardedFinish(f, attempt, "uncertain");
  assert.throws(() => f.v2.release(token), /pendente/);
  f.v2.endHttpWork(token, work);
  f.v2.release(token);
  assert.equal(f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE channel='ses-test'").get().state, "uncertain");
  assert.equal(f.calls.length, 0);
});

test("fechamento durante espera bloqueia claim; encerramento normal da leitura não bloqueia resposta", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const scope = httpScope(f.cookie);
  const token = f.v2.acquire("http", scope);
  const work = f.v2.beginHttpWork(token, scope);
  scope.emit("close"); // close após corpo completo não encerra a resposta.
  await Promise.resolve();
  scope.res.emit("finish");
  assert.throws(() => guardedClaimSesTest(f, token, scope, work, { campaignId: f.campaign.id, confirmName: f.campaign.name }), /indisponível/);
  assert.throws(() => f.v2.release(token), /pendente/);
  f.v2.endHttpWork(token, work);
  f.v2.release(token);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE mode='ses-test'").get().n, 0);
});

test("Express real aceita POST completo após espera com resposta ainda aberta", async (t) => {
  const f = await fixture(t, { queue: false });
  assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const app = express();
  app.use(express.json());
  app.post("/exercise", async (req, res, next) => {
    try {
      const cap = f.v2.acquire("http", req);
      const work = f.v2.beginHttpWork(cap, req);
      if (!req.destroyed) await timeout(new Promise((resolve) => req.once("close", resolve)));
      assert.equal(req.complete, true);
      assert.equal(req.aborted, false);
      assert.equal(req.destroyed, true);
      assert.equal(res.destroyed, false);
      const attempt = guardedClaimSesTest(f, cap, req, work, { campaignId: f.campaign.id, confirmName: f.campaign.name });
      guardedFinish(f, attempt, "not_started");
      f.v2.endHttpWork(cap, work);
      f.v2.release(cap);
      res.json({ ok: true });
    } catch (error) { next(error); }
  });
  const server = await listen(app);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/exercise`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: f.cookie }, body: "{}" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  } finally { await new Promise((resolve) => server.close(resolve)); }
  assert.equal(f.calls.length, 0);
});

for (const started of [false, true]) {
  test(`socket encerrado ${started ? "após" : "antes do"} início mantém trabalho e bloqueia novas ações`, async (t) => {
    const f = await fixture(t, { queue: false });
    assert.equal((await f.request("/api/contacts", "POST", { name: "Dono", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
    let signalAdmitted;
    const admitted = new Promise((resolve) => { signalAdmitted = resolve; });
    let resolveDone;
    let rejectDone;
    const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    const app = express();
    app.use(express.json());
    app.post("/exercise", (req, res) => {
      try {
        const cap = f.v2.acquire("http", req);
        const work = f.v2.beginHttpWork(cap, req);
        let attempt;
        if (started) {
          attempt = guardedClaimSesTest(f, cap, req, work, { campaignId: f.campaign.id, confirmName: f.campaign.name });
          guardedStart(f, attempt);
        }
        res.once("close", () => {
          try {
            assert.equal(res.destroyed, true);
            assert.throws(() => f.v2.release(cap), /pendente/);
            assert.throws(() => guardedClaimSesTest(f, cap, req, work, { campaignId: f.campaign.id, confirmName: f.campaign.name }), /indisponível/);
            if (started) {
              assert.throws(() => f.v2.endHttpWork(cap, work), /pendente/);
              guardedFinish(f, attempt, "uncertain");
            }
            f.v2.endHttpWork(cap, work);
            f.v2.release(cap);
            resolveDone();
          } catch (error) { rejectDone(error); }
        });
        signalAdmitted();
      } catch (error) { rejectDone(error); }
    });
    const server = await listen(app);
    const client = httpRequest({ hostname: "127.0.0.1", port: server.address().port, path: "/exercise", method: "POST", headers: { "Content-Type": "application/json", Cookie: f.cookie } });
    client.on("error", () => {});
    try {
      client.end("{}");
      await timeout(admitted);
      client.destroy();
      await timeout(done);
      const attempts = f.store.db.prepare("SELECT state FROM maintenance_send_attempts WHERE channel='ses-test'").all();
      assert.deepEqual(attempts.map((row) => row.state), started ? ["uncertain"] : []);
      assert.equal(f.calls.length, 0);
    } finally {
      client.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

test("corpo HTTP incompleto abortado não chega à admissão V2", async (t) => {
  const f = await fixture(t, { queue: false });
  let signalObserved;
  const observed = new Promise((resolve) => { signalObserved = resolve; });
  let signalAborted;
  const aborted = new Promise((resolve) => { signalAborted = resolve; });
  let admitted = false;
  const app = express();
  app.use((req, _res, next) => {
    req.once("aborted", signalAborted);
    signalObserved();
    next();
  });
  app.use(express.json());
  app.post("/exercise", (req, res) => {
    admitted = true;
    const cap = f.v2.acquire("http", req);
    f.v2.release(cap);
    res.end();
  });
  app.use((_error, _req, res, _next) => { if (!res.destroyed) res.status(400).end(); });
  const server = await listen(app);
  const client = httpRequest({ hostname: "127.0.0.1", port: server.address().port, path: "/exercise", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": "100", Cookie: f.cookie } });
  client.on("error", () => {});
  try {
    client.write('{"partial":');
    await timeout(observed);
    client.destroy();
    await timeout(aborted);
    assert.equal(admitted, false);
    assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts").get().n, 0);
  } finally {
    client.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("crash em outro processo deixa lease e tentativa prepared bloqueantes após reabertura", async (t) => {
  const f = await fixture(t);
  const job = f.jobs()[0];
  const source = `
    import { createStore } from './server/db.mjs';
    import { createMaintenanceV2 } from './server/maintenance-v2.mjs';
    const store=createStore(process.argv[1]);
    const fence=Object.freeze({});
    const v2=await createMaintenanceV2({store,identity:{installationId:'fixture-installation',hostId:'fixture-host',bootId:'fixture-boot'},appUrl:'https://posta.example.com',verifySendFence:c=>({valid:c===fence,held:true,generation:'fixture'})});
    const token=v2.acquire('worker');
    const section=v2.openSendSection(fence);
    v2.claimWorker(token,{tenant:process.argv[2],jobId:process.argv[3]},section);
    process.exit(0);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", source, f.path, f.tenant, job.id], { stdio: "pipe" });
  const reopened = new DatabaseSync(f.path);
  try {
    const row = reopened.prepare("SELECT a.state AS attempt,j.status,o.state AS operation,m.value AS lease FROM maintenance_send_attempts a JOIN maintenance_operations o ON o.operation_id=a.operation_id JOIN jobs j ON j.id=a.job_id LEFT JOIN meta m ON m.key=o.lease_key WHERE j.id=?").get(job.id);
    assert.deepEqual({ ...row }, { attempt: "prepared", status: "processing", operation: "open", lease: "worker" });
    const v2 = await createMaintenanceV2({ store: { db: reopened, get: f.store.get }, identity, appUrl, verifySendFence: (candidate) => f.authority.verify(candidate) });
    const cap = v2.acquire("worker");
    f.authority.held = true;
    const section = v2.openSendSection(f.authority.capability);
    assert.throws(() => v2.claimWorker(cap, { tenant: f.tenant, jobId: f.jobs()[1].id }, section), /reconciliação/);
    v2.closeSendSection(section);
    v2.release(cap);
  } finally { reopened.close(); }
  assert.equal(f.calls.length, 0);
});


for(const status of ['paused','cancelled'])test(`0017 marker ${status} after claim prevents the final provider call`,async(t)=>{
 const f=await fixture(t),token=f.v2.acquire('worker'),job=f.jobs()[0];let sends=0;
 const maintenance={...f.v2,claimWorker(capability,selector,section){
   const attempt=f.v2.claimWorker(capability,selector,section);
   const campaign=f.store.get(f.tenant,'campaigns',job.campaign);
   f.store.save(f.tenant,'campaigns',{...campaign,status},campaign.id);
   return attempt;
 }};
 const flow=createV2SendFlow({maintenance,...syntheticFence(f),send:async()=>{sends++;}});
 await assert.rejects(flow.worker(token,{tenant:f.tenant,jobId:job.id}));
 assert.equal(sends,0);assert.equal(f.store.db.prepare('SELECT state FROM maintenance_send_attempts WHERE job_id=?').get(job.id).state,'not_started');
 assert.equal(f.store.get(f.tenant,'campaigns',job.campaign).status,status);
 f.v2.release(token);
});
