import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { queueFixture, grantFixtureConsent } from "./helpers/queue-fixture.mjs";
import { createSyntheticProvider } from "./helpers/synthetic-provider.mjs";
import { createAppCore } from "../server/app-core.mjs";
import { createStoreFromValidatedConnection } from "../server/db.mjs";
import { createOperationRuntimeV2 } from "../server/operation-runtime-v2.mjs";
import { activateMaintenance } from "../server/maintenance.mjs";
import { applyUp, loadMigrations } from "../server/migrations/runner.mjs";
import { createRealScheduleIntent, cancelRealScheduleIntent, listRealScheduleIntents } from "../server/campaign-schedule-intents.mjs";

const REQUEST_TIMEOUT_MS = 10_000;

async function fixture(t, { denyFence = false, loseFenceAt = 0, onFenceCheck = () => {}, assertSendingAllowed = () => {}, onProviderRefresh = () => {}, isProviderReady = () => true, windowEnd = "2099-01-01T00:00:00Z", mode = "smtp", maintenanceAtStart = false, sendEnabled = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "posta-core-v2-"));
  const path = join(dir, "fixture.sqlite");
  const f = await queueFixture({ dbPath: path, count: 2 });
  if (mode === "ses") assert.equal((await f.request("/api/contacts", "POST", { name: "Owner", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const migrations = await loadMigrations();
  applyUp({ db: f.store.db, databasePath: path, migrations, backupDirectory: join(dir, "backup"), env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" } });
  grantFixtureConsent(f, "marketing");
  const revisionUrl = `/api/campaigns/${f.campaign.id}/revisions`;
  const revision = await f.request(revisionUrl, "POST", { purpose: "marketing", windowStart: "2020-01-01T00:00:00Z", windowEnd });
  assert.equal(revision.status, 201);
  assert.equal((await f.request(`${revisionUrl}/${revision.data.id}/approve`, "POST", {})).status, 200);
  const { cookie, tenant, campaign } = f;
  await f.close();

  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA foreign_keys=ON");
  const store = await createStoreFromValidatedConnection(raw);
  const authority = { held: false, capability: Object.freeze({}) };
  let sends = 0;
  let legacyCalls = 0;
  let fenceChecks = 0;
  const operationRuntime = await createOperationRuntimeV2({
    store,
    identity: { installationId: "fixture-installation", hostId: "fixture-host", bootId: "fixture-boot" },
    appUrl: "https://posta.example.com",
    testPolicy: { enabled: true, owner: "owner@example.com", sender: "owner@example.com" },
    verifySendFence: (capability) => { fenceChecks++; onFenceCheck(fenceChecks); return { valid: capability === authority.capability && (!loseFenceAt || fenceChecks < loseFenceAt), held: authority.held, generation: "fixture" }; },
    async withSendFence(callback) {
      if (denyFence) throw new Error("Guarda fechada.");
      authority.held = true;
      try { return await callback(authority.capability); }
      finally { authority.held = false; }
    },
    async send() { sends++; return `synthetic-provider-${sends}`; },
  });
  if (maintenanceAtStart) activateMaintenance(store.db, "fixture-owner");
  const options = { env: { NODE_ENV: "test", DEMO_ENABLED: "false", REGISTRATION_ENABLED: "false", EMAIL_PROVIDER: mode, SEND_ENABLED: sendEnabled ? "true" : "false", TEST_SEND_ENABLED: "true", APP_URL: "https://posta.example.com", VERIFIED_SENDER_EMAIL: "owner@example.com", SES_OWNER_EMAIL: "owner@example.com", SMTP_HOST: "smtp.example.invalid", SMTP_USER: "fixture", SMTP_PASSWORD: "fixture" } };
  const composition = {
    store,
    operationRuntime,
    assertSendingAllowed,
    createProvider: (env) => mode === "ses" ? {
      mode: "ses", owner: "owner@example.com",
      status: () => ({ ready: isProviderReady(), testEnabled: true, testReady: true, sender: "owner@example.com", canCheck: true }),
      async refresh() { await onProviderRefresh(); }, canSendNow: () => true, remaining: () => 100,
      async send() { legacyCalls++; throw new Error("legacy adapter used"); },
    } : ({ ...createSyntheticProvider(env, {}), async send() { legacyCalls++; throw new Error("legacy adapter used"); } }),
  };
  const instance = createAppCore(options, composition);
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function request(pathname, method = "GET", body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${pathname}`, { method, headers: { "X-Posta-Request": "1", Cookie: cookie, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    return { status: response.status, data: await response.json() };
  }
  return { store, path, instance, cookie, tenant, campaign, request, origin: `http://127.0.0.1:${server.address().port}`, restart: () => createAppCore({ env: { ...options.env, SEND_ENABLED: "true" } }, composition), sends: () => sends, legacyCalls: () => legacyCalls };
}

test("core V2 registra startup, HTTP e worker e envia apenas pelo fluxo V2", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request(`/api/campaigns/${f.campaign.id}/send`, "POST", { confirmName: f.campaign.name })).status, 200);
  await f.instance.tick();
  assert.equal(f.sends(), 2);
  assert.equal(f.legacyCalls(), 0);
  const db = f.store.db;
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts WHERE state='accepted'").get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM maintenance_operations WHERE kind='startup' AND state='closed'").get().n, 1);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM maintenance_operations WHERE kind='http' AND state='closed'").get().n >= 1);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM maintenance_operations WHERE kind='worker' AND state='closed'").get().n >= 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'posta_maintenance_lease:%'").get().n, 0);
});

