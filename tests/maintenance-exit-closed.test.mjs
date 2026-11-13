import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { queueFixture } from "./helpers/queue-fixture.mjs";
import { createMaintenanceExitCore } from "../server/maintenance-exit-core.mjs";
import { createMaintenanceExitCore as createUnsafeFixtureKernel } from "./helpers/maintenance-exit-kernel-fixture.mjs";
import { applyUp, loadMigrations } from "../server/migrations/runner.mjs";
import { activateMaintenance, maintenanceStatus } from "../server/maintenance.mjs";

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "posta-closed-exit-"));
  const path = join(dir, "fixture.sqlite");
  const f = await queueFixture({ dbPath: path, count: 1 });
  t.after(async () => { await f.close(); rmSync(dir, { recursive: true, force: true }); });
  const db = f.store.db;
  applyUp({ db, databasePath: path, migrations: await loadMigrations(), backupDirectory: join(dir, "backup"), env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" } });
  activateMaintenance(db, "fixture");
  const user = db.prepare("SELECT id,tenant FROM users WHERE tenant=?").get(f.tenant);
  const session = db.prepare("SELECT token FROM sessions WHERE user=?").get(user.id).token;
  const generation = db.prepare("SELECT value FROM meta WHERE key='posta_maintenance_generation'").get().value;
  const request = { session, generation, evidenceDigest: "d".repeat(64), checkpointDigest: "c".repeat(64) };
  return { f, db, path, user, request };
}

test("saída fechada não executa wrapper, Promise ou callback retido", async (t) => {
  const { db, user, request } = await fixture(t);
  const service = createMaintenanceExitCore({ db, ownerUserId: user.id, tenantId: user.tenant, clock: Date.now });
  let called = 0;
  let retained;
  const wrapper = (callback) => { called++; retained = callback; return Promise.resolve(callback({})); };
  assert.throws(() => service.resume({ ...request, withFence: wrapper }), /autoridade não implementada/i);
  assert.equal(called, 0);
  assert.equal(retained, undefined);
  assert.equal(maintenanceStatus(db).active, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE value LIKE '%\"action\":\"resume\"%'").get().n, 0);
});

test("resultado indeterminado permanece desconhecido sem auditoria, inclusive após reabertura", async (t) => {
  const { db, path, user, request } = await fixture(t);
  const auditId = "posta_maintenance_audit:00000000-0000-4000-8000-000000000001";
  const args = { ...request, auditId };
  const service = createMaintenanceExitCore({ db, ownerUserId: user.id, tenantId: user.tenant, clock: Date.now });
  assert.deepEqual(service.inspectOutcome(args), { status: "outcome_unknown", readyToResume: false });
  const second = new DatabaseSync(path, { readOnly: true });
  try {
    const reopened = createMaintenanceExitCore({ db: second, ownerUserId: user.id, tenantId: user.tenant, clock: Date.now });
    assert.deepEqual(reopened.inspectOutcome(args), { status: "outcome_unknown", readyToResume: false });
  } finally { second.close(); }
  assert.equal(maintenanceStatus(db).active, true);
});

test("commit anterior de kernel inseguro é observado, sem afirmar rollback ou autorizar retomada", async (t) => {
  const { db, path, user, request } = await fixture(t);
  const capability = Object.freeze({});
  const unsafe = await createUnsafeFixtureKernel({ db, installationId: "fixture-installation", storeId: "fixture-store", ownerUserId: user.id, tenantId: user.tenant, clock: Date.now,
    withFence: (callback) => Promise.resolve(callback(capability)),
    verifyEvidence: (p) => ({ valid: p.capability === capability, held: true, installationId: p.installationId, storeId: p.storeId,
      ownerUserId: p.ownerUserId, tenantId: p.tenantId, generation: p.generation, evidenceDigest: p.evidenceDigest, checkpointDigest: p.checkpointDigest,
      fenceGeneration: "fixture-fence", hostFenced: true, databaseStable: true, sendGatesDisabled: true, ingressCovered: true, spoolDrained: true, checkpointVerified: true }) });
  assert.throws(() => unsafe.resume(request), /assíncrona/);
  assert.equal(maintenanceStatus(db).active, false);
  const auditId = db.prepare("SELECT key FROM meta WHERE value LIKE '%\"action\":\"resume\"%'").get().key;
  const second = new DatabaseSync(path, { readOnly: true });
  try {
    const reopened = createMaintenanceExitCore({ db: second, ownerUserId: user.id, tenantId: user.tenant, clock: Date.now });
    assert.deepEqual(reopened.inspectOutcome({ ...request, auditId }), { status: "audit_observed", readyToResume: false });
    assert.deepEqual(reopened.inspectOutcome({ ...request, auditId, evidenceDigest: "e".repeat(64) }), { status: "outcome_unknown", readyToResume: false });
  } finally { second.close(); }
});

test("auditoria ambígua, malformada ou excessiva mantém resultado desconhecido", async (t) => {
  const { db, user, request } = await fixture(t);
  const auditId = "posta_maintenance_audit:00000000-0000-4000-8000-000000000001";
  const service = createMaintenanceExitCore({ db, ownerUserId: user.id, tenantId: user.tenant, clock: Date.now });
  const valid = { action: "resume", userId: user.id, tenantId: user.tenant, generation: request.generation, evidenceDigest: request.evidenceDigest, checkpointDigest: request.checkpointDigest };
  const put = db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)");
  put.run(auditId, JSON.stringify(valid));
  assert.deepEqual(service.inspectOutcome({ ...request, auditId }), { status: "audit_observed", readyToResume: false });
  const duplicate = JSON.stringify(valid).replace('"action":"resume"', '"action":"other","action":"resume"');
  for (const value of [duplicate, '{"action":', JSON.stringify({ ...valid, padding: "x".repeat(16384) })]) {
    put.run(auditId, value);
    assert.deepEqual(service.inspectOutcome({ ...request, auditId }), { status: "outcome_unknown", readyToResume: false });
  }
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,CAST(? AS TEXT))").run(auditId, Buffer.concat([Buffer.from(JSON.stringify(valid)), Buffer.from([0]), Buffer.from('ambiguous')]));
  assert.deepEqual(service.inspectOutcome({ ...request, auditId }), { status: "outcome_unknown", readyToResume: false });
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,CAST(? AS TEXT))").run(auditId, Buffer.concat([Buffer.from(JSON.stringify(valid)), Buffer.from([0xff])]));
  assert.deepEqual(service.inspectOutcome({ ...request, auditId }), { status: "outcome_unknown", readyToResume: false });
  assert.equal(maintenanceStatus(db).active, true);
});
