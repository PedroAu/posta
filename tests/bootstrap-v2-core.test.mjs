import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bootstrapV2Core as bootstrapV2Production, bootstrapV2CoreForTest as bootstrapV2Core } from "../server/bootstrap-v2-core.mjs";
import { applyUp, loadMigrations } from "../server/migrations/runner.mjs";
import { queueFixture, grantFixtureConsent } from "./helpers/queue-fixture.mjs";
import { privateIntakeFixture } from "./helpers/private-intake-fixture.mjs";
import { createSyntheticProvider } from "./helpers/synthetic-provider.mjs";
import { createDeliveryCore } from "../server/delivery-core.mjs";

const identity = Object.freeze({ installationId: "installation-fixture", hostId: "host-fixture", bootId: "boot-fixture" });
process.env.NODE_ENV = "test";
const env = Object.freeze({ NODE_ENV: "test", APP_URL: "https://posta.example.invalid", DEMO_ENABLED: "false", REGISTRATION_ENABLED: "false", EMAIL_PROVIDER: "smtp", SEND_ENABLED: "true", TEST_SEND_ENABLED: "true", VERIFIED_SENDER_EMAIL: "owner@example.com", SMTP_HOST: "smtp.example.invalid", SMTP_USER: "fixture", SMTP_PASSWORD: "fixture" });