test("rotas do receptor não admitem trabalho ou gravam pela aplicação V2", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request(`/api/campaigns/${f.campaign.id}/send`, "POST", { confirmName: f.campaign.name })).status, 200);
  const db = f.store.db;
  const { token } = db.prepare("SELECT token FROM jobs WHERE campaign=? LIMIT 1").get(f.campaign.id);
  const { changes } = db.prepare("SELECT total_changes() AS changes").get();
  for (const [path, method, body, type] of [
    [`/u/${token}`, "GET"],
    [`/u/${token}`, "POST", "", "application/x-www-form-urlencoded"],
    [`/U/${token}/one-click/`, "POST", "List-Unsubscribe=One-Click", "application/x-www-form-urlencoded"],
    ["/webhooks/ses", "POST", "{", "application/json"],
  ]) {
    const response = await fetch(f.origin + path, { method, body, headers: type ? { "content-type": type } : {} });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(await response.text(), "");
  }
  assert.equal(db.prepare("SELECT total_changes() AS changes").get().changes, changes);
});

test("guarda inválida bloqueia fila real e agenda antes de qualquer envio", async (t) => {
  for (const guard of [() => false, () => null, () => Promise.resolve(true), () => Promise.reject(new Error('guarda assíncrona'))]) {
    const f = await fixture(t, { assertSendingAllowed: guard });
    const result = await f.request(`/api/campaigns/${f.campaign.id}/send`, "POST", { confirmName: f.campaign.name });
    assert.equal(result.status, 503);
    const db = f.store.db;
    const actor = db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
    const revision = db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant, f.campaign.id).revision;
    const now = Date.now();
    const intent = createRealScheduleIntent(f.store, { tenant: f.tenant, actor, campaign: f.campaign.id, revision, mode: 'smtp', dueAt: new Date(now - 1000).toISOString(), now: now - 10000 });
    await assert.rejects(f.instance.materializeScheduleIntent(f.tenant, intent.id), /Autoridade de envio indisponível/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n, 0);
    assert.equal(f.sends(), 0);
  }
});

test("ausência do histórico de tentativas bloqueia fila real sem criar jobs", async (t) => {
  for (const mode of ["smtp", "ses"]) {
    const f = await fixture(t, { mode });
    const other = new DatabaseSync(f.path);
    try { other.exec("DROP TABLE campaign_schedule_auto_attempts"); }
    finally { other.close(); }
    const result = await f.request(`/api/campaigns/${f.campaign.id}/send`, "POST", { confirmName: f.campaign.name });
    assert.equal(result.status, 503, mode);
    assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n, 0);
    assert.equal(f.store.get(f.tenant, "campaigns", f.campaign.id).status, "draft");
    assert.equal(f.sends(), 0);
    assert.equal(f.legacyCalls(), 0);
  }
});

