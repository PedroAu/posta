import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CURRENT_SCHEMA_SQL } from "../server/migrations/0001-current-schema.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { SNS_IDENTITY_SCHEMA_SQL } from "../server/migrations/0003-sns-event-identity.mjs";
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from "../server/migrations/0004-maintenance-attribution.mjs";
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from "../server/migrations/0005-campaign-schedule-intents.mjs";
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from "../server/migrations/0006-schedule-operation-reconciliation.mjs";
import { QUEUE_RECONCILIATION_SCHEMA_SQL } from "../server/migrations/0007-queue-reconciliation.mjs";
import { SUPPRESSION_LOOKUP_SQL } from "../server/migrations/0009-suppression-lookup.mjs";
import { CONSENT_SUPPRESSION_GUARD_SQL } from "../server/migrations/0010-consent-suppression-guard.mjs";
import { CONSENT_LEDGER_SCHEMA_SQL, grantExplicitConsent, insertBoundCampaignJob } from "../server/consent-ledger.mjs";
import { activateMaintenance, acquireOperation } from "../server/maintenance.mjs";
import { inspectMaintenance, run } from "../scripts/maintenance-inspect-auth.mjs";
import { initializeManagedSpoolSchema } from "../server/intake/spool-schema.mjs";

test("inspeção autenticada somente leitura identifica leases sem liberar ou expor sessão", () => {
  const db = new DatabaseSync(":memory:");
  const token = "a".repeat(64);
  const other = "b".repeat(64);
  try {
    db.exec(CURRENT_SCHEMA_SQL);
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "fixture", 0, "{}");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", "owner@example.invalid", "Owner", "!");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("v", "t", "other@example.invalid", "Other", "!");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(token, "u", 2000);
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(other, "v", 2000);
    const release = acquireOperation(db, "worker");
    activateMaintenance(db, "fixture");
    const result = inspectMaintenance(db, token, "owner@example.invalid", 1000);
    assert.equal(result.active, true);
    assert.equal(result.drained, false);
    assert.equal(result.operations.length, 1);
    assert.equal(result.operations[0].kind, "worker");
    assert.equal(JSON.stringify(result).includes(token), false);
    assert.throws(() => inspectMaintenance(db, other, "owner@example.invalid", 1000), /Autenticação/);
    assert.throws(() => inspectMaintenance(db, token, "owner@example.invalid", 2000), /Autenticação/);
    assert.throws(() => inspectMaintenance(db, token, "", 1000), /Autenticação/);
    assert.equal(maintenanceLeaseCount(db), 1);
    release();
  } finally { db.close(); }
});

test("diagnóstico não autoriza retomada e redige valores de lease desconhecidos", () => {
  const db = new DatabaseSync(":memory:");
  const token = "a".repeat(64);
  const env = { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" };
  try {
    db.exec(CURRENT_SCHEMA_SQL);
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "fixture", 0, "{}");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", "owner@example.invalid", "Owner", "!");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(token, "u", 2000);
    activateMaintenance(db, "fixture");
    db.prepare("INSERT INTO meta VALUES(?,?)").run("posta_maintenance_lease:fixture", "secret-unsafe-kind");
    const first = inspectMaintenance(db, token, "owner@example.invalid", 1000, env);
    assert.equal(first.readyToResume, false);
    assert.ok(first.generation);
    assert.ok(first.blockers.includes("unreconciled_leases"));
    assert.ok(first.blockers.includes("external_fencing_not_attested"));
    assert.equal(first.operations[0].kind, "unknown");
    assert.equal(JSON.stringify(first).includes("secret-unsafe-kind"), false);
    assert.equal(first.snapshotSha256, inspectMaintenance(db, token, "owner@example.invalid", 1000, env).snapshotSha256);
    const unknownGate = inspectMaintenance(db, token, "owner@example.invalid", 1000, {});
    assert.ok(unknownGate.blockers.includes("send_gates_not_verified_disabled"));
    assert.notEqual(unknownGate.snapshotSha256, first.snapshotSha256);
  } finally { db.close(); }
});

function maintenanceLeaseCount(db) {
  return db.prepare("SELECT COUNT(*) AS n FROM meta WHERE substr(key,1,24)='posta_maintenance_lease:'").get().n;
}