async function fixture(t, { includeOwner = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "posta-v2-bootstrap-"));
  const path = join(dir, "fixture.sqlite");
  const f = await queueFixture({ dbPath: path, count: 2 });
  if (includeOwner) assert.equal((await f.request("/api/contacts", "POST", { name: "Owner", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  applyUp({ db: f.store.db, databasePath: path, migrations: await loadMigrations(), backupDirectory: join(dir, "backup"), env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" } });
  grantFixtureConsent(f, "Fixture");
  const revisionUrl = `/api/campaigns/${f.campaign.id}/revisions`;
  const revision = await f.request(revisionUrl, "POST", { purpose: "Fixture", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
  assert.equal(revision.status, 201);
  assert.equal((await f.request(`${revisionUrl}/${revision.data.id}/approve`, "POST", {})).status, 200);
  const { cookie, campaign } = f;
  await f.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { path, cookie, campaign, tenant: f.tenant };
}

function composition(path, state) {
  const capability = Object.freeze({});
  return {
    openExisting() { state.opens++; state.raw = new DatabaseSync(path); return state.raw; },
    verifyHostFence() { return { valid: state.held, held: state.held, generation: state.generation }; },
    identity,
    env,
    verifySendFence(value) { return { valid: value === capability, held: state.sendHeld, generation: "send-fixture" }; },
    async withSendFence(callback) {
      state.sendHeld = true;
      try { return await callback(capability); } finally { state.sendHeld = false; }
    },
    async send() { state.sends++; return `fixture-message-${state.sends}`; },
    createProvider: (configuration) => createSyntheticProvider(configuration, {}),
    assertSendingAllowed() {},
  };
}

test("bootstrap não teste rejeita callback de envio arbitrário antes de abrir banco", async () => {
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const config = composition("unused", state);
  config.env = { ...env, NODE_ENV: "production" };
  await assert.rejects(bootstrapV2Production(config), /Bootstrap V2 indisponível/);
  assert.equal(state.opens, 0);
  assert.equal(state.sends, 0);
});

test("env de configuração não libera callback no bootstrap principal", async () => {
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const config = composition("unused", state);
  assert.equal(config.env.NODE_ENV, "test");
  await assert.rejects(bootstrapV2Production(config), /Bootstrap V2 indisponível/);
  assert.equal(state.opens, 0);
  assert.equal(state.sends, 0);
});

test("bootstrap principal exige fence vinculado a spool, peer e banco mesmo com env de teste", async () => {
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const config = composition("unused", state);
  const diagnostics = { mode: "ses", owner: "owner@example.invalid", status() { return {}; }, async refresh() {}, remaining() { return 0; } };
  config.send = createDeliveryCore({}, diagnostics, {}).sendV2;
  await assert.rejects(bootstrapV2Production(config), /Bootstrap V2 indisponível/);
  config.intakeScope = { installationId: identity.installationId, tenantId: "t", storeId: "s", generationId: "g", epochId: "e", policyVersion: "p" };
  config.intakeFence = { assertConnected() {}, withSendFence() {} };
  await assert.rejects(bootstrapV2Production(config), /fence unavailable/);
  assert.equal(state.opens, 0);
  assert.equal(state.sends, 0);
});

test("entrada experimental recusa Lambda e processos fora do modo de teste", async () => {
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const previousMode = process.env.NODE_ENV, previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
  try {
    process.env.NODE_ENV = "development";
    await assert.rejects(bootstrapV2Core(composition("unused", state)), /Bootstrap V2 indisponível/);
    process.env.NODE_ENV = "test";
    process.env.AWS_LAMBDA_FUNCTION_NAME = "synthetic";
    await assert.rejects(bootstrapV2Core(composition("unused", state)), /Bootstrap V2 indisponível/);
    assert.equal(state.opens, 0);
  } finally {
    if (previousMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousMode;
    if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME; else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
  }
});

test("entrada experimental bloqueia trabalho se o modo do processo mudar", async t => {
  const f = await fixture(t);
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const instance = await bootstrapV2Core(composition(f.path, state));
  try {
    process.env.NODE_ENV = "development";
    await assert.rejects(instance.tick(), /Bootstrap V2 indisponível/);
    assert.equal(state.sends, 0);
  } finally {
    process.env.NODE_ENV = "test";
    instance.close();
  }
});

test("bootstrap V2 compõe catálogo validado, HTTP e fila sem caminho legado", async (t) => {
  const f = await fixture(t);
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const instance = await bootstrapV2Core(composition(f.path, state));
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); instance.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/campaigns/${f.campaign.id}/send`, { method: "POST", headers: { "X-Posta-Request": "1", Cookie: f.cookie, "Content-Type": "application/json" }, body: JSON.stringify({ confirmName: f.campaign.name }), signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  await instance.tick();
  assert.equal(state.opens, 1);
  assert.equal(state.sends, 2);
  const inspect = new DatabaseSync(f.path, { readOnly: true });
  try {
    assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts WHERE state='accepted'").get().n, 2);
    assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM maintenance_operations WHERE kind='startup' AND state='closed'").get().n, 1);
  } finally { inspect.close(); }
  state.held = false;
  const refused = await fetch(`http://127.0.0.1:${server.address().port}/api/state`, { headers: { "X-Posta-Request": "1", Cookie: f.cookie }, signal: AbortSignal.timeout(3000) });
  assert.equal(refused.status, 503);
  state.held = true;
  await assert.rejects(instance.tick(), /Bootstrap V2 indisponível/);
});

test("resultado incerto mantém campanha pausada e impede retomada ou nova tentativa", async t => {
  const f = await fixture(t);
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const config = composition(f.path, state);
  config.send = async () => { state.sends++; throw new Error("synthetic provider response lost"); };
  const instance = await bootstrapV2Core(config);
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); instance.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = action => fetch(`${base}/api/campaigns/${f.campaign.id}/${action}`, { method: "POST", headers: { "X-Posta-Request": "1", Cookie: f.cookie, "Content-Type": "application/json" }, body: JSON.stringify({ confirmName: f.campaign.name }) });
  assert.equal((await request("send")).status, 200);
  await instance.tick();
  const campaign = () => JSON.parse(state.raw.prepare("SELECT data FROM entities WHERE tenant=? AND kind='campaigns' AND id=?").get(f.tenant, f.campaign.id).data);
  const first = campaign();
  assert.equal(first.status, "paused");
  assert.match(first.pauseReason, /incerto/i);
  assert.equal(first.sentAt ?? null, null);
  assert.equal(state.raw.prepare("SELECT COUNT(*) n FROM maintenance_send_attempts WHERE state='uncertain'").get().n, 1);
  assert.equal((await request("resume")).status, 409);
  // A stale or externally changed queue state must not report a successful
  // resume while any V2 attempt still needs reconciliation.
  state.raw.prepare("UPDATE entities SET data=? WHERE tenant=? AND kind='campaigns' AND id=?").run(JSON.stringify({ ...first, status: "queued" }), f.tenant, f.campaign.id);
  assert.equal((await request("resume")).status, 409);
  state.raw.prepare("UPDATE entities SET data=? WHERE tenant=? AND kind='campaigns' AND id=?").run(JSON.stringify(first), f.tenant, f.campaign.id);
  await instance.tick();
  assert.equal(state.sends, 1);
  assert.equal(campaign().queueRevision, first.queueRevision);
});

for (const scenario of ["pending", "clear", "other-tenant"]) test(`worker V2 aplica o veto do spool antes da tentativa: ${scenario}`, async t => {
  const f = await fixture(t);
  const intake = privateIntakeFixture({ ordered: true, tenantId: scenario === "other-tenant" ? "other" : f.tenant });
  t.after(() => intake.close());
  const state = { held: true, generation: "host-1", opens: 0, sends: 0 };
  const config = composition(f.path, state);
  config.identity = { ...config.identity, installationId: intake.identity.installationId };
  config.intakeSpool = intake.spool;
  config.intakeScope = intake.scope;
  config.withSendFence = intake.withGlobalLock;
  config.verifySendFence = cap => ({ valid: cap.assertHeld(), held: true, generation: "send-fixture" });
  const instance = await bootstrapV2Core(config);
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); instance.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/campaigns/${f.campaign.id}/send`, {
    method: "POST", headers: { "X-Posta-Request": "1", Cookie: f.cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ confirmName: f.campaign.name }),
  });
  assert.equal(response.status, 200);
  if (scenario === "pending") await intake.coordinator.submitUnsubscribe("fixture-secret-token");
  await instance.tick();
  const expectedSends = scenario === "clear" ? 2 : 0;
  assert.equal(state.sends, expectedSends);
  assert.equal(state.raw.prepare("SELECT COUNT(*) n FROM jobs WHERE status='queued'").get().n, 2 - expectedSends);
  assert.equal(state.raw.prepare("SELECT COUNT(*) n FROM maintenance_send_attempts").get().n, expectedSends);
});

test("fechamento pendente bloqueia novas admissões e outro envio enquanto drena", async (t) => {
  const f = await fixture(t);
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const config = composition(f.path, state);
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  config.send = async () => { state.sends++; entered(); await pending; return "fixture-message"; };
  const instance = await bootstrapV2Core(config);
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(async () => { release(); await new Promise(resolve => server.close(resolve)); try { instance.close(); } catch { state.raw.close(); } });
  const url = `http://127.0.0.1:${server.address().port}`;
  const requestHeaders = { "X-Posta-Request": "1", Cookie: f.cookie, "Content-Type": "application/json" };
  assert.equal((await fetch(`${url}/api/campaigns/${f.campaign.id}/send`, { method: "POST", headers: requestHeaders, body: JSON.stringify({ confirmName: f.campaign.name }), signal: AbortSignal.timeout(3000) })).status, 200);
  const work = instance.tick();
  await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error("envio não iniciado")), 3000))]);
  assert.throws(() => instance.close(), /Operações ainda em andamento/);
  assert.equal((await fetch(`${url}/api/state`, { headers: requestHeaders, signal: AbortSignal.timeout(3000) })).status, 503);
  await assert.rejects(instance.tick(), /Bootstrap V2 indisponível/);
  release();
  await work;
  assert.equal(state.sends, 1);
});

