import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueFixture } from "./helpers/queue-fixture.mjs";
import { applyUp, loadMigrations } from "../server/migrations/runner.mjs";
import { activateMaintenance, maintenanceStatus } from "../server/maintenance.mjs";
// Explicitly test the old CAS model as a fixture, never as an operational API.
import { createMaintenanceExitCore } from "./helpers/maintenance-exit-kernel-fixture.mjs";

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "posta-exit-core-"));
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
  const capability = Object.freeze({});
  const context = { db, installationId: "fixture-installation", storeId: "fixture-store", ownerUserId: user.id, tenantId: user.tenant, clock: Date.now,
    withFence: (fn) => fn(capability),
    verifyEvidence: (p) => ({ valid: p.capability === capability, held: true, installationId: p.installationId, storeId: p.storeId, ownerUserId: p.ownerUserId, tenantId: p.tenantId,
      generation: p.generation, evidenceDigest: p.evidenceDigest, checkpointDigest: p.checkpointDigest, fenceGeneration: "fixture-fence",
      hostFenced: true, databaseStable: true, sendGatesDisabled: true, ingressCovered: true, spoolDrained: true, checkpointVerified: true }) };
  return { db, f, context, request };
}

test("saída exige sessão, cobertura e fence e grava auditoria junto do CAS", async (t) => {
  const { db, context, request } = await fixture(t);
  const core = await createMaintenanceExitCore(context);
  assert.throws(() => core.resume({ ...request, session: "f".repeat(64) }), /Autorização/);
  assert.throws(() => core.resume({ ...request, generation: "stale" }), /encerrada/);
  const bad = await createMaintenanceExitCore({ ...context, verifyEvidence: (p) => ({ ...context.verifyEvidence(p), ingressCovered: false }) });
  assert.throws(() => bad.resume(request), /Evidência/);
  assert.equal(maintenanceStatus(db).active, true);
  const result = core.resume(request);
  assert.equal(result.status, "resumed");
  assert.equal(maintenanceStatus(db).active, false);
  const audit = JSON.parse(db.prepare("SELECT value FROM meta WHERE key=?").get(result.auditId).value);
  assert.equal(audit.action, "resume");
  assert.equal(audit.generation, request.generation);
  assert.equal(JSON.stringify(audit).includes(request.session), false);
  assert.throws(() => core.resume(request), /encerrada/);
});

test("perda da evidência após auditoria reverte auditoria e mudança de estado", async (t) => {
  const { db, f, context, request } = await fixture(t);
  const core = await createMaintenanceExitCore(context);
  const lease = "posta_maintenance_lease:00000000-0000-4000-8000-000000000001";
  db.prepare("INSERT INTO meta VALUES(?,?)").run(lease, "worker");
  assert.throws(() => core.resume(request), /encerrada/);
  db.prepare("DELETE FROM meta WHERE key=?").run(lease);
  db.exec("CREATE TEMP TRIGGER fail_exit BEFORE INSERT ON main.meta WHEN NEW.value LIKE '%\"action\":\"resume\"%' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  // A temporary trigger is rejected before any operation, not silently trusted.
  assert.throws(() => core.resume(request), /Namespace/);
  db.exec("DROP TRIGGER temp.fail_exit");
  let calls = 0;
  const losesFence = await createMaintenanceExitCore({ ...context, verifyEvidence: (p) => ({ ...context.verifyEvidence(p), held: ++calls < 3 }) });
  assert.throws(() => losesFence.resume(request), /Evidência/);
  assert.equal(maintenanceStatus(db).active, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE value LIKE '%\"action\":\"resume\"%'").get().n, 0);
  assert.equal(f.calls.length, 0);
});

test("tentativa incerta bloqueia saída mesmo com lease encerrado e job failed", async (t) => {
  const { db, f, context, request } = await fixture(t);
  const operation = "00000000-0000-4000-8000-000000000001";
  const attempt = "00000000-0000-4000-8000-000000000002";
  const lease = `posta_maintenance_lease:${operation}`;
  const at = "2026-11-05T12:00:00.000Z";
  const contact = f.contacts[0];
  db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,'failed','ses','','','','','fixture-token',?)")
    .run("fixture-job", f.tenant, f.campaign.id, contact.id, contact.email, at);
  db.prepare("INSERT INTO meta VALUES(?,?)").run(lease, "worker");
  db.prepare("INSERT INTO maintenance_operations VALUES(?,?,?,?,?,?,?,?,?,?)").run(operation, lease, "worker", "fixture-installation", "fixture-instance", "fixture-host", "fixture-boot", at, null, "open");
  db.prepare("INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)").run(attempt, operation, f.tenant, "fixture-job", "worker", at, null, "prepared", null);
  db.prepare("UPDATE maintenance_send_attempts SET state='uncertain',finished_at=? WHERE attempt_id=?").run(at, attempt);
  db.prepare("UPDATE maintenance_operations SET state='closed',ended_at=? WHERE operation_id=?").run(at, operation);
  db.prepare("DELETE FROM meta WHERE key=?").run(lease);
  assert.equal(maintenanceStatus(db).drained, true);
  const core = await createMaintenanceExitCore(context);
  assert.throws(() => core.resume(request), /encerrada/);
  assert.equal(maintenanceStatus(db).active, true);
  assert.equal(db.prepare("SELECT state FROM maintenance_send_attempts WHERE attempt_id=?").get(attempt).state, "uncertain");
});

test("cada requisito externo e vínculo da evidência é obrigatório", async (t) => {
  const { db, context, request } = await fixture(t);
  for (const key of ["hostFenced", "databaseStable", "sendGatesDisabled", "ingressCovered", "spoolDrained", "checkpointVerified", "ownerUserId", "tenantId", "storeId", "installationId", "evidenceDigest", "checkpointDigest", "generation"]) {
    const core = await createMaintenanceExitCore({ ...context, verifyEvidence: (p) => ({ ...context.verifyEvidence(p), [key]: false }) });
    assert.throws(() => core.resume(request), /Evidência/, key);
    assert.equal(maintenanceStatus(db).active, true);
  }
});

test("produção recusa callbacks de teste mesmo após a composição ter sido criada", async (t) => {
  const { db, context, request } = await fixture(t);
  const core = await createMaintenanceExitCore(context);
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    await assert.rejects(createMaintenanceExitCore(context), /Autoridade operacional/);
    assert.throws(() => core.resume(request), /Autoridade operacional/);
    assert.equal(maintenanceStatus(db).active, true);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});

test("perda depois do commit é incerta e não finge reversão", async (t) => {
  const { db, context, request } = await fixture(t);
  let calls = 0;
  const core = await createMaintenanceExitCore({ ...context, verifyEvidence: (p) => ({ ...context.verifyEvidence(p), held: ++calls < 4 }) });
  assert.throws(() => core.resume(request), /Evidência/);
  // COMMIT já ocorreu: chamar isso de rollback seria incorreto.
  assert.equal(maintenanceStatus(db).active, false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE value LIKE '%\"action\":\"resume\"%'").get().n, 1);
});
