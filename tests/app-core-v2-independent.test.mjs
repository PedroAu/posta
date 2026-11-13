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
  const migrations = await loadMigrations();
  applyUp({ db: f.store.db, databasePath: path, migrations, backupDirectory: join(dir, "backup"), env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" } });
  grantFixtureConsent(f, "marketing");
  // The owner here is a diagnostic-only recipient, not a marketing grant.
  if (mode === "ses") assert.equal((await f.request("/api/contacts", "POST", { name: "Owner", email: "owner@example.com", tag: "Cursos", consent: true })).status, 201);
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

test("QA independente: testes SES concorrentes nao duplicam tentativa ou envio", async (t) => {
  const f = await fixture(t, { mode: "ses" });
  const url = `/api/campaigns/${f.campaign.id}/send-test`;
  const payload = { email: "owner@example.com", confirmName: f.campaign.name };
  const responses = await Promise.all([f.request(url, "POST", payload), f.request(url, "POST", payload)]);
  assert.equal(responses.filter(r => r.status === 201).length, 1);
  assert.equal(responses.filter(r => [409,503].includes(r.status)).length, 1);
  assert.equal(f.sends(), 1);
  assert.equal(f.legacyCalls(), 0);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM maintenance_send_attempts WHERE channel='ses-test'").get().n, 1);
});

test("QA independente: troca do contato durante diagnostico nao confirma resultado antigo", async (t) => {
  let release; let signal;
  const waiting = new Promise(resolve => { signal = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { mode: "ses", onRefresh: async () => { signal(); await gate; } });
  const old = f.store.db.prepare("SELECT id FROM contacts WHERE tenant=? AND email=?").get(f.tenant, "owner@example.com");
  const pending = f.request(`/api/campaigns/${f.campaign.id}/send-test`, "POST", { email: "owner@example.com", confirmName: f.campaign.name });
  await waiting;
  const removed = await f.request(`/api/contacts/${old.id}`, "DELETE");
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  const replacement = await f.request("/api/contacts", "POST", { name: "Owner substituto", email: "owner@example.com", tag: "Cursos", consent: true });
  assert.equal(replacement.status, 201, JSON.stringify(replacement.data));
  release();
  const result = await pending;
  t.diagnostic(JSON.stringify({result, sends:f.sends()}));
  assert.equal(f.sends(), 0, `envio iniciou para outro contato: ${JSON.stringify(result)}`);
});

test("QA independente: runtime V2 e store devem controlar o mesmo banco", async (t) => {
  const a = await fixture(t); const b = await fixture(t);
  activateMaintenance(b.store.db, "fixture-owner");
  const beforeA = captureProtectedState(a.store.db).sha256;
  const beforeB = captureProtectedState(b.store.db).sha256;
  assert.throws(() => createAppCore({ env: { NODE_ENV: "test", DEMO_ENABLED: "false", REGISTRATION_ENABLED: "false", APP_URL: "https://posta.example.com" } }, {
    store: b.store, operationRuntime: a.operationRuntime,
    createProvider: env => createSyntheticProvider(env, {}), assertSendingAllowed() {},
  }), /Composição V2 inválida/);
  assert.equal(captureProtectedState(a.store.db).sha256, beforeA);
  assert.equal(captureProtectedState(b.store.db).sha256, beforeB);
});

test("runtime V2 recusa store clonado, capability copiada e troca posterior", async (t) => {
  const f = await fixture(t);
  const before = captureProtectedState(f.store.db).sha256;
  const core = (store, operationRuntime) => createAppCore({ env: { NODE_ENV: "test", APP_URL: "https://posta.example.com" } }, { store, operationRuntime, createProvider: env => createSyntheticProvider(env, {}), assertSendingAllowed() {} });
  assert.throws(() => core({ ...f.store }, f.operationRuntime), /Composição V2 inválida/);
  assert.throws(() => core(f.store, Object.freeze({ ...f.operationRuntime })), /Composição V2 inválida/);
  let invoked = 0;
  const forgedRuntime = new Proxy({}, { get() { invoked++; throw new Error("unexpected getter"); } });
  const otherStore = new Proxy({}, { getOwnPropertyDescriptor() { invoked++; throw new Error("unexpected getter"); } });
  assert.throws(() => core(f.store, forgedRuntime), /Composição V2 inválida/);
  assert.throws(() => core(otherStore, f.operationRuntime), /Composição V2 inválida/);
  assert.equal(invoked, 0);
  assert.throws(() => { f.store.db = {}; }, TypeError);
  assert.throws(() => { f.store.save = () => {}; }, TypeError);
  assert.equal(captureProtectedState(f.store.db).sha256, before);
});

for (const alias of [false, true]) {
  test(`runtime V2 recusa segunda conexão ao mesmo arquivo${alias ? " por hardlink" : ""}`, async (t) => {
    const f = await fixture(t);
    f.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const path = alias ? `${f.path}.alias` : f.path;
    if (alias) linkSync(f.path, path);
    const raw = new DatabaseSync(path);
    try {
      raw.exec("PRAGMA foreign_keys=ON");
      const other = await createStoreFromValidatedConnection(raw);
      const before = captureProtectedState(f.store.db).sha256;
      assert.throws(() => createAppCore({ env: { NODE_ENV: "test", APP_URL: "https://posta.example.com" } }, { store: other, operationRuntime: f.operationRuntime, createProvider: env => createSyntheticProvider(env, {}), assertSendingAllowed() {} }), /Composição V2 inválida/);
      assert.equal(captureProtectedState(f.store.db).sha256, before);
      assert.equal(captureProtectedState(other.db).sha256, before);
    } finally { raw.close(); }
  });
}
