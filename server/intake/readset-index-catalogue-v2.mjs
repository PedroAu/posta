// Fixed read-set indexes derived from actual domain queries. A distinct row is
// indexed once; its exact multiplicity remains in the primary authenticated
// multiset and must be proved against the same global root on every lookup.
import { canonicalRowV2, frameV2, macV2 } from "./authenticated-row-multiset-v2.mjs";

const definition = (id, table, fields, extra = {}) => Object.freeze({ id, table, fields: Object.freeze(fields), distinctRows: true, ...extra });
export const READSET_INDEX_DEFINITIONS_V2 = Object.freeze([
  definition("read_sessions_token_v1", "sessions", ["token"], { secret: "token" }),
  definition("read_users_id_v1", "users", ["id"]),
  definition("read_tenants_id_v1", "tenants", ["id"]),
  definition("read_entities_id_v1", "entities", ["id"]),
  definition("read_contacts_scope_v1", "contacts", ["tenant", "id"]),
  definition("read_suppressions_email_v1", "suppressions", ["tenant", "email"], { nocase: "email" }),
  definition("read_epochs_scope_v1", "intake_subscription_epochs", ["tenant", "contact", "purpose_id", "current", "epoch_id"]),
  definition("read_revision_purpose_v1", "intake_revision_purpose", ["revision"]),
  definition("read_revisions_id_v1", "campaign_revisions", ["id"]),
  definition("read_revision_identity_id_v1", "campaign_revision_identity", ["id"]),
  definition("read_approvals_order_v1", "campaign_approvals", ["tenant", "campaign", "approved_at", "id"]),
  definition("read_approvals_revision_v1", "campaign_approvals", ["tenant", "revision"]),
  definition("read_intents_id_v1", "campaign_schedule_intents", ["id"]),
  definition("read_intents_campaign_v1", "campaign_schedule_intents", ["tenant", "campaign", "id"]),
  definition("read_schedule_audit_v1", "campaign_schedule_audit", ["intent_id", "action"]),
  definition("read_materializations_v1", "campaign_schedule_materializations", ["intent_id"]),
  definition("read_attempts_intent_v1", "campaign_schedule_auto_attempts", ["intent_id"]),
  definition("read_attempts_campaign_v1", "campaign_schedule_auto_attempts", ["tenant", "campaign"]),
  definition("read_staging_intent_v1", "campaign_schedule_staging", ["tenant", "intent_id"]),
  definition("read_staging_id_v1", "campaign_schedule_staging", ["intent_id"]),
  definition("read_staging_materialization_v1", "campaign_schedule_staging", ["materialization_id"]),
  definition("read_staged_members_v1", "campaign_schedule_staged_jobs", ["intent_id", "contact", "job"]),
  definition("read_staged_job_v1", "campaign_schedule_staged_jobs", ["job"]),
  definition("read_jobs_campaign_v1", "jobs", ["tenant", "campaign", "mode", "id"]),
  definition("read_jobs_status_v1", "jobs", ["mode", "status", "id"]),
  definition("read_jobs_id_v1", "jobs", ["id"]),
  definition("read_jobs_token_v1", "jobs", ["token"], { secret: "token" }),
  definition("read_jobs_identity_v1", "jobs", ["campaign", "contact", "mode"]),
  definition("read_job_consent_v1", "intake_job_consent", ["job"]),
  definition("read_job_approval_v1", "campaign_job_approvals", ["job"]),
  definition("read_schedule_operation_v1", "campaign_schedule_operations", ["operation_id"]),
  definition("read_consent_operation_v1", "intake_consent_operations", ["operation_id"]),
  definition("read_meta_key_v1", "meta", ["key"]),
  definition("read_queue_operation_id_v1", "campaign_queue_control_operations", ["operation_id"]),
  definition("read_queue_control_state_v1", "campaign_queue_control_state", ["tenant", "campaign"]),
  definition("read_queue_quota_v1", "campaign_queue_quota", ["scope"]),
  definition("read_queue_campaign_counts_v1", "campaign_queue_campaign_counts", ["tenant", "campaign", "mode"]),
  definition("read_queue_intent_counts_v1", "campaign_queue_intent_counts", ["intent_id"]),
  definition("read_compact_revision_v1", "campaign_revision_compact", ["tenant", "revision"]),
  definition("read_compact_states_campaign_v1", "campaign_revision_compact_state", ["tenant", "campaign", "revision"]),
  definition("read_compact_revision_global_v1", "campaign_revision_compact", ["revision"]),
  definition("read_compact_state_v1", "campaign_revision_compact_state", ["tenant", "revision"]),
  definition("read_compact_validation_v1", "campaign_revision_validations", ["id"]),
  definition("read_compact_page_v1", "campaign_revision_validation_pages", ["validation_id", "position"]),
  definition("read_compact_tip_v1", "campaign_revision_validation_tip", ["revision"]),
  definition("read_compact_active_v1", "campaign_revision_validation_active", ["revision"]),
  definition("read_schedule_validation_v1", "campaign_schedule_validations", ["tenant", "intent_id"]),
  definition("read_schedule_validation_id_v1", "campaign_schedule_validations", ["intent_id"]),
  definition("read_stage_scope_v1", "campaign_schedule_stage_scope", ["singleton"]),
  definition("read_runtime_campaign_v1", "campaign_runtime_status", ["tenant", "campaign"]),
  definition("read_runtime_materialization_v1", "campaign_runtime_status", ["materialization_id"]),
  definition("read_runtime_campaign_global_v1", "campaign_runtime_status", ["campaign"]),
  definition("read_publish_scope_v1", "campaign_schedule_publish_scope", ["singleton"]),
]);
const fail = () => { throw new Error("Índice do read-set indisponível."); };
function escapeIndexBytes(value) {
  const parts = [];
  for (const byte of value) parts.push(...(byte === 0 ? [0, 255] : [byte]));
  parts.push(0, 0); return Buffer.from(parts);
}
export function encodeTypedIndexTupleV2(cells) {
  if (!Array.isArray(cells) || !cells.length) fail();
  return Buffer.concat(cells.map(cell => {
    if (!cell || !["null", "integer", "text", "blob"].includes(cell.type)) fail();
    if (cell.type === "null") { if (cell.value !== null) fail(); return Buffer.from([0x10, 0, 0]); }
    if (!(cell.value instanceof Uint8Array)) fail();
    let bytes = Buffer.from(cell.value), tag = cell.type === "integer" ? 0x20 : cell.type === "text" ? 0x30 : 0x40;
    if (cell.type === "integer") {
      const text = bytes.toString("ascii"); if (!/^(0|-?[1-9][0-9]*)$/.test(text) || !Buffer.from(text).equals(bytes)) fail();
      const integer = BigInt(text); if (integer < -(1n << 63n) || integer >= (1n << 63n)) fail();
      bytes = Buffer.alloc(8); bytes.writeBigUInt64BE(integer + (1n << 63n));
    }
    return Buffer.concat([Buffer.from([tag]), escapeIndexBytes(bytes)]);
  })).toString("hex");
}
// SQLite NOCASE stops ASCII comparison at NUL and then compares byte lengths.
// The original bytes are still authenticated in row_image/primary row HMAC.
export function sqliteNoCaseIndexCellV2(cell) {
  if (cell.type !== "text") return cell;
  if (!(cell.value instanceof Uint8Array)) fail();
  const bytes = Buffer.from(cell.value), zero = bytes.indexOf(0), prefix = bytes.subarray(0, zero < 0 ? bytes.length : zero);
  const folded = Buffer.from(prefix.map(byte => byte >= 65 && byte <= 90 ? byte + 32 : byte));
  const size = Buffer.alloc(8); size.writeBigUInt64BE(BigInt(bytes.length));
  // Keep the TEXT storage-class tag: a legacy BLOB containing these same
  // framed bytes must not compare equal to a TEXT value under SQLite NOCASE.
  return { type: "text", value: frameV2([size, folded]) };
}
export function readSetPrefixV2({ key, scope, definition, cells, equality = false }) {
  if (!Array.isArray(cells) || !cells.length || cells.length > definition.fields.length || (equality && cells.some(cell => cell.type === "null"))) fail();
  const values = cells.map((cell, i) => {
    if (equality) {
      // SQLite affinity can convert a query literal before equality. This
      // fixed reader does not claim absence for a differently typed literal
      // that would be converted by SQL; the domain must supply its field type.
      const declared = definition.columns[definition.positions[i]].type.toUpperCase();
      const affinity = declared.includes("INT") ? "integer" : /CHAR|CLOB|TEXT/.test(declared) ? "text" : declared === "" || declared.includes("BLOB") ? "none" : /REAL|FLOA|DOUB/.test(declared) ? "real" : "numeric";
      if ((affinity === "text" && cell.type === "integer") || (["integer", "numeric"].includes(affinity) && cell.type === "text") || affinity === "real") fail();
    }
    const field = definition.fields[i];
    if (field === definition.secret) return { type: "blob", value: Buffer.from(macV2(key, "posta/main-v2/secret-index-key", scope, definition.id, field, canonicalRowV2([cell])), "hex") };
    return field === definition.nocase ? sqliteNoCaseIndexCellV2(cell) : cell;
  });
  return encodeTypedIndexTupleV2(values);
}
export function inspectReadSetIndexDefinitionsV2(db) {
  const result = [];
  for (const def of READSET_INDEX_DEFINITIONS_V2) {
    if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(def.table)) continue;
    const columns = db.prepare(`PRAGMA main.table_xinfo("${def.table}")`).all(), positions = def.fields.map(name => columns.findIndex(column => column.name === name));
    // Old partial catalogues stay reconstructable, but an absent read-set
    // definition cannot authorize a query or be mistaken for proven absence.
    if (positions.some(position => position < 0)) continue;
    result.push({ ...def, columns, positions });
  }
  return result;
}