test("inspeção recusa catálogo 0004 com sufixo NUL que o driver truncaria", () => {
  const db = new DatabaseSync(":memory:");
  const token = "a".repeat(64);
  try {
    db.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL + SNS_IDENTITY_SCHEMA_SQL + MAINTENANCE_ATTRIBUTION_SCHEMA_SQL);
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "fixture", 0, "{}");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", "owner@example.invalid", "Owner", "!");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(token, "u", 2000);
    assert.equal(inspectMaintenance(db, token, "owner@example.invalid", 1000).attribution.available, true);
    if (db.enableDefensive) db.enableDefensive(false);
    db.exec("PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql=CAST(CAST(sql AS BLOB)||x'006576696c' AS TEXT) WHERE name='maintenance_operations'; PRAGMA writable_schema=OFF");
    if (db.enableDefensive) db.enableDefensive(true);
    const result = inspectMaintenance(db, token, "owner@example.invalid", 1000);
    assert.equal(result.attribution.available, false);
    assert.equal(result.attribution.reason, "schema_0004_invalid");
    assert.equal(result.attribution.unresolved, null);
    assert.equal(result.readyToResume, false);
  } finally { db.close(); }
});

test("inspeção reconhece os schemas íntegros de 0004 a 0010 e recusa catálogo desconhecido", () => {
  const db = new DatabaseSync(":memory:");
  const token = "a".repeat(64), op = "00000000-0000-4000-8000-000000000001", attempt = "10000000-0000-4000-8000-000000000001", stamp = "2026-11-05T10:00:00.000Z";
  try {
    db.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL + SNS_IDENTITY_SCHEMA_SQL + MAINTENANCE_ATTRIBUTION_SCHEMA_SQL);
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "fixture", 0, "{}");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", "owner@example.invalid", "Owner", "!");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(token, "u", 2000);
    db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("j", "t", "c", "contact", "private@example.invalid", "failed", "ses", "private-body", "subject", "sender", "reply", "private-token", null, null, stamp);
    db.prepare("INSERT INTO maintenance_operations VALUES(?,?,?,?,?,?,?,?,?,?)").run(op, `posta_maintenance_lease:${op}`, "worker", "install", "instance", "host", "boot", stamp, null, "open");
    db.prepare("INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)").run(attempt, op, "t", "j", "worker", stamp, null, "prepared", null);
    for (const [version, schema] of [["0004", null], ["0005", CAMPAIGN_SCHEDULE_SCHEMA_SQL], ["0006", SCHEDULE_OPERATIONS_SCHEMA_SQL], ["0007", QUEUE_RECONCILIATION_SCHEMA_SQL], ["0008", CONSENT_LEDGER_SCHEMA_SQL], ["0009", SUPPRESSION_LOOKUP_SQL], ["0010", CONSENT_SUPPRESSION_GUARD_SQL]]) {
      if (schema) db.exec(schema);
      const result = inspectMaintenance(db, token, "owner@example.invalid", 1000);
      assert.equal(result.attribution.available, true, version);
      assert.equal(result.attribution.schemaVersion, version);
      assert.deepEqual(result.attribution.unresolved, { prepared: 1, uncertain: 0 });
      assert.equal(result.attribution.attempts[0].id, attempt);
      assert.equal(result.readyToResume, false);
      assert.doesNotMatch(JSON.stringify(result), /private@example|private-body|private-token/);
    }
    db.exec("CREATE TABLE unexpected_table(id TEXT)");
    const invalid = inspectMaintenance(db, token, "owner@example.invalid", 1000);
    assert.equal(invalid.attribution.available, false);
    assert.equal(invalid.attribution.unresolved, null);
    assert.equal(invalid.readyToResume, false);
  } finally { db.close(); }
});