test("worker V2 pausa fila existente quando histórico de agendamento desaparece", async (t) => {
  for (const mode of ["smtp", "ses"]) {
    const f = await fixture(t, { mode });
    assert.equal((await f.request(`/api/campaigns/${f.campaign.id}/send`, "POST", { confirmName: f.campaign.name })).status, 200);
    const other = new DatabaseSync(f.path);
    try { other.exec("DROP TABLE campaign_schedule_auto_attempts"); }
    finally { other.close(); }
    await f.instance.tick();
    assert.equal(f.sends(), 0, mode);
    assert.equal(f.legacyCalls(), 0);
    assert.equal(f.store.get(f.tenant, "campaigns", f.campaign.id).status, "paused");
    assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM maintenance_send_attempts WHERE channel='worker'").get().n, 0);
    assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM jobs WHERE campaign=? AND status='queued'").get(f.campaign.id).n, 2 + Number(mode === "ses"));
  }
});

test("worker V2 não envia fila existente se surgir tentativa de agendamento não reconciliada", async (t) => {
  const f = await fixture(t), db = f.store.db;
  const actor = db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision = db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant, f.campaign.id).revision;
  const now = Date.now();
  const intent = createRealScheduleIntent(f.store, { tenant: f.tenant, actor, campaign: f.campaign.id, revision, mode: "smtp", dueAt: new Date(now + 60000).toISOString(), now });
  assert.equal((await f.request(`/api/campaigns/${f.campaign.id}/send`, "POST", { confirmName: f.campaign.name })).status, 200);
  db.prepare("INSERT INTO campaign_schedule_auto_attempts VALUES(?,?,?,?)").run(intent.id, f.tenant, f.campaign.id, new Date().toISOString());
  await f.instance.tick();
  assert.equal(f.sends(), 0);
  assert.equal(f.store.get(f.tenant, "campaigns", f.campaign.id).status, "paused");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM maintenance_send_attempts WHERE channel='worker'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs WHERE campaign=? AND status='queued'").get(f.campaign.id).n, 2);
});

test("perda da guarda bloqueia processamento de fila previamente criada", async (t) => {
  let allowed = true;
  const f = await fixture(t, { assertSendingAllowed: () => allowed });
  assert.equal((await f.request(`/api/campaigns/${f.campaign.id}/send`, "POST", { confirmName: f.campaign.name })).status, 200);
  allowed = false;
  await f.instance.tick();
  assert.equal(f.sends(), 0);
  assert.equal(f.store.get(f.tenant, 'campaigns', f.campaign.id).status, 'paused');
});

test("perda de autoridade durante atualização do SES não cria fila nem inicia teste", async (t) => {
  for (const route of ['send', 'send-test']) {
    let allowed = true;
    const f = await fixture(t, { mode: 'ses', assertSendingAllowed: () => allowed, onProviderRefresh: () => { allowed = false; } });
    const body = route === 'send-test' ? { email: 'owner@example.com', confirmName: f.campaign.name } : { confirmName: f.campaign.name };
    const result = await f.request(`/api/campaigns/${f.campaign.id}/${route}`, 'POST', body);
    assert.equal(result.status, 503);
    assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM jobs WHERE campaign=? AND mode IN ('ses','ses-test')").get(f.campaign.id).n, 0);
    assert.equal(f.sends(), 0);
  }
});

test("perda de autoridade durante atualização do SES pausa a fila antes do worker", async (t) => {
  let allowed = true;
  let ready = true;
  const f = await fixture(t, { mode: 'ses', assertSendingAllowed: () => allowed,
    isProviderReady: () => ready, onProviderRefresh: () => { if (!ready) { ready = true; allowed = false; } } });
  assert.equal((await f.request(`/api/campaigns/${f.campaign.id}/send`, 'POST', { confirmName: f.campaign.name })).status, 200);
  ready = false;
  await f.instance.tick();
  assert.equal(f.sends(), 0);
  assert.equal(f.store.get(f.tenant, 'campaigns', f.campaign.id).status, 'paused');
});

