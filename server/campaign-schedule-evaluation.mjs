import { inspectCampaignApproval } from "./campaign-approvals.mjs";
import { maintenanceActive } from "./maintenance.mjs";
import { requireConsistentScheduleAudit } from "./campaign-schedule-intents.mjs";

// Diagnostic evaluation only: no provider, job, campaign or scheduler state is
// changed. This is deliberately not authority to materialize or transmit.
// `now` is supplied by trusted composition (and controlled by tests), never a
// request body. BEGIN IMMEDIATE makes the SQLite checks one coherent snapshot;
// It checks only the basic maintenanceActive state (also used by V2), not the
// additional V2 capability, lease, context or host fence. It is not a fence
// against a legacy process or an external mail provider.
export function evaluateScheduleIntent(store, { tenant, id, now = Date.now() }) {
  const db = store?.db;
  if (!db || db.isTransaction !== false || typeof tenant !== "string" || !tenant || typeof id !== "string" || !id || !Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime())) {
    throw new Error("Avaliação de agendamento indisponível.");
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const intent = db.prepare("SELECT * FROM campaign_schedule_intents WHERE tenant=? AND id=?").get(tenant, id);
    if (!intent) throw new Error("Intenção não encontrada.");
    const result = reason => ({ id: intent.id, reason, materializationAuthorized: false });
    // Absence of these tables is not evidence that a previous materialization
    // or an unresolved attempt does not exist in the required schema.
    const schemas = db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE type='table' AND name IN ('campaign_schedule_materializations','campaign_schedule_auto_attempts')").get().n;
    if (schemas !== 2) { db.exec("COMMIT"); return result("history_unavailable"); }
    try { requireConsistentScheduleAudit(db, intent); }
    catch { db.exec("COMMIT"); return result("audit_inconsistent"); }
    const materialized = db.prepare("SELECT 1 FROM campaign_schedule_materializations WHERE intent_id=?").get(id);
    if (materialized) { db.exec("COMMIT"); return result("materialized"); }
    // An earlier attempt in the same campaign remains blocking even if its
    // own intent was cancelled; cancellation is not a fencing proof.
    const attempted = db.prepare("SELECT 1 FROM campaign_schedule_auto_attempts WHERE (tenant=? AND campaign=?) OR intent_id IN (SELECT id FROM campaign_schedule_intents WHERE tenant=? AND campaign=?) LIMIT 1").get(tenant, intent.campaign, tenant, intent.campaign);
    if (attempted) { db.exec("COMMIT"); return result("awaiting_reconciliation"); }
    const audit = db.prepare("SELECT * FROM campaign_schedule_audit WHERE intent_id=?").all(id);
    const creates = audit.filter(row => row.action === "create");
    const cancels = audit.filter(row => row.action === "cancel");
    if (audit.length !== creates.length + cancels.length || creates.length !== 1 || cancels.length > 1 ||
      creates[0].tenant !== tenant || creates[0].campaign !== intent.campaign || creates[0].actor !== intent.actor || creates[0].created_at !== intent.created_at ||
      cancels.some(row => row.tenant !== tenant || row.campaign !== intent.campaign || typeof row.actor !== "string" || !row.actor || typeof row.created_at !== "string" || row.created_at < intent.created_at)) {
      db.exec("COMMIT"); return result("audit_inconsistent");
    }
    if (cancels.length) { db.exec("COMMIT"); return result("cancelled"); }
    if (maintenanceActive(db)) { db.exec("COMMIT"); return result("maintenance"); }
    const campaign = store.get(tenant, "campaigns", intent.campaign);
    if (!campaign || campaign.status !== "draft" || !db.prepare("SELECT 1 FROM users WHERE id=? AND tenant=?").get(intent.actor, tenant)) {
      db.exec("COMMIT"); return result("scope_invalid");
    }
    const due = Date.parse(intent.due_at);
    if (!Number.isFinite(due) || new Date(due).toISOString() !== intent.due_at) { db.exec("COMMIT"); return result("invalid_due_time"); }
    if (now < due) { db.exec("COMMIT"); return result("not_due"); }
    let review;
    try { review = inspectCampaignApproval(store, { tenant, campaign: intent.campaign, revision: intent.revision, now }); }
    catch { db.exec("COMMIT"); return result("approval_unavailable"); }
    if (!review.current || !review.approval || review.approval.invalidated_at || review.invalidatedAt) {
      db.exec("COMMIT"); return result("approval_invalid");
    }
    const start = Date.parse(review.window?.windowStart), end = Date.parse(review.window?.windowEnd);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || due < start || due >= end || review.windowState !== "active") {
      db.exec("COMMIT"); return result("outside_approved_window");
    }
    db.exec("COMMIT");
    return result("awaiting_fencing_and_provider_gate");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}