test("diagnóstico de índice distingue vínculo antigo, ausente e identidade divergente sem expor tokens", () => {
  const db = new DatabaseSync(":memory:"), token = "a".repeat(64), stamp = "2026-11-05T12:00:00.000Z";
  try {
    db.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL + SNS_IDENTITY_SCHEMA_SQL + MAINTENANCE_ATTRIBUTION_SCHEMA_SQL + CAMPAIGN_SCHEDULE_SCHEMA_SQL + SCHEDULE_OPERATIONS_SCHEMA_SQL + QUEUE_RECONCILIATION_SCHEMA_SQL + CONSENT_LEDGER_SCHEMA_SQL);
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "fixture", 0, "{}");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", "owner@example.invalid", "Owner", "!");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(token, "u", 2000);
    db.prepare("INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)").run("c", "t", "person@example.invalid", "Pessoa", "tag", "subscribed", 1, "fixture", stamp);
    const args = { tenant: "t", contact: "c", purpose: "marketing", actor: "u", evidence: "fixture", now: new Date(stamp) };
    db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run("legacy", "t", "legacy-campaign", "c", "person@example.invalid", "failed", "smtp", "", "", "", "", "private-legacy-token", stamp);
    grantExplicitConsent(db, args);
    const job = { id: "bound", tenant: "t", campaign: "bound-campaign", contact: "c", email: "person@example.invalid", status: "queued", mode: "ses", html: "", subject: "", sender: "", reply_to: "", token: "b".repeat(64), created: stamp };
    db.exec("BEGIN"); insertBoundCampaignJob(db, { job, tenant: "t", contact: "c", purpose: "marketing", now: new Date(stamp) }); db.exec("COMMIT");
    const unsupported = { ...job, id: "unsupported", campaign: "other-campaign", token: "private-bound-token" };
    db.exec("BEGIN"); insertBoundCampaignJob(db, { job: unsupported, tenant: "t", contact: "c", purpose: "marketing", now: new Date(stamp) }); db.exec("COMMIT");
    let result = inspectMaintenance(db, token, "owner@example.invalid", 1000);
    assert.equal(result.tokenCoverage.counts.unbound, 1);
    assert.equal(result.tokenCoverage.counts.bound_current, 1);
    assert.equal(result.tokenCoverage.counts.unsupported_token, 1);
    assert.equal(result.tokenCoverage.indexReady, false);
    assert.doesNotMatch(JSON.stringify(result), /person@example|private-bound-token|private-legacy-token/);
    db.prepare("INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)").run("other", "t", "PERSON@example.invalid", "Outro", "tag", "subscribed", 1, "fixture", stamp);
    result = inspectMaintenance(db, token, "owner@example.invalid", 1000);
    assert.equal(result.tokenCoverage.counts.ambiguous_owner, 2);
    db.prepare("DELETE FROM contacts WHERE id='other'").run();
    db.prepare("UPDATE intake_subscription_epochs SET current=0 WHERE tenant='t' AND contact='c'").run();
    result = inspectMaintenance(db, token, "owner@example.invalid", 1000);
    assert.equal(result.tokenCoverage.counts.bound_historical, 1);
    db.prepare("UPDATE contacts SET email=? WHERE id='c'").run("different@example.invalid");
    result = inspectMaintenance(db, token, "owner@example.invalid", 1000);
    assert.equal(result.tokenCoverage.counts.identity_mismatch, 2);
    assert.equal(result.readyToResume, false);
  } finally { db.close(); }
});

test("inspeção informa tentativa incerta após encerramento e mantém detalhes no tenant autorizado", () => {
  const db = new DatabaseSync(":memory:");
  const token = "a".repeat(64);
  const op = "00000000-0000-4000-8000-000000000001";
  const attempt = "10000000-0000-4000-8000-000000000001";
  const foreignOp = "00000000-0000-4000-8000-000000000002";
  const foreignAttempt = "10000000-0000-4000-8000-000000000002";
  const now = "2026-11-05T10:00:00.000Z";
  const later = "2026-11-05T10:00:01.000Z";
  try {
    db.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL + SNS_IDENTITY_SCHEMA_SQL + MAINTENANCE_ATTRIBUTION_SCHEMA_SQL);
    for (const tenant of ["local", "foreign"]) db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run(tenant, tenant, 0, "{}");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "local", "owner@example.invalid", "Owner", "!");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(token, "u", 2000);
    for (const [tenant, job, operation, aid] of [["local", "job-local", op, attempt], ["foreign", "job-foreign", foreignOp, foreignAttempt]]) {
      db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(job, tenant, `campaign-${job}`, `contact-${job}`, `private-${job}@example.invalid`, "failed", "ses", "private-body", "subject", "sender", "reply", `token-${job}`, null, null, now);
      db.prepare("INSERT INTO maintenance_operations VALUES(?,?,?,?,?,?,?,?,?,?)").run(operation, `posta_maintenance_lease:${operation}`, "worker", "install", "instance", "host", "boot", now, null, "open");
      db.prepare("INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)").run(aid, operation, tenant, job, "worker", now, null, "prepared", null);
      db.prepare("UPDATE maintenance_send_attempts SET state='uncertain',finished_at=? WHERE attempt_id=?").run(later, aid);
      db.prepare("UPDATE maintenance_operations SET state='closed',ended_at=? WHERE operation_id=?").run(later, operation);
    }
    activateMaintenance(db, "fixture");
    const env = { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" };
    const result = inspectMaintenance(db, token, "owner@example.invalid", 1000, env);
    assert.equal(result.drained, true); // Legacy count, not permission to resume.
    assert.equal(result.readyToResume, false);
    assert.deepEqual(result.attribution.unresolved, { prepared: 0, uncertain: 2 });
    assert.deepEqual(result.attribution.attempts, [{ id: attempt, operationId: op, channel: "worker", state: "uncertain" }]);
    assert.ok(result.blockers.includes("uncertain_attempts"));
    assert.equal(result.gatesSource, "inspection_process_environment_only");
    const serialized = JSON.stringify(result);
    for (const secret of [token, foreignAttempt, foreignOp, "private-body", "private-job-local@example.invalid", "token-job-local"]) assert.equal(serialized.includes(secret), false);
    assert.equal(result.snapshotSha256, inspectMaintenance(db, token, "owner@example.invalid", 1000, env).snapshotSha256);
    const op3 = "00000000-0000-4000-8000-000000000003";
    const attempt3 = "10000000-0000-4000-8000-000000000003";
    db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("job-3", "local", "campaign-3", "contact-3", "three@example.invalid", "failed", "ses", "body", "subject", "sender", "reply", "token-3", null, null, now);
    db.prepare("INSERT INTO maintenance_operations VALUES(?,?,?,?,?,?,?,?,?,?)").run(op3, `posta_maintenance_lease:${op3}`, "worker", "install", "instance", "host", "boot", now, null, "open");
    db.prepare("INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)").run(attempt3, op3, "local", "job-3", "worker", now, null, "prepared", null);
    const changed = inspectMaintenance(db, token, "owner@example.invalid", 1000, env);
    assert.deepEqual(changed.attribution.unresolved, { prepared: 1, uncertain: 2 });
    assert.equal(changed.attribution.inconsistencies, 1);
    assert.ok(changed.blockers.includes("prepared_attempts"));
    assert.ok(changed.blockers.includes("operation_lease_inconsistency"));
    assert.notEqual(changed.snapshotSha256, result.snapshotSha256);
  } finally { db.close(); }
});