test("materialização interna é transacional, idempotente e não envia", async (t) => {
  const f = await fixture(t);
  const db=f.store.db;
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  const intent=createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now-1000).toISOString(),now:now-10000});
  const result=await f.instance.materializeScheduleIntent(f.tenant,intent.id);
  assert.equal(result.queued,2); assert.equal(f.sends(),0); assert.equal(f.legacyCalls(),0);
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_materializations WHERE intent_id=?").get(intent.id).n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM intake_job_consent WHERE tenant=?").get(f.tenant).n,2);
  assert.equal((await f.instance.materializeScheduleIntent(f.tenant,intent.id)).idempotent,true);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,2);
  assert.equal(listRealScheduleIntents(f.store,{tenant:f.tenant,campaign:f.campaign.id})[0].status,'materialized');
  assert.throws(()=>cancelRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,id:intent.id}),/materializada/);
});

test("materialização respeita guarda fechada e preserva intenção", async (t) => {
  const f=await fixture(t,{denyFence:true}), db=f.store.db;
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  const intent=createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now-1000).toISOString(),now:now-10000});
  await assert.rejects(f.instance.materializeScheduleIntent(f.tenant,intent.id));
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_materializations").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(f.sends(),0);
});

test("tick V2 mantém intenção real vencida fechada sem autoridade exclusiva comprovada", async (t) => {
  const f=await fixture(t), db=f.store.db;
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  const intent=createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now+150).toISOString(),now});
  await new Promise(resolve=>setTimeout(resolve,200));
  await f.instance.tick();
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_materializations WHERE intent_id=?").get(intent.id).n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(f.sends(),0);
  assert.equal(f.legacyCalls(),0);
  await f.instance.tick();
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(f.sends(),0);
});

test("tick V2 não materializa intenção quando a guarda de envio está fechada", async (t) => {
  const f=await fixture(t,{denyFence:true}), db=f.store.db;
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now+150).toISOString(),now});
  await new Promise(resolve=>setTimeout(resolve,200));
  await f.instance.tick();
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_auto_attempts").get().n,0);
  assert.equal(listRealScheduleIntents(f.store,{tenant:f.tenant,campaign:f.campaign.id})[0].status,'pending_safety_gate');
  await f.instance.tick();
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_auto_attempts").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_materializations").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(f.sends(),0);
});

test("intenção vencida com gate desligado permanece fechada após reinício", async (t) => {
  const f=await fixture(t,{sendEnabled:false}), db=f.store.db;
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now+150).toISOString(),now});
  await new Promise(resolve=>setTimeout(resolve,200));
  await f.instance.tick();
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_auto_attempts").get().n,0);
  const restarted=f.restart();
  await restarted.tick();
  assert.equal(listRealScheduleIntents(f.store,{tenant:f.tenant,campaign:f.campaign.id})[0].status,'pending_safety_gate');
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(f.sends(),0);
});

test("intenção que venceu durante parada permanece fechada ao iniciar", async (t) => {
  const f=await fixture(t), db=f.store.db;
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now-1000).toISOString(),now:now-10000});
  const restarted=f.restart();
  await restarted.tick();
  assert.equal(listRealScheduleIntents(f.store,{tenant:f.tenant,campaign:f.campaign.id})[0].status,'pending_safety_gate');
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(f.sends(),0);
});

test("ticks não consomem intenção real vencida mesmo após mudança da guarda", async (t) => {
  let allowed=false;
  const f=await fixture(t,{assertSendingAllowed(){if(!allowed) throw new Error('autoridade ausente');}}), db=f.store.db;
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now+150).toISOString(),now});
  await new Promise(resolve=>setTimeout(resolve,200));
  await f.instance.tick();
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_auto_attempts").get().n,0);
  allowed=true;
  await f.instance.tick();
  await f.instance.tick();
  assert.equal(listRealScheduleIntents(f.store,{tenant:f.tenant,campaign:f.campaign.id})[0].status,'pending_safety_gate');
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(f.sends(),0);
});

test("ticks de duas composições não consomem intenção real vencida", async (t) => {
  let allowed=false;
  const f=await fixture(t,{assertSendingAllowed(){if(!allowed) throw new Error('autoridade ausente');}}), db=f.store.db;
  // Neither tick consumes real scheduling intents. This tests that current
  // behavior only; it does not exercise cross-composition authority or claims.
  const other=f.restart();
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now+150).toISOString(),now});
  await new Promise(resolve=>setTimeout(resolve,220));
  await f.instance.tick();
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_auto_attempts").get().n,0);
  allowed=true;
  await other.tick();
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_auto_attempts").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(f.sends(),0);
});

