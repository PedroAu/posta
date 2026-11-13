import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createStore } from "../server/db.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from "../server/campaign-schedule-schema.mjs";
import { createCampaignRevision, approveCampaignRevision } from "../server/campaign-approvals.mjs";
import { createRealScheduleIntent, cancelRealScheduleIntent } from "../server/campaign-schedule-intents.mjs";
import { evaluateScheduleIntent } from "../server/campaign-schedule-evaluation.mjs";

function fixture(path = ":memory:") {
  const store = createStore(path), db = store.db;
  db.exec(APPROVAL_SCHEMA_SQL + CAMPAIGN_SCHEDULE_SCHEMA_SQL);
  db.exec("CREATE TABLE campaign_schedule_materializations(intent_id TEXT PRIMARY KEY,tenant TEXT,campaign TEXT,revision TEXT,mode TEXT,job_count INTEGER,created_at TEXT); CREATE TABLE campaign_schedule_auto_attempts(intent_id TEXT PRIMARY KEY,tenant TEXT,campaign TEXT,created_at TEXT)");
  db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "Empresa", 0, JSON.stringify({ company: "Empresa", address: "Rua Exemplo, 123" }));
  db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", "owner@example.invalid", "Dona", "fixture");
  const contact = store.addContact("t", { name: "Pessoa", email: "pessoa@example.invalid", tag: "Cursos", status: "subscribed", consent: true, source: "fixture" });
  const campaign = store.save("t", "campaigns", { name: "Curso", status: "draft", subject: "Convite", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Cursos", blocks: [{ id: "b", type: "text", content: "Olá", url: "", color: "#45354d" }] });
  const now = Date.parse("2026-11-10T12:00:00Z");
  const args = { tenant: "t", actor: "u", campaign: campaign.id, purpose: "Curso", windowStart: "2026-11-10T13:00:00Z", windowEnd: "2026-11-10T14:00:00Z", now };
  const review = createCampaignRevision(store, args);
  approveCampaignRevision(store, { ...args, revision: review.id });
  const intent = createRealScheduleIntent(store, { ...args, revision: review.id, dueAt: "2026-11-10T13:00:00Z", mode: "ses" });
  return { store, contact, campaign, intent, now, args };
}
const evaluate = (f, now) => evaluateScheduleIntent(f.store, { tenant: "t", id: f.intent.id, now });

test("avaliador observa vencimento e janela sem jamais autorizar ou criar jobs", () => {
  const f = fixture();
  try {
    assert.equal(evaluate(f, f.now).reason, "not_due");
    assert.deepEqual(evaluate(f, f.now + 3600000), { id: f.intent.id, reason: "awaiting_fencing_and_provider_gate", materializationAuthorized: false });
    assert.equal(evaluate(f, f.now + 7200000).reason, "outside_approved_window");
    assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 0);
    assert.equal(f.store.get("t", "campaigns", f.campaign.id).status, "draft");
    assert.throws(() => evaluateScheduleIntent(f.store, { tenant: "outro", id: f.intent.id, now: f.now }));
    assert.throws(() => evaluate(f, NaN));
  } finally { f.store.db.close(); }
});

test("avaliador identifica tentativa, materialização e histórico indisponível sem autorizar", () => {
  for (const variant of ["attempt", "foreign-scope", "materialized", "missing"]) {
    const f = fixture(), db = f.store.db;
    try {
      const created = new Date(f.now).toISOString();
      if (variant === "attempt" || variant === "foreign-scope") db.prepare("INSERT INTO campaign_schedule_auto_attempts VALUES(?,?,?,?)").run(f.intent.id, variant === "attempt" ? "t" : "other", f.campaign.id, created);
      if (variant === "materialized") db.prepare("INSERT INTO campaign_schedule_materializations VALUES(?,?,?,?,?,?,?)").run(f.intent.id, "t", f.campaign.id, f.intent.revision, "ses", 1, created);
      if (variant === "missing") db.exec("DROP TABLE campaign_schedule_auto_attempts");
      const reasons = { attempt: "awaiting_reconciliation", "foreign-scope": "audit_inconsistent", materialized: "materialized", missing: "history_unavailable" };
      assert.deepEqual(evaluate(f, f.now + 3600000), { id: f.intent.id, reason: reasons[variant], materializationAuthorized: false });
      assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 0);
    } finally { db.close(); }
  }
});

test("manutenção, cancelamento e alterações de audiência impedem avaliação favorável", () => {
  for (const variant of ["maintenance", "cancelled", "consent", "suppression", "campaign", "approval"]) {
    const f = fixture(), db = f.store.db, due = f.now + 3600000;
    try {
      if (variant === "maintenance") db.prepare("INSERT INTO meta VALUES('posta_maintenance_state','active')").run();
      if (variant === "cancelled") cancelRealScheduleIntent(f.store, { tenant: "t", actor: "u", campaign: f.campaign.id, id: f.intent.id, now: f.now + 1000 });
      if (variant === "consent") db.prepare("UPDATE contacts SET consent=0 WHERE tenant='t'").run();
      if (variant === "suppression") db.prepare("INSERT INTO suppressions(tenant,email,created) VALUES(?,?,?)").run("t", "pessoa@example.invalid", new Date(f.now).toISOString());
      if (variant === "campaign") f.store.save("t", "campaigns", { ...f.campaign, subject: "Alterado" }, f.campaign.id);
      if (variant === "approval") db.prepare("UPDATE campaign_approvals SET invalidated_at=?,invalidation_reason='fixture' WHERE tenant='t'").run(new Date(f.now).toISOString());
      assert.equal(evaluate(f, due).reason, ["maintenance", "cancelled"].includes(variant) ? variant : "approval_invalid", variant);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 0);
    } finally { db.close(); }
  }
});

test("contenção e reabertura de SQLite não deixam transação nem criam jobs", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-evaluate-")), path = join(dir, "test.sqlite");
  const f = fixture(path), other = createStore(path);
  try {
    f.store.db.exec("PRAGMA busy_timeout=0");
    other.db.exec("BEGIN IMMEDIATE");
    assert.throws(() => evaluate(f, f.now + 3600000));
    other.db.exec("ROLLBACK");
    f.store.db.close();
    f.store = createStore(path);
    assert.equal(evaluate(f, f.now + 3600000).reason, "awaiting_fencing_and_provider_gate");
    assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 0);
  } finally { other.db.close(); f.store.db.close(); rmSync(dir, { recursive: true, force: true }); }
});