test("schema ausente ou parcial não é apresentado como zero de tentativas", () => {
  const db = new DatabaseSync(":memory:");
  const token = "a".repeat(64);
  try {
    db.exec(CURRENT_SCHEMA_SQL);
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "fixture", 0, "{}");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", "owner@example.invalid", "Owner", "!");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(token, "u", 2000);
    const missing = inspectMaintenance(db, token, "owner@example.invalid", 1000);
    assert.equal(missing.attribution.reason, "schema_0004_unavailable");
    assert.equal(missing.attribution.unresolved, null);
    assert.ok(missing.blockers.includes("attempt_attribution_unavailable"));
    db.exec("CREATE TABLE maintenance_operations(operation_id TEXT)");
    const partial = inspectMaintenance(db, token, "owner@example.invalid", 1000);
    assert.equal(partial.attribution.reason, "schema_0004_incomplete");
    assert.equal(partial.readyToResume, false);
  } finally { db.close(); }
});

test("inspeção recusa TEMP, ATTACH e transação alheia sem apagá-los", () => {
  const db = new DatabaseSync(":memory:");
  const token = "a".repeat(64);
  try {
    db.exec(CURRENT_SCHEMA_SQL);
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "fixture", 0, "{}");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", "owner@example.invalid", "Owner", "!");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(token, "u", 2000);
    const release = acquireOperation(db, "worker");
    activateMaintenance(db, "fixture");
    db.exec("CREATE TEMP TABLE meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO temp.meta VALUES('posta_maintenance_state','active')");
    assert.throws(() => inspectMaintenance(db, token, "owner@example.invalid", 1000), /Namespace/);
    assert.equal(maintenanceLeaseCount(db), 0); // Unqualified query sees TEMP.
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM main.meta WHERE key LIKE 'posta_maintenance_lease:%'").get().n, 1);
    db.exec("DROP TABLE temp.meta; CREATE TEMP VIEW sessions AS SELECT * FROM main.sessions");
    assert.throws(() => inspectMaintenance(db, token, "owner@example.invalid", 1000), /Namespace/);
    db.exec("DROP VIEW temp.sessions; CREATE TEMP TRIGGER hidden AFTER INSERT ON main.meta BEGIN SELECT 1; END");
    assert.throws(() => inspectMaintenance(db, token, "owner@example.invalid", 1000), /Namespace/);
    db.exec("DROP TRIGGER temp.hidden; ATTACH ':memory:' AS foreign_db");
    assert.throws(() => inspectMaintenance(db, token, "owner@example.invalid", 1000), /Namespace/);
    db.exec("DETACH foreign_db; BEGIN; INSERT INTO main.meta VALUES('uncommitted','preserve')");
    assert.throws(() => inspectMaintenance(db, token, "owner@example.invalid", 1000), /Conexão/);
    assert.equal(db.isTransaction, true);
    assert.equal(db.prepare("SELECT value FROM main.meta WHERE key='uncommitted'").get().value, "preserve");
    db.exec("ROLLBACK");
    release();
  } finally { db.close(); }
});