test("diagnóstico: perda de autoridade não registra tentativa para segunda conexão", async (t) => {
  const f = await fixture(t, { assertSendingAllowed() { throw new Error("autoridade ausente"); } });
  const db = f.store.db;
  const actor = db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision = db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant, f.campaign.id).revision;
  const now = Date.now();
  const intent = createRealScheduleIntent(f.store, { tenant: f.tenant, actor, campaign: f.campaign.id, revision, mode: "smtp", dueAt: new Date(now - 1000).toISOString(), now: now - 10000 });
  const otherDb = new DatabaseSync(f.path);
  otherDb.exec("PRAGMA foreign_keys=ON");
  const otherStore = await createStoreFromValidatedConnection(otherDb);
  t.after(() => otherDb.close());
  const capability = Object.freeze({});
  let held = false, sends = 0;
  const runtime = await createOperationRuntimeV2({
    store: otherStore, identity: { installationId: "fixture-installation", hostId: "other-host", bootId: "other-boot" }, appUrl: "https://posta.example.com",
    verifySendFence: candidate => ({ valid: candidate === capability, held, generation: "fixture" }),
    async withSendFence(callback) { held = true; try { return await callback(capability); } finally { held = false; } },
    async send() { sends++; return "synthetic"; },
  });
  const env = { NODE_ENV: "test", DEMO_ENABLED: "false", REGISTRATION_ENABLED: "false", EMAIL_PROVIDER: "smtp", SEND_ENABLED: "true", TEST_SEND_ENABLED: "false", APP_URL: "https://posta.example.com", VERIFIED_SENDER_EMAIL: "owner@example.com", SMTP_HOST: "smtp.example.invalid", SMTP_USER: "fixture", SMTP_PASSWORD: "fixture" };
  const other = createAppCore({ env }, { store: otherStore, operationRuntime: runtime, assertSendingAllowed() {}, createProvider: current => createSyntheticProvider(current, {}) });
  await assert.rejects(f.instance.materializeScheduleIntent(f.tenant, intent.id), /autoridade ausente/);
  assert.equal(otherDb.prepare("SELECT COUNT(*) n FROM campaign_schedule_auto_attempts WHERE intent_id=?").get(intent.id).n, 0);
  // This records an unresolved limitation, not safe operational behavior:
  // the second composition cannot observe that the first observed denial.
  assert.equal((await other.materializeScheduleIntent(f.tenant, intent.id)).queued, 2);
  assert.equal(otherDb.prepare("SELECT COUNT(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n, 2);
  // The fixture has two distinct recipients. This is one materialization with
  // two jobs, not evidence of duplicate jobs or duplicate materializations.
  assert.equal(otherDb.prepare("SELECT COUNT(DISTINCT contact) n FROM jobs WHERE campaign=?").get(f.campaign.id).n, 2);
  assert.equal(otherDb.prepare("SELECT COUNT(*) n FROM campaign_schedule_materializations WHERE intent_id=?").get(intent.id).n, 1);
  // A repeated invocation after this completed materialization must reuse it;
  // this does not resolve the missing shared-authority failure above.
  assert.equal((await other.materializeScheduleIntent(f.tenant, intent.id)).idempotent, true);
  assert.equal(otherDb.prepare("SELECT COUNT(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n, 2);
  assert.equal(otherDb.prepare("SELECT COUNT(*) n FROM campaign_schedule_materializations WHERE intent_id=?").get(intent.id).n, 1);
  assert.equal(f.sends(), 0);
  assert.equal(sends, 0);
});

test("claim durável antes de queda não tenta materialização automaticamente", async (t) => {
  const f=await fixture(t), db=f.store.db;
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  const intent=createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now-1000).toISOString(),now:now-10000});
  db.prepare("INSERT INTO campaign_schedule_auto_attempts VALUES(?,?,?,?)").run(intent.id,f.tenant,f.campaign.id,new Date().toISOString());
  const path=db.prepare("PRAGMA database_list").all().find(x=>x.name==='main').file;
  const reopened=new DatabaseSync(path);
  try { assert.equal(reopened.prepare("SELECT count(*) n FROM campaign_schedule_auto_attempts WHERE intent_id=?").get(intent.id).n,1); }
  finally { reopened.close(); }
  assert.throws(()=>db.prepare("INSERT OR REPLACE INTO campaign_schedule_auto_attempts VALUES(?,?,?,?)").run(intent.id,f.tenant,f.campaign.id,new Date().toISOString()),/Tentativa indisponível/);
  await f.instance.tick();
  assert.equal(listRealScheduleIntents(f.store,{tenant:f.tenant,campaign:f.campaign.id})[0].status,'awaiting_reconciliation');
  await assert.rejects(f.instance.materializeScheduleIntent(f.tenant,intent.id), /reconcilia/i);
  const direct = await f.request(`/api/campaigns/${f.campaign.id}/send`, 'POST', { confirmName:f.campaign.name });
  assert.equal(direct.status,409);
  cancelRealScheduleIntent(f.store, { tenant:f.tenant, actor, campaign:f.campaign.id, id:intent.id });
  const cancelled=listRealScheduleIntents(f.store,{tenant:f.tenant,campaign:f.campaign.id})[0];
  assert.equal(cancelled.status,'cancelled');
  assert.equal(cancelled.campaignAttemptState,'recorded');
  const afterCancel = await f.request(`/api/campaigns/${f.campaign.id}/send`, 'POST', { confirmName:f.campaign.name });
  assert.equal(afterCancel.status,409);
  const next=createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now-500).toISOString(),now:now-10000});
  assert.ok(listRealScheduleIntents(f.store,{tenant:f.tenant,campaign:f.campaign.id}).every(item=>item.campaignAttemptState==='recorded'));
  await assert.rejects(f.instance.materializeScheduleIntent(f.tenant,next.id), /reconcilia/i);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(f.sends(),0);
});

