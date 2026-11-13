// The production authority and a non-revocable host fence do not yet exist.
// Therefore this module exposes no path that can change maintenance state.
// In particular no caller-supplied callback, Promise or Boolean can unlock it.
import { capturePlainData } from "./plain-data.mjs";
import { parseStrictJson } from "./intake/strict-json.mjs";

const SHA256 = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9._-]{1,128}$/;
const AUDIT = /^posta_maintenance_audit:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function namespace(db) {
  if (!db || db.isTransaction !== false) throw new Error("Conexão indisponível.");
  if (db.prepare("PRAGMA database_list").all().some((row) => !["main", "temp"].includes(row.name)) ||
      db.prepare("SELECT 1 FROM temp.sqlite_schema LIMIT 1").get()) throw new Error("Namespace indisponível.");
}

/**
 * This is an internal, non-authorizing diagnostic. It does not create a fence,
 * select a store, prove the origin of a record, or verify the physical host.
 * Its caller must already own a trusted read-only connection and identity.
 * The result cannot be used as an exit capability or evidence of coverage.
 */
export function createMaintenanceExitCore(config) {
  const input = capturePlainData(config, ["db", "ownerUserId", "tenantId", "clock"]);
  const { db, ownerUserId, tenantId, clock } = input;
  if (typeof ownerUserId !== "string" || !ID.test(ownerUserId) || typeof tenantId !== "string" || !ID.test(tenantId) || typeof clock !== "function") throw new Error("Composição indisponível.");
  namespace(db);

  function resume() {
    // Do not invoke any untrusted guard/callback, start a transaction, or
    // claim rollback. No authority-backed operational transition exists yet.
    throw new Error("Saída de manutenção indisponível: autoridade não implementada.");
  }

  function inspectOutcome(request) {
    const args = capturePlainData(request, ["session", "auditId", "generation", "evidenceDigest", "checkpointDigest"]);
    if (typeof args.session !== "string" || !SHA256.test(args.session) || typeof args.auditId !== "string" || !AUDIT.test(args.auditId) ||
        typeof args.generation !== "string" || !ID.test(args.generation) || typeof args.evidenceDigest !== "string" || !SHA256.test(args.evidenceDigest) ||
        typeof args.checkpointDigest !== "string" || !SHA256.test(args.checkpointDigest)) throw new Error("Solicitação indisponível.");
    namespace(db);
    let started = false;
    try {
      db.exec("BEGIN");
      started = true;
      const now = clock();
      if (!Number.isSafeInteger(now) || now < 0 || now > 8640000000000000) throw new Error("Relógio indisponível.");
      const user = db.prepare(`SELECT users.id,users.tenant,tenants.demo FROM main.sessions
        JOIN main.users ON users.id=sessions.user JOIN main.tenants ON tenants.id=users.tenant
        WHERE sessions.token=? AND sessions.expires>?`).get(args.session, now);
      if (!user || user.demo || user.id !== ownerUserId || user.tenant !== tenantId) throw new Error("Autorização indisponível.");
      const row = db.prepare("SELECT typeof(value) AS value_type, CAST(value AS BLOB) AS bytes FROM main.meta WHERE key=?").get(args.auditId);
      let audit;
      // An ambiguous or oversized record cannot establish an observed commit.
      // In particular JSON.parse would silently accept duplicate audit fields.
      try { audit = row?.value_type === "text" && row.bytes instanceof Uint8Array && row.bytes.byteLength <= 16384 ? parseStrictJson(Buffer.from(row.bytes), { maxBytes: 16384 }) : null; } catch { audit = null; }
      const observed = audit && typeof audit === "object" && !Array.isArray(audit) && audit.action === "resume" &&
        audit.userId === ownerUserId && audit.tenantId === tenantId && audit.generation === args.generation &&
        audit.evidenceDigest === args.evidenceDigest && audit.checkpointDigest === args.checkpointDigest;
      db.exec("COMMIT");
      started = false;
      // Absence or mismatch does not prove rollback: a delayed writer may
      // still commit. Even a matching row is just an observation of this DB.
      return Object.freeze({ status: observed ? "audit_observed" : "outcome_unknown", readyToResume: false });
    } catch (error) {
      if (started) { try { db.exec("ROLLBACK"); } catch {} }
      throw error;
    }
  }
  return Object.freeze({ resume, inspectOutcome });
}