test("CLI readOnly consulta writes no WAL ativo e informa possível efeito físico", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-inspect-wal-"));
  const path = join(dir, "fixture.sqlite");
  const db = new DatabaseSync(path);
  const token = "a".repeat(64);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    db.exec(CURRENT_SCHEMA_SQL);
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "fixture", 0, "{}");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", "owner@example.invalid", "Owner", "!");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(token, "u", Date.now() + 60000);
    const release = acquireOperation(db, "worker");
    activateMaintenance(db, "fixture");
    assert.ok(statSync(`${path}-wal`).size > 0);
    const result = run(["--db", path], JSON.stringify({ session: token }), { SES_OWNER_EMAIL: "owner@example.invalid", SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" });
    assert.equal(result.leases, 1);
    assert.equal(result.drained, false);
    assert.equal(result.readyToResume, false);
    assert.equal(result.storageEffects, "sqlite_readonly_may_create_wal_shm_and_locks");
    assert.match(result.limitations, /WAL\/SHM/);
    release();
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("inspeção autenticada integra contagens locais do spool sem expor payload ou liberar recuperação", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-inspect-spool-"));
  const mainPath = join(dir, "principal.sqlite"), spoolPath = join(dir, "spool.sqlite"), token = "a".repeat(64);
  const main = new DatabaseSync(mainPath), spool = new DatabaseSync(spoolPath);
  try {
    main.exec(CURRENT_SCHEMA_SQL);
    main.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "fixture", 0, "{}");
    main.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", "owner@example.invalid", "Owner", "!");
    main.prepare("INSERT INTO sessions VALUES(?,?,?)").run(token, "u", Date.now() + 60000);
    activateMaintenance(main, "fixture");
    spool.exec("BEGIN"); initializeManagedSpoolSchema(spool); spool.exec("COMMIT");
    const insert = spool.prepare("INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    insert.run("id-1", "i", "t", "g", "unsubscribe", "p", Buffer.alloc(32, 1), Buffer.alloc(32, 2), "k", "e", Buffer.alloc(12, 1), Buffer.from("private-payload"), Buffer.alloc(16), "2026-11-07T12:00:00.000Z", "pending");
    insert.run("id-2", "i", "other", "g", "sns", "p", Buffer.alloc(32, 3), Buffer.alloc(32, 4), "k", "e", Buffer.alloc(12, 2), Buffer.from("private-event"), Buffer.alloc(16), "2026-11-07T12:00:00.000Z", "quarantine");
    spool.prepare("INSERT INTO intake_spool_conflicts VALUES(?,?)").run(Buffer.alloc(32, 5), "fixture");
    const env = { SES_OWNER_EMAIL: "owner@example.invalid", SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" };
    const result = run(["--db", mainPath, "--spool", spoolPath], JSON.stringify({ session: token }), env);
    assert.deepEqual(result.spool.counts, { pending: 1, applied: 0, quarantine: 1 });
    assert.deepEqual(result.spool.kinds, { unsubscribe: 1, sns: 1 });
    assert.equal(result.spool.conflicts, 1);
    assert.equal(result.spool.authenticated, false); assert.equal(result.spool.complete, false);
    assert.equal(result.readyToResume, false); assert.equal(result.spool.readyToResume, false);
    assert.doesNotMatch(JSON.stringify(result), /private-payload|private-event|id-1|id-2|aaaaaaaa/);
    assert.throws(() => run(["--db", mainPath, "--spool", mainPath], JSON.stringify({ session: token }), env), /Spool indisponível/);
    assert.throws(() => run(["--db", mainPath, "--spool", spoolPath], JSON.stringify({ session: "b".repeat(64) }), env), /Autenticação/);
    spool.exec("DROP INDEX intake_intents_key_history_idx");
    assert.throws(() => run(["--db", mainPath, "--spool", spoolPath], JSON.stringify({ session: token }), env), /managed schema/);
  } finally { spool.close(); main.close(); rmSync(dir, { recursive: true, force: true }); }
});