test("perda da guarda antes do commit reverte jobs, vínculos e marcador", async (t) => {
  const f=await fixture(t,{loseFenceAt:5}), db=f.store.db;
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  const intent=createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now-1000).toISOString(),now:now-10000});
  await assert.rejects(f.instance.materializeScheduleIntent(f.tenant,intent.id));
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_materializations").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM intake_job_consent WHERE tenant=?").get(f.tenant).n,0);
  assert.equal(f.store.get(f.tenant,'campaigns',f.campaign.id).status,'draft');
  assert.equal(f.sends(),0);
});

test("perda da autoridade do host antes do commit reverte a materialização", async (t) => {
  let checks=0;
  const f=await fixture(t,{assertSendingAllowed(){ if (++checks === 3) throw new Error('autoridade perdida'); }}), db=f.store.db;
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  const intent=createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now-1000).toISOString(),now:now-10000});
  await assert.rejects(f.instance.materializeScheduleIntent(f.tenant,intent.id),/autoridade perdida/);
  assert.equal(checks,3);
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_materializations").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM intake_job_consent WHERE tenant=?").get(f.tenant).n,0);
  assert.equal(f.store.get(f.tenant,'campaigns',f.campaign.id).status,'draft');
  assert.equal(f.sends(),0);
});

test("retorno falso da autoridade na última verificação reverte a materialização", async (t) => {
  let checks = 0;
  const f = await fixture(t, { assertSendingAllowed: () => ++checks < 3 });
  const db = f.store.db;
  const actor = db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision = db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant, f.campaign.id).revision;
  const now = Date.now();
  const intent = createRealScheduleIntent(f.store, { tenant: f.tenant, actor, campaign: f.campaign.id, revision, mode: 'smtp', dueAt: new Date(now - 1000).toISOString(), now: now - 10000 });
  await assert.rejects(f.instance.materializeScheduleIntent(f.tenant, intent.id), /Autoridade de envio indisponível/);
  assert.equal(checks, 3);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM campaign_schedule_materializations").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n, 0);
  assert.equal(f.sends(), 0);
});

test("janela que expira na última verificação impede commit", async (t) => {
  let expired=false;
  const f=await fixture(t,{onFenceCheck(n){if(n===5) expired=true;}}), db=f.store.db;
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  const intent=createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now-1000).toISOString(),now:now-10000});
  const originalNow=Date.now;
  try {
    Date.now=()=>expired ? Date.parse('2100-01-01T00:00:00Z') : originalNow();
    await assert.rejects(f.instance.materializeScheduleIntent(f.tenant,intent.id));
  } finally { Date.now=originalNow; }
  assert.equal(expired,true);
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_materializations").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM intake_job_consent WHERE tenant=?").get(f.tenant).n,0);
  assert.equal(f.store.get(f.tenant,'campaigns',f.campaign.id).status,'draft');
  assert.equal(f.sends(),0);
});

