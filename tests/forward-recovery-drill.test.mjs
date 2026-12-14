import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { applyUp, loadMigrations } from "../server/migrations/runner.mjs";
import { createStore } from "../server/db.mjs";
import { createCampaignRevision, approveCampaignRevision, requireCampaignApproval, inspectCampaignApproval } from "../server/campaign-approvals.mjs";
import { createApp } from "./helpers/app-fixture.mjs";
import { readAuditWithCatalog } from "../scripts/approval-audit-readonly.mjs";
import { acquireOperation, activateMaintenance, maintenanceStatus } from "../server/maintenance.mjs";
import { queueFixture, grantFixtureConsent } from "./helpers/queue-fixture.mjs";

const safeEnv = { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" };
const fixture = readFileSync("tests/fixtures/legacy-v0.sql", "utf8");
const tables = ["tenants", "users", "sessions", "contacts", "suppressions", "entities", "job_feedback", "provider_events", "meta", "campaign_revisions", "campaign_revision_members", "campaign_approvals", "campaign_job_approvals"];
const capture = (db) => Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()]));
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

test("correção forward sintética exige gates fechados e fila drenada, preserva ledger e é atômica", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "posta-forward-drill-")));
  const path = join(dir, "fixture.sqlite");
  let db = new DatabaseSync(path);
  try {
    db.exec(fixture);
    const base = (await loadMigrations()).filter((migration) => migration.id <= "0002");
    const opts = { db, databasePath: path, migrations: base, backupDirectory: join(dir, "initial"), env: safeEnv };
    assert.deepEqual(applyUp(opts).applied, ["0001", "0002"]);
    db.close();
    const store = createStore(path);
    db = store.db;
    opts.db = db;
    const session = "a".repeat(64);
    const now = Date.parse("2026-11-10T12:00:00Z");
    db.prepare("UPDATE tenants SET settings=? WHERE id=?").run(JSON.stringify({ company: "Fixture", address: "Rua Exemplo, 123" }), "tenant-fixture");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(session, "user-fixture", now + 10000);
    store.addContact("tenant-fixture", { name: "Pessoa", email: "pessoa@example.invalid", tag: "Curso", status: "subscribed", consent: true, source: "fixture" });
    const campaign = store.save("tenant-fixture", "campaigns", { name: "Curso", subject: "Convite", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Curso", blocks: [{ id: "b1", type: "text", content: "Olá", url: "", color: "#45354d" }] });
    const args = { tenant: "tenant-fixture", actor: "user-fixture", campaign: campaign.id, purpose: "Curso", windowStart: "2026-11-10T11:00:00Z", windowEnd: "2026-11-10T13:00:00Z", now };
    const revision = createCampaignRevision(store, args);
    approveCampaignRevision(store, { ...args, revision: revision.id });
    // Preserve both a legacy unlinked job and an already materialized job.
    const linked = db.prepare(`INSERT INTO jobs
      SELECT 'linked-job', ?, ?, contact, email, 'failed', 'smtp', '<p>Teste</p>',
             'Convite', 'envio@example.invalid', 'retorno@example.invalid',
             'linked-token', NULL, 'synthetic failure', ?
      FROM campaign_revision_members WHERE revision=?`)
      .run(args.tenant, campaign.id, new Date(now).toISOString(), revision.id);
    assert.equal(linked.changes, 1);
    db.prepare("INSERT INTO campaign_job_approvals VALUES(?,?,?,?)")
      .run("linked-job", args.tenant, campaign.id, revision.id);
    const release = acquireOperation(db, "fixture-inflight");
    assert.equal(typeof release, "function");
    assert.equal(activateMaintenance(db, "fixture-operator").drained, false);
    assert.equal(acquireOperation(db, "fixture-new"), null);
    const leaseProbe = { id: "0003", name: "lease-probe", description: "Exercício isolado.", reversible: false, checksum: "lease-probe", up() { throw new Error("não deve executar"); }, validateSchema(connection) { base[1].validateSchema(connection); } };
    const leaseBackup = join(dir, "lease-blocked");
    assert.throws(() => applyUp({ ...opts, migrations: [...base, leaseProbe], backupDirectory: leaseBackup }), /manutenção/i);
    assert.equal(existsSync(leaseBackup), false);
    release();
    assert.equal(maintenanceStatus(db).drained, true);
    const auditArgs = { databasePath: path, session, campaign: campaign.id, revision: revision.id, now };
    const auditBefore = await readAuditWithCatalog(auditArgs, base);
    db.prepare("UPDATE jobs SET status='failed',error=? WHERE id='job-fixture'").run("incident-fixture");
    const before = capture(db);
    const jobsBefore = db.prepare("SELECT * FROM jobs ORDER BY id").all();
    const ledger = db.prepare("SELECT * FROM schema_migrations ORDER BY id").all();
    const makeForward = (fail) => ({
      id: "0003", name: "synthetic-forward-reconciliation", description: "Exercício local sem transmissão.", reversible: false,
      checksum: createHash("sha256").update(`synthetic-forward-drill-${fail}`).digest("hex"),
      up(connection) {
        connection.prepare("UPDATE jobs SET error=? WHERE id=? AND status='failed' AND error=?").run("incident-fixture-reconciled", "job-fixture", "incident-fixture");
        if (fail) throw new Error("controlled forward failure");
      },
      validateSchema(connection) { base[1].validateSchema(connection); },
    });
    const blocked = { ...opts, migrations: [...base, makeForward(false)], backupDirectory: join(dir, "blocked") };
    assert.throws(() => applyUp({ ...blocked, env: { ...safeEnv, SEND_ENABLED: "true" } }), /gates/);
    db.prepare("UPDATE jobs SET status='processing' WHERE id='job-fixture'").run();
    assert.throws(() => applyUp(blocked), /fila ativa/);
    db.prepare("UPDATE jobs SET status='failed' WHERE id='job-fixture'").run();
    assert.throws(() => applyUp({ ...blocked, migrations: [...base, makeForward(true)], backupDirectory: join(dir, "failed") }), /controlled forward failure/);
    assert.equal(db.prepare("SELECT error FROM jobs WHERE id='job-fixture'").get().error, "incident-fixture");
    assert.deepEqual(db.prepare("SELECT * FROM schema_migrations ORDER BY id").all(), ledger);

    const result = applyUp({ ...blocked, backupDirectory: join(dir, "success") });
    assert.deepEqual(result.applied, ["0003"]);
    assert.deepEqual(capture(db), before);
    assert.deepEqual(db.prepare("SELECT * FROM jobs ORDER BY id").all().map((job) => ({ ...job })), jobsBefore.map((job) => ({ ...job, error: job.id === "job-fixture" ? "incident-fixture-reconciled" : job.error })));
    assert.equal(db.prepare("SELECT status FROM jobs WHERE id='job-fixture'").get().status, "failed");
    assert.equal(db.prepare("SELECT error FROM jobs WHERE id='job-fixture'").get().error, "incident-fixture-reconciled");
    assert.deepEqual(db.prepare("SELECT * FROM schema_migrations ORDER BY id LIMIT 2").all(), ledger);
    const auditAfter = await readAuditWithCatalog(auditArgs, blocked.migrations);
    assert.deepEqual(auditAfter, auditBefore);
    await assert.rejects(readAuditWithCatalog(auditArgs, base), /Schema de auditoria incompatível/);
    const backup = join(dir, "success", result.backup.file);
    const manifest = JSON.parse(readFileSync(join(dir, "success", result.backup.manifestFile), "utf8"));
    assert.equal(manifest.schemaVersion, "0002");
    assert.equal(manifest.source, path);
    assert.equal(manifest.destination, backup);
    assert.notEqual(manifest.source, manifest.destination);
    assert.equal(manifest.bytes, readFileSync(backup).length);
    assert.equal(manifest.integrity, "ok");
    assert.equal(digest(backup), manifest.sha256);
    const restored = join(dir, "restored.sqlite");
    execFileSync("python3", ["scripts/backup-sqlite.py", backup, restored]);
    const copy = new DatabaseSync(restored, { readOnly: true });
    try {
      assert.equal(copy.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.deepEqual(capture(copy), before);
      assert.deepEqual(copy.prepare("SELECT * FROM jobs ORDER BY id").all(), jobsBefore);
      assert.deepEqual(copy.prepare("SELECT * FROM schema_migrations ORDER BY id").all(), ledger);
      assert.equal(copy.prepare("SELECT error FROM jobs WHERE id='job-fixture'").get().error, "incident-fixture");
    } finally { copy.close(); }
    assert.deepEqual(await readAuditWithCatalog({ ...auditArgs, databasePath: restored }, base), auditBefore);
    await assert.rejects(readAuditWithCatalog({ ...auditArgs, databasePath: restored, session: "b".repeat(64) }, base), /Sessão inválida/);
    // Exercise failure, recovery and restart on the restored copy itself.
    // The immutable input backup remains available for another attempt.
    const restoreArgs = { databasePath: restored, env: safeEnv, migrations: blocked.migrations };
    const recovering = new DatabaseSync(restored);
    try {
      assert.equal(maintenanceStatus(recovering).drained, true);
      assert.throws(() => applyUp({ ...restoreArgs, db: recovering, migrations: [...base, makeForward(true)],
        backupDirectory: join(dir, "copy-failure") }), /controlled forward failure/);
      assert.deepEqual(capture(recovering), before);
      assert.deepEqual(recovering.prepare("SELECT * FROM jobs ORDER BY id").all(), jobsBefore);
      assert.deepEqual(recovering.prepare("SELECT * FROM schema_migrations ORDER BY id").all(), ledger);
      assert.equal(maintenanceStatus(recovering).drained, true);
      assert.deepEqual(applyUp({ ...restoreArgs, db: recovering, backupDirectory: join(dir, "copy-success") }).applied, ["0003"]);
    } finally { recovering.close(); }
    const restarted = new DatabaseSync(restored, { readOnly: true });
    try {
      assert.equal(maintenanceStatus(restarted).drained, true);
      assert.equal(restarted.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.deepEqual(restarted.prepare("PRAGMA foreign_key_check").all(), []);
      assert.deepEqual(capture(restarted), before);
      assert.deepEqual(restarted.prepare("SELECT * FROM jobs ORDER BY id").all(),
        db.prepare("SELECT * FROM jobs ORDER BY id").all());
      const records = restarted.prepare("SELECT * FROM schema_migrations ORDER BY id").all();
      assert.deepEqual(records.slice(0, -1), ledger);
      assert.equal(records.at(-1).id, "0003");
      assert.equal(records.at(-1).checksum, blocked.migrations.at(-1).checksum);
    } finally { restarted.close(); }
    assert.deepEqual(await readAuditWithCatalog({ ...auditArgs, databasePath: restored }, blocked.migrations), auditBefore);
    let calls = 0;
    const app = createApp({ dbPath: restored, env: { ...safeEnv, NODE_ENV: "test" },
      transport: { async sendMail() { calls++; throw new Error("unexpected transmission"); } } });
    const recovered = app.store.db;
    try {
      assert.equal(app.startedInMaintenance, true);
      const request = { ...args, revision: revision.id };
      assert.equal(requireCampaignApproval(app.store, request).id, revision.id);
      assert.throws(() => requireCampaignApproval(app.store, { ...request, now: Date.parse(args.windowEnd) }), { status: 409 });
      assert.throws(() => requireCampaignApproval(app.store, { ...args, campaign: "campaign-fixture" }), { status: 409 });
      // Simulate an edit in an isolated transaction. Preserve the original
      // recovered data even when an assertion fails.
      recovered.exec("BEGIN IMMEDIATE");
      try {
        recovered.prepare("UPDATE entities SET data=json_set(data,'$.subject','Alterado') WHERE tenant=? AND id=?")
          .run(args.tenant, campaign.id);
        assert.throws(() => requireCampaignApproval(app.store, request), { status: 409 });
        const stale = inspectCampaignApproval(app.store, request);
        assert.equal(stale.current, false);
        assert.equal(stale.invalidationReason, "campaign_changed");
        assert.equal(stale.approval.invalidation_reason, "campaign_changed");
      } finally { recovered.exec("ROLLBACK"); }
      await app.tick();
      await assert.rejects(app.materializeScheduleIntent(args.tenant, "blocked"), { status: 503 });
      assert.equal(calls, 0);
      assert.equal(maintenanceStatus(recovered).drained, true);
      assert.deepEqual(capture(recovered), before);
      assert.deepEqual(recovered.prepare("SELECT * FROM jobs ORDER BY id").all(),
        db.prepare("SELECT * FROM jobs ORDER BY id").all());
    } finally { recovered.close(); }
    assert.equal(digest(backup), manifest.sha256);
    db.close();
    db = new DatabaseSync(path, { readOnly: true });
    assert.equal(db.prepare("SELECT error FROM jobs WHERE id='job-fixture'").get().error, "incident-fixture-reconciled");
    assert.equal(db.prepare("SELECT status FROM jobs WHERE id='job-fixture'").get().status, "failed");
    assert.deepEqual(db.prepare("SELECT id FROM schema_migrations ORDER BY id").all().map((row) => row.id), ["0001", "0002", "0003"]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test("contenção real drena chamada sintética incerta antes da correção e restaura auditoria", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-forward-inflight-"));
  const path = join(dir, "fixture.sqlite");
  const base = await loadMigrations();
  const initialStore = createStore(path);
  applyUp({ db: initialStore.db, databasePath: path, migrations: base, backupDirectory: join(dir, "initial"), env: safeEnv });
  initialStore.db.close();
  let fixture, db, unblock;
  let sendCalls = 0;
  let signalStarted;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const held = new Promise((resolve) => { unblock = resolve; });
  try {
    fixture = await queueFixture({ dbPath: path, count: 1, transport: { async sendMail() { sendCalls++; signalStarted(); await held; throw new Error("synthetic ambiguous response"); } } });
    grantFixtureConsent(fixture, 'marketing');
    const endpoint = `/api/campaigns/${fixture.campaign.id}/revisions`;
    const review = await fixture.request(endpoint, "POST", { purpose: "marketing", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
    assert.equal(review.status, 201);
    assert.equal((await fixture.request(`${endpoint}/${review.data.id}/approve`, "POST", {})).status, 200);
    assert.equal((await fixture.control("send")).status, 200);
    const running = fixture.tick();
    await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error("chamada não iniciada")), 5000))]);
    const control = new DatabaseSync(path);
    try {
      assert.equal(activateMaintenance(control, "fixture-operator").drained, false);
      assert.equal((await fixture.request("/api/contacts", "POST", { name: "não gravar" })).status, 503);
      await fixture.tick();
      assert.equal(sendCalls, 1);
      unblock();
      await running;
      assert.equal(maintenanceStatus(control).drained, true);
      assert.equal(fixture.jobs()[0].status, "failed");
      await fixture.tick();
      assert.equal(sendCalls, 1);
    } finally { control.close(); }
    const session = fixture.cookie.split("=")[1];
    const auditArgs = { databasePath: path, session, campaign: fixture.campaign.id, revision: review.data.id };
    const auditBefore = await readAuditWithCatalog(auditArgs, base);
    await fixture.close(); fixture = undefined;
    db = new DatabaseSync(path);
    assert.equal(maintenanceStatus(db).drained, true);
    const before = capture(db);
    const jobsBefore = db.prepare("SELECT * FROM jobs ORDER BY id").all();
    const ledgerBefore = db.prepare("SELECT * FROM schema_migrations ORDER BY id").all();
    const nextId=String(Number(base.at(-1).id)+1).padStart(4,"0");
    const correction = { id: nextId, name: "synthetic-forward-audit", description: "Correção sintética de diagnóstico.", reversible: false, checksum: createHash("sha256").update("synthetic-forward-audit-v1").digest("hex"), up(connection) { connection.prepare("UPDATE jobs SET error=? WHERE status='failed'").run("resultado incerto; reconciliação necessária"); }, validateSchema(connection) { base.at(-1).validateSchema(connection); } };
    const catalog = [...base, correction];
    const result = applyUp({ db, databasePath: path, migrations: catalog, backupDirectory: join(dir, "forward"), env: safeEnv });
    assert.deepEqual(result.applied, [nextId]);
    assert.deepEqual(capture(db), before);
    assert.equal(db.prepare("SELECT status FROM jobs").get().status, "failed");
    assert.deepEqual(db.prepare("SELECT * FROM schema_migrations WHERE id!=? ORDER BY id").all(nextId), ledgerBefore);
    assert.equal(maintenanceStatus(db).drained, true);
    assert.deepEqual(await readAuditWithCatalog(auditArgs, catalog), auditBefore);
    await assert.rejects(readAuditWithCatalog(auditArgs, base), /Schema de auditoria incompatível/);
    const backup = join(dir, "forward", result.backup.file);
    const manifest = JSON.parse(readFileSync(join(dir, "forward", result.backup.manifestFile), "utf8"));
    assert.equal(digest(backup), manifest.sha256);
    assert.equal(manifest.integrity, "ok");
    const restored = join(dir, "restored.sqlite");
    execFileSync("python3", ["scripts/backup-sqlite.py", backup, restored]);
    const copy = new DatabaseSync(restored, { readOnly: true });
    try {
      assert.equal(copy.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.deepEqual(capture(copy), before);
      assert.deepEqual(copy.prepare("SELECT * FROM jobs ORDER BY id").all(), jobsBefore);
      assert.deepEqual(copy.prepare("SELECT * FROM schema_migrations ORDER BY id").all(), ledgerBefore);
    } finally { copy.close(); }
    assert.deepEqual(await readAuditWithCatalog({ ...auditArgs, databasePath: restored }, base), auditBefore);
    assert.equal(sendCalls, 1);
  } finally {
    unblock?.();
    if (fixture) await fixture.close();
    db?.close();
    rmSync(dir, { recursive: true });
  }
});
