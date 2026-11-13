import test from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { queueFixture, grantFixtureConsent } from "./helpers/queue-fixture.mjs";
import { createSyntheticProvider } from "./helpers/synthetic-provider.mjs";
import { createAppCore } from "../server/app-core.mjs";
import { createStoreFromValidatedConnection } from "../server/db.mjs";
import { createOperationRuntimeV2 } from "../server/operation-runtime-v2.mjs";
import { activateMaintenance } from "../server/maintenance.mjs";
import { applyUp, captureProtectedState, loadMigrations } from "../server/migrations/runner.mjs";

async function fixture(t, { denyFence = false, mode = "smtp", maintenanceAtStart = false, onRefresh = async () => {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "posta-core-v2-"));
  const path = join(dir, "fixture.sqlite");
  const f = await queueFixture({ dbPath: path, count: 2 });
  if (mode === "ses") assert.equal((await f.request("/api/contacts", "POST", { name: "Owner", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
  const migrations = await loadMigrations();
  applyUp({ db: f.store.db, databasePath: path, migrations, backupDirectory: join(dir, "backup"), env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" } });
  grantFixtureConsent(f, "marketing");
  const revisionUrl = `/api/campaigns/${f.campaign.id}/revisions`;
  const revision = await f.request(revisionUrl, "POST", { purpose: "marketing", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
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
  const operationRuntime = await createOperationRuntimeV2({
    store,
    identity: { installationId: "fixture-installation", hostId: "fixture-host", bootId: "fixture-boot" },
    appUrl: "https://posta.example.com",
    testPolicy: { enabled: true, owner: "owner@example.com", sender: "owner@example.com" },
    verifySendFence: (capability) => ({ valid: capability === authority.capability, held: authority.held, generation: "fixture" }),
    async withSendFence(callback) {
      if (denyFence) throw new Error("Guarda fechada.");
      authority.held = true;
      try { return await callback(authority.capability); }
      finally { authority.held = false; }
    },
    async send() { sends++; return `synthetic-provider-${sends}`; },
  });
  if (maintenanceAtStart) activateMaintenance(store.db, "fixture-owner");
  const options = { env: { NODE_ENV: "test", DEMO_ENABLED: "false", REGISTRATION_ENABLED: "false", EMAIL_PROVIDER: mode, SEND_ENABLED: "true", TEST_SEND_ENABLED: "true", APP_URL: "https://posta.example.com", VERIFIED_SENDER_EMAIL: "owner@example.com", SES_OWNER_EMAIL: "owner@example.com", SMTP_HOST: "smtp.example.invalid", SMTP_USER: "fixture", SMTP_PASSWORD: "fixture" } };
  const instance = createAppCore(options, {
    store,
    operationRuntime,
    assertSendingAllowed() {},
    createProvider: (env) => mode === "ses" ? {
      mode: "ses", owner: "owner@example.com",
      status: () => ({ ready: true, testEnabled: true, testReady: true, sender: "owner@example.com", canCheck: true }),
      async refresh() { await onRefresh(); }, canSendNow: () => true, remaining: () => 100,
      async send() { legacyCalls++; throw new Error("legacy adapter used"); },
    } : ({ ...createSyntheticProvider(env, {}), async send() { legacyCalls++; throw new Error("legacy adapter used"); } }),
  });
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); store.db.close(); rmSync(dir, { recursive: true, force: true }); });
  async function request(pathname, method = "GET", body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${pathname}`, { method, headers: { "X-Posta-Request": "1", Cookie: cookie, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(3000) });
    return { status: response.status, data: await response.json() };
  }
  return { path, store, instance, operationRuntime, cookie, tenant, campaign, request, sends: () => sends, legacyCalls: () => legacyCalls };
}

test("QA: getter interno nao deve trocar store apos validar binding", async (t) => {
  const a = await fixture(t); const b = await fixture(t);
  activateMaintenance(b.store.db, "fixture-owner");
  let reads = 0;
  const internal = { operationRuntime: a.operationRuntime, createProvider: env => createSyntheticProvider(env, {}), assertSendingAllowed() {}, get store() { return ++reads <= 2 ? a.store : b.store; } };
  const beforeA = captureProtectedState(a.store.db).sha256;
  const beforeB = captureProtectedState(b.store.db).sha256;
  assert.throws(() => createAppCore({ env: { NODE_ENV: "test", APP_URL: "https://posta.example.com" } }, internal), /Composição interna inválida/);
  assert.equal(reads, 0);
  assert.equal(captureProtectedState(a.store.db).sha256, beforeA);
  assert.equal(captureProtectedState(b.store.db).sha256, beforeB);
});

test("core recusa accessors e proxies de runtime, opções e ambiente antes de efeitos", async (t) => {
  const f = await fixture(t);
  const before = captureProtectedState(f.store.db).sha256;
  let invoked = 0;
  const base = { store: f.store, operationRuntime: f.operationRuntime, createProvider: env => createSyntheticProvider(env, {}), assertSendingAllowed() {} };
  for (const field of ["operationRuntime", "createProvider", "assertSendingAllowed"]) {
    const internal = { ...base };
    Object.defineProperty(internal, field, { enumerable: true, get() { invoked++; return base[field]; } });
    assert.throws(() => createAppCore({ env: { NODE_ENV: "test" } }, internal), /Composição interna inválida/);
  }
  const options = {};
  Object.defineProperty(options, "dbPath", { enumerable: true, get() { invoked++; return ":memory:"; } });
  assert.throws(() => createAppCore(options, base), /Composição interna inválida/);
  const env = {};
  Object.defineProperty(env, "NODE_ENV", { enumerable: true, get() { invoked++; return "test"; } });
  assert.throws(() => createAppCore({ env }, base), /Composição interna inválida/);
  const proxy = new Proxy(base, { get() { invoked++; throw new Error("unexpected"); }, ownKeys() { invoked++; throw new Error("unexpected"); } });
  assert.throws(() => createAppCore({ env: { NODE_ENV: "test" } }, proxy), /Composição interna inválida/);
  const callableProxy = new Proxy(() => {}, { apply() { invoked++; throw new Error("unexpected"); } });
  assert.throws(() => createAppCore({ env: { NODE_ENV: "test" } }, { ...base, createProvider: callableProxy }), /Composição interna inválida/);
  const transportProxy = new Proxy({}, { get() { invoked++; throw new Error("unexpected"); } });
  assert.throws(() => createAppCore({ env: { NODE_ENV: "test" }, transport: transportProxy }, base), /Composição interna inválida/);
  assert.equal(invoked, 0);
  assert.equal(captureProtectedState(f.store.db).sha256, before);
});

test("runtime V2 recusa accessors ou proxies no bootstrap antes de mutar store", async (t) => {
  const f = await fixture(t);
  const before = captureProtectedState(f.store.db).sha256;
  let invoked = 0;
  const identity = { installationId: "fixture", hostId: "host", bootId: "boot" };
  const inputs = { store: f.store, identity, appUrl: "https://posta.example.com", withSendFence() {}, send() {} };
  const bad = { ...inputs };
  Object.defineProperty(bad, "store", { enumerable: true, get() { invoked++; return f.store; } });
  await assert.rejects(createOperationRuntimeV2(bad), /Composição interna inválida/);
  const badIdentity = { ...identity };
  Object.defineProperty(badIdentity, "bootId", { enumerable: true, get() { invoked++; return "boot"; } });
  await assert.rejects(createOperationRuntimeV2({ ...inputs, identity: badIdentity }), /Composição interna inválida/);
  const proxy = new Proxy(inputs, { ownKeys() { invoked++; throw new Error("unexpected"); } });
  await assert.rejects(createOperationRuntimeV2(proxy), /Composição interna inválida/);
  await assert.rejects(createOperationRuntimeV2({ ...inputs, store: new Proxy(f.store, {}) }), /Composição V2 inválida/);
  await assert.rejects(createOperationRuntimeV2({ ...inputs, identity: new Proxy(identity, {}) }), /Composição interna inválida/);
  await assert.rejects(createOperationRuntimeV2({ ...inputs, send: new Proxy(() => {}, {}) }), /Composição V2 inválida/);
  assert.equal(invoked, 0);
  assert.equal(captureProtectedState(f.store.db).sha256, before);
});

test("runtime V2 usa identidade capturada antes de carregar catálogo assincronamente", async (t) => {
  const f = await fixture(t);
  const identity = { installationId: "installation-before", hostId: "host-before", bootId: "boot-before" };
  const inputs = { store: f.store, identity, appUrl: "https://posta.example.com", withSendFence() {}, send() {} };
  const loading = createOperationRuntimeV2(inputs);
  identity.installationId = "installation-after";
  inputs.store = {};
  const runtime = await loading;
  const release = runtime.acquireStartup();
  assert.equal(typeof release, "function");
  release();
  const row = f.store.db.prepare("SELECT installation_id,host_id,boot_id,state FROM maintenance_operations WHERE kind='startup' ORDER BY rowid DESC LIMIT 1").get();
  assert.equal(row.installation_id, "installation-before");
  assert.equal(row.host_id, "host-before");
  assert.equal(row.boot_id, "boot-before");
  assert.equal(row.state, "closed");
});

test("core mantém o store capturado mesmo que objeto de composição seja alterado depois", async (t) => {
  const a = await fixture(t); const b = await fixture(t);
  activateMaintenance(b.store.db, "fixture-owner");
  const beforeB = captureProtectedState(b.store.db).sha256;
  let originalGuard = 0; let replacementGuard = 0;
  const internal = { store: a.store, operationRuntime: a.operationRuntime, createProvider: env => createSyntheticProvider(env, {}), assertSendingAllowed() { originalGuard++; } };
  const instance = createAppCore({ env: { NODE_ENV: "test", DEMO_ENABLED: "false", REGISTRATION_ENABLED: "false", APP_URL: "https://posta.example.com" } }, internal);
  internal.store = b.store;
  internal.assertSendingAllowed = () => { replacementGuard++; };
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/contacts`, { method: "POST", headers: { "X-Posta-Request": "1", Cookie: b.cookie, "Content-Type": "application/json" }, body: JSON.stringify({ name: "QA", email: "getter@example.invalid", tag: "QA", consent: true }) });
    assert.equal(response.status, 401);
    assert.equal(captureProtectedState(b.store.db).sha256, beforeB);
    await fetch(`http://127.0.0.1:${server.address().port}/api/campaigns/${a.campaign.id}/send`, { method: "POST", headers: { "X-Posta-Request": "1", Cookie: a.cookie, "Content-Type": "application/json" }, body: JSON.stringify({ confirmName: a.campaign.name }) });
    assert.equal(originalGuard, 1);
    assert.equal(replacementGuard, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
