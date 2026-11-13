import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readAudit } from "../scripts/approval-audit-readonly.mjs";
import { createStore } from "../server/db.mjs";
import { createCampaignRevision, approveCampaignRevision } from "../server/campaign-approvals.mjs";
import { applyUp, createPreMutationBackup, loadMigrations } from "../server/migrations/runner.mjs";

test("auditoria somente leitura verifica schema, sessão, tenant e histórico após reabertura", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-audit-"));
  const path = join(dir, "fixture.sqlite");
  const store = createStore(path);
  const session = "a".repeat(64), foreign = "b".repeat(64);
  const now = Date.parse("2026-11-10T12:00:00Z");
  try {
    const migrations = await loadMigrations();
    applyUp({ db: store.db, databasePath: path, migrations, backupDirectory: join(dir, "backup"), env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" } });
    for (const id of ["one", "two"]) {
      store.db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run(id, id, 0, JSON.stringify({ company: id, address: "Rua Exemplo, 123" }));
      store.db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run(`user-${id}`, id, `${id}@example.invalid`, id, "fixture");
    }
    store.db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(session, "user-one", now + 10000);
    store.db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(foreign, "user-two", now + 10000);
    store.addContact("one", { name: "Pessoa", email: "pessoa@example.invalid", tag: "Curso", status: "subscribed", consent: true, source: "fixture" });
    const campaign = store.save("one", "campaigns", { name: "Curso", subject: "Convite", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Curso", blocks: [{ id: "b1", type: "text", content: "Olá", url: "", color: "#45354d" }] });
    const args = { tenant: "one", actor: "user-one", campaign: campaign.id, purpose: "Curso", windowStart: "2026-11-10T11:00:00Z", windowEnd: "2026-11-10T13:00:00Z", now };
    const revision = createCampaignRevision(store, args);
    approveCampaignRevision(store, { ...args, revision: revision.id });
    const contact = store.db.prepare("SELECT id,email FROM contacts WHERE tenant='one'").get();
    store.db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("job-fixture", "one", campaign.id, contact.id, contact.email, "queued", "real", "<p>fixture</p>", "Convite", "envio@example.invalid", "retorno@example.invalid", "token-fixture", null, null, "2026-11-10T12:00:00Z");
    store.db.prepare("INSERT INTO campaign_job_approvals VALUES(?,?,?,?)").run("job-fixture", "one", campaign.id, revision.id);
    const count = store.db.prepare("SELECT COUNT(*) AS n FROM campaign_revisions").get().n;
    const result = await readAudit({ databasePath: path, session, campaign: campaign.id, revision: revision.id, now });
    assert.equal(result.content.subject, "Convite");
    assert.equal(result.approval.actor, "user-one");
    assert.equal(result.counts.eligible, 1);
    assert.equal(JSON.stringify(result).includes("pessoa@example.invalid"), false);
    await assert.rejects(readAudit({ databasePath: path, session: foreign, campaign: campaign.id, revision: revision.id, now }), /indisponível/);
    await assert.rejects(readAudit({ databasePath: path, session, campaign: campaign.id, revision: revision.id, now: now + 10001 }), /Sessão inválida/);
    const ro = new DatabaseSync(path, { readOnly: true });
    try {
      for (const sql of ["DELETE FROM campaign_revisions", "UPDATE campaign_revisions SET payload='{}'", "INSERT INTO campaign_revisions(id,tenant,campaign,created_by,created_at,version_hash,audience_hash,payload,window_start,window_end,invalidated_at,invalidation_reason) SELECT id,tenant,campaign,created_by,created_at,version_hash,audience_hash,payload,window_start,window_end,invalidated_at,invalidation_reason FROM campaign_revisions"]) {
        assert.throws(() => ro.exec(sql), /readonly/i);
      }
    } finally { ro.close(); }
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM campaign_revisions").get().n, count);
    const tables = ["tenants", "users", "sessions", "contacts", "suppressions", "entities", "jobs", "job_feedback", "provider_events", "meta", "schema_migrations", "campaign_revisions", "campaign_revision_members", "campaign_approvals", "campaign_job_approvals"];
    const capture = (db) => Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()]));
    store.db.exec("BEGIN IMMEDIATE");
    const before = capture(store.db);
    const snapshot = createPreMutationBackup({ databasePath: path, backupDirectory: join(dir, "manifest-backup"), action: "audit", schemaVersion: "0002" });
    store.db.exec("ROLLBACK");
    const backup = join(dir, "manifest-backup", snapshot.file), restored = join(dir, "restored.sqlite");
    const manifest = JSON.parse(readFileSync(join(dir, "manifest-backup", snapshot.manifestFile), "utf8"));
    assert.equal(createHash("sha256").update(readFileSync(backup)).digest("hex"), manifest.sha256);
    assert.equal(manifest.schemaVersion, "0002");
    assert.equal(manifest.integrity, "ok");
    execFileSync("python3", ["scripts/backup-sqlite.py", backup, restored]);
    const restoredDb = new DatabaseSync(restored, { readOnly: true });
    try {
      assert.equal(restoredDb.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.deepEqual(capture(restoredDb), before);
    } finally { restoredDb.close(); }
    const recovered = await readAudit({ databasePath: restored, session, campaign: campaign.id, revision: revision.id, now });
    assert.deepEqual(recovered, result);
    await assert.rejects(readAudit({ databasePath: restored, session: foreign, campaign: campaign.id, revision: revision.id, now }), /indisponível/);
    await assert.rejects(readAudit({ databasePath: restored, session, campaign: campaign.id, revision: revision.id, now: now + 10001 }), /Sessão inválida/);
    const corrupt = new DatabaseSync(restored);
    try { corrupt.exec("UPDATE schema_migrations SET checksum='invalid' WHERE id='0002'"); } finally { corrupt.close(); }
    await assert.rejects(readAudit({ databasePath: restored, session, campaign: campaign.id, revision: revision.id, now }), /Schema de auditoria incompatível/);
  } finally {
    try { store.db.close(); } catch {}
    rmSync(dir, { recursive: true });
  }
});