test("perda da autoridade do host durante última verificação da guarda reverte commit", async (t) => {
  let hostHeld=true;
  const f=await fixture(t,{onFenceCheck(n){if(n===5) hostHeld=false;},assertSendingAllowed(){if(!hostHeld) throw new Error('autoridade perdida');}}), db=f.store.db;
  const actor=db.prepare("SELECT id FROM users WHERE tenant=?").get(f.tenant).id;
  const revision=db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=?").get(f.tenant,f.campaign.id).revision;
  const now=Date.now();
  const intent=createRealScheduleIntent(f.store,{tenant:f.tenant,actor,campaign:f.campaign.id,revision,mode:'smtp',dueAt:new Date(now-1000).toISOString(),now:now-10000});
  await assert.rejects(f.instance.materializeScheduleIntent(f.tenant,intent.id),/autoridade perdida/);
  assert.equal(hostHeld,false);
  assert.equal(db.prepare("SELECT count(*) n FROM campaign_schedule_materializations").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE campaign=?").get(f.campaign.id).n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM intake_job_consent WHERE tenant=?").get(f.tenant).n,0);
  assert.equal(f.store.get(f.tenant,'campaigns',f.campaign.id).status,'draft');
  assert.equal(f.sends(),0);
});

test("core V2 não usa caminho legado quando guarda recusa worker", async (t) => {
  const f = await fixture(t, { denyFence: true });
  assert.equal((await f.request(`/api/campaigns/${f.campaign.id}/send`, "POST", { confirmName: f.campaign.name })).status, 200);
  await f.instance.tick();
  assert.equal(f.sends(), 0);
  assert.equal(f.legacyCalls(), 0);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts").get().n, 0);
  assert.equal(f.store.get(f.tenant, "campaigns", f.campaign.id).status, "paused");
});

test("core V2 executa teste SES pelo fluxo vinculado à sessão", async (t) => {
  const f = await fixture(t, { mode: "ses" });
  const response = await f.request(`/api/campaigns/${f.campaign.id}/send-test`, "POST", { email: "owner@example.com", confirmName: f.campaign.name });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  assert.equal(response.data.status, "accepted");
  assert.equal(f.sends(), 1);
  assert.equal(f.legacyCalls(), 0);
  const attempt = f.store.db.prepare("SELECT channel,state FROM maintenance_send_attempts WHERE job_id=?").get(response.data.id);
  assert.equal(attempt.channel, "ses-test");
  assert.equal(attempt.state, "accepted");
});

test("core V2 não usa envio legado se a guarda recusar teste SES", async (t) => {
  const f = await fixture(t, { mode: "ses", denyFence: true });
  const response = await f.request(`/api/campaigns/${f.campaign.id}/send-test`, "POST", { email: "owner@example.com", confirmName: f.campaign.name });
  assert.equal(response.status, 503);
  assert.equal(f.sends(), 0);
  assert.equal(f.legacyCalls(), 0);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts").get().n, 0);
});

test("core recusa composição V2 incompleta sem abrir banco alternativo", () => {
  assert.throws(() => createAppCore({ dbPath: ":memory:" }, { store: {}, createProvider() {}, assertSendingAllowed() {} }), /Composição V2/);
  assert.throws(() => createAppCore({ dbPath: ":memory:" }, { operationRuntime: {}, createProvider() {}, assertSendingAllowed() {} }), /Composição V2/);
});

test("core V2 iniciado em manutenção recusa HTTP e worker sem lease legado", async (t) => {
  const f = await fixture(t, { maintenanceAtStart: true });
  assert.equal(f.instance.startedInMaintenance, true);
  assert.equal((await f.request("/api/state")).status, 503);
  await f.instance.tick();
  assert.equal(f.sends(), 0);
  assert.equal(f.legacyCalls(), 0);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM maintenance_operations WHERE state='open'").get().n, 0);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'posta_maintenance_lease:%'").get().n, 0);
});