test("perda de autoridade durante inicialização reverte recuperação da fila e preserva lease", async (t) => {
  const f = await fixture(t);
  const db = new DatabaseSync(f.path);
  try {
    const tenant = db.prepare('SELECT id FROM tenants LIMIT 1').get().id;
    db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run('interrupted',tenant,f.campaign.id,'fixture-contact','fixture@example.invalid','processing','smtp','','','','','fixture-token','2026-11-05T12:00:00Z');
  } finally { db.close(); }
  const state = { held: true, generation: 'host-1', sendHeld: false, opens: 0, sends: 0 };
  const config = composition(f.path, state);
  let providerReady = false, checks = 0;
  config.createProvider = configuration => { providerReady = true; return createSyntheticProvider(configuration, {}); };
  config.verifyHostFence = () => {
    if (providerReady && ++checks === 3) state.held = false;
    return { valid: state.held, held: state.held, generation: state.generation };
  };
  await assert.rejects(bootstrapV2Core(config), /Bootstrap V2 indisponível/);
  const inspect = new DatabaseSync(f.path, { readOnly: true });
  try {
    assert.equal(inspect.prepare("SELECT status FROM jobs WHERE id='interrupted'").get().status, 'processing');
    assert.equal(inspect.prepare("SELECT COUNT(*) n FROM maintenance_operations WHERE kind='startup' AND state='open'").get().n, 1);
  } finally { inspect.close(); }
});

test("perda de autoridade após aquisição da inicialização impede criação do provedor", async (t) => {
  const f = await fixture(t);
  const state = { held: true, generation: 'host-1', sendHeld: false, opens: 0, sends: 0 };
  const config = composition(f.path, state);
  let providers = 0;
  config.createProvider = configuration => { providers++; return createSyntheticProvider(configuration, {}); };
  config.verifyHostFence = () => {
    if (state.raw && state.raw.prepare("SELECT COUNT(*) n FROM maintenance_operations WHERE kind='startup' AND state='open'").get().n) state.held = false;
    return { valid: state.held, held: state.held, generation: state.generation };
  };
  await assert.rejects(bootstrapV2Core(config), /Bootstrap V2 indisponível/);
  assert.equal(providers, 0);
  const inspect = new DatabaseSync(f.path, { readOnly: true });
  try { assert.equal(inspect.prepare("SELECT COUNT(*) n FROM maintenance_operations WHERE kind='startup' AND state='open'").get().n, 1); }
  finally { inspect.close(); }
});

test("reinício preserva job com tentativa preparada e marca como falha apenas job sem tentativa", async (t) => {
  const f = await fixture(t), db = new DatabaseSync(f.path);
  const operation = '11111111-1111-4111-8111-111111111111', attempt = '22222222-2222-4222-8222-222222222222', stamp = '2026-11-05T12:00:00.000Z';
  try {
    const tenant = db.prepare('SELECT id FROM tenants LIMIT 1').get().id;
    const insert = db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    insert.run('prepared-job',tenant,f.campaign.id,'c1','first@example.invalid','processing','smtp','','','','','token1',stamp);
    insert.run('legacy-job',tenant,f.campaign.id,'c2','second@example.invalid','processing','smtp','','','','','token2',stamp);
    db.prepare('INSERT INTO meta VALUES(?,?)').run(`posta_maintenance_lease:${operation}`, 'worker');
    db.prepare('INSERT INTO maintenance_operations VALUES(?,?,?,?,?,?,?,?,?,?)').run(operation,`posta_maintenance_lease:${operation}`,'worker','installation-fixture','instance-fixture','host-fixture','boot-fixture',stamp,null,'open');
    db.prepare('INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)').run(attempt,operation,tenant,'prepared-job','worker',stamp,null,'prepared',null);
  } finally { db.close(); }
  const state = { held: true, generation: 'host-1', sendHeld: false, opens: 0, sends: 0 };
  const instance = await bootstrapV2Core(composition(f.path,state));
  try {
    const rows = state.raw.prepare("SELECT id,status FROM jobs WHERE id IN ('prepared-job','legacy-job') ORDER BY id").all();
    assert.deepEqual(rows.map(row => [row.id,row.status]), [['legacy-job','failed'],['prepared-job','processing']]);
    assert.equal(state.raw.prepare('SELECT state FROM maintenance_send_attempts WHERE attempt_id=?').get(attempt).state,'prepared');
    assert.throws(() => instance.close(), /Operações ainda em andamento/);
  } finally { state.raw.close(); }
});

test("perda observada do fence durante primeiro envio impede confirmação e segundo envio", async (t) => {
  const f = await fixture(t);
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const config = composition(f.path, state);
  config.send = async () => { state.sends++; state.held = false; return "fixture-message"; };
  const instance = await bootstrapV2Core(config);
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    // Simulate a process stop after the assertions. The prepared attempt and
    // lease remain durable; closing SQLite does not reconcile the send.
    state.raw.close();
  });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/campaigns/${f.campaign.id}/send`, { method: "POST", headers: { "X-Posta-Request": "1", Cookie: f.cookie, "Content-Type": "application/json" }, body: JSON.stringify({ confirmName: f.campaign.name }), signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  await assert.rejects(instance.tick(), /Bootstrap V2 indisponível/);
  assert.equal(state.sends, 1);
  const inspect = new DatabaseSync(f.path, { readOnly: true });
  try {
    assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts WHERE state='accepted'").get().n, 0);
    assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts WHERE state='prepared'").get().n, 1);
    assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM jobs WHERE mode='smtp' AND status='queued'").get().n, 1);
  } finally { inspect.close(); }
  assert.throws(() => instance.close(), /Operações ainda em andamento/);
});

test("autoridade perdida ao entrar na guarda não alcança o provedor", async (t) => {
  const f = await fixture(t);
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0, allowed: true };
  const config = composition(f.path, state);
  config.assertSendingAllowed = () => state.allowed;
  const originalFence = config.withSendFence;
  config.withSendFence = callback => originalFence(capability => { state.allowed = false; return callback(capability); });
  const instance = await bootstrapV2Core(config);
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); instance.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/campaigns/${f.campaign.id}/send`, { method: "POST", headers: { "X-Posta-Request": "1", Cookie: f.cookie, "Content-Type": "application/json" }, body: JSON.stringify({ confirmName: f.campaign.name }), signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  await instance.tick();
  assert.equal(state.sends, 0);
  const inspect = new DatabaseSync(f.path, { readOnly: true });
  try {
    assert.equal(inspect.prepare("SELECT COUNT(*) n FROM maintenance_send_attempts WHERE state='accepted'").get().n, 0);
    assert.equal(inspect.prepare("SELECT COUNT(*) n FROM maintenance_send_attempts WHERE state='uncertain'").get().n, 1);
  } finally { inspect.close(); }
});

test("perda observada do fence durante teste SES HTTP preserva tentativa incerta", async (t) => {
  const f = await fixture(t, { includeOwner: true });
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const config = composition(f.path, state);
  config.env = { ...env, EMAIL_PROVIDER: "ses", SES_OWNER_EMAIL: "owner@example.com" };
  config.testPolicy = { enabled: true, owner: "owner@example.com", sender: "owner@example.com" };
  config.createProvider = () => ({
    mode: "ses", owner: "owner@example.com",
    status: () => ({ ready: true, testEnabled: true, testReady: true, sender: "owner@example.com", canCheck: true }),
    async refresh() {}, canSendNow: () => true, remaining: () => 100,
  });
  config.send = async () => { state.sends++; state.held = false; return "fixture-message"; };
  const instance = await bootstrapV2Core(config);
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); state.raw.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/campaigns/${f.campaign.id}/send-test`, { method: "POST", headers: { "X-Posta-Request": "1", Cookie: f.cookie, "Content-Type": "application/json" }, body: JSON.stringify({ email: "owner@example.com", confirmName: f.campaign.name }), signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 503);
  assert.equal(state.sends, 1);
  const inspect = new DatabaseSync(f.path, { readOnly: true });
  try {
    assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts WHERE channel='ses-test' AND state='prepared'").get().n, 1);
    assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts WHERE channel='ses-test' AND state='accepted'").get().n, 0);
    assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM meta WHERE value='http' AND key LIKE 'posta_maintenance_lease:%'").get().n, 1);
  } finally { inspect.close(); }
  assert.throws(() => instance.close(), /Operações ainda em andamento/);
});

test("bootstrap V2 recusa falta de fence antes de abrir a conexão", async () => {
  const state = { held: false, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const config = composition("/not-used", state);
  await assert.rejects(bootstrapV2Core(config), /Bootstrap V2 indisponível/);
  assert.equal(state.opens, 0);
});

test("bootstrap V2 recusa bancos com journal externo antes de qualquer escrita de runtime", async (t) => {
  // Until all V2 writers use the main journal, accepting either half of that
  // journal would invalidate its authenticated snapshot on the first write.
  for (const tables of [["posta_freshness_head"], ["posta_freshness_log"], ["posta_freshness_head", "posta_freshness_log"]]) {
    const f = await fixture(t);
    const original = new DatabaseSync(f.path);
    try {
      for (const table of tables) original.exec(`CREATE TABLE ${table} (sentinel TEXT NOT NULL)`);
      for (const table of tables) original.prepare(`INSERT INTO ${table} VALUES (?)`).run("preservado");
    } finally { original.close(); }
    const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
    await assert.rejects(bootstrapV2Core(composition(f.path, state)), /Bootstrap V2 indisponível/);
    const inspect = new DatabaseSync(f.path, { readOnly: true });
    try {
      for (const table of tables) assert.equal(inspect.prepare(`SELECT sentinel FROM ${table}`).get().sentinel, "preservado");
      assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM maintenance_operations WHERE kind='startup'").get().n, 0);
      assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
    } finally { inspect.close(); }
    assert.equal(state.sends, 0);
  }
});

test("bootstrap V2 recusa perda de fence durante carregamento assíncrono sem adquirir lease", async (t) => {
  const f = await fixture(t);
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const config = composition(f.path, state);
  const open = config.openExisting;
  config.openExisting = () => {
    const db = open();
    queueMicrotask(() => { state.held = false; });
    return db;
  };
  await assert.rejects(bootstrapV2Core(config), /Bootstrap V2 indisponível/);
  const inspect = new DatabaseSync(f.path, { readOnly: true });
  try {
    assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM maintenance_operations WHERE kind='startup'").get().n, 0);
    assert.equal(inspect.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'posta_maintenance_lease:%'").get().n, 0);
  } finally { inspect.close(); }
});

test("bootstrap V2 não abre banco nem executa getter de composição inválida", async () => {
  const state = { held: true, generation: "host-1", sendHeld: false, opens: 0, sends: 0 };
  const config = composition("/not-used", state);
  let reads = 0;
  Object.defineProperty(config, "identity", { enumerable: true, get() { reads++; return identity; } });
  await assert.rejects(bootstrapV2Core(config), /Composição interna inválida/);
  assert.equal(reads, 0);
  assert.equal(state.opens, 0);
});
