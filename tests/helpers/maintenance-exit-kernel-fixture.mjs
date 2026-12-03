// TEST-ONLY transaction model. This intentionally retains the callback-based
// protocol that can commit before discovering an asynchronous wrapper. It must
// never be used by the application or treated as an operational authority.
// Internal transaction kernel only. No production authority or entrypoint is
// provided. The caller must be a trusted composition which retains an
// irrevocable host-wide fence and independently verifies ingress coverage,
// checkpoint, effective send gates and physical database identity. Injected
// callbacks, this module and its tests are NOT evidence of those properties.
import { randomUUID } from "node:crypto";
import { types } from "node:util";
import { capturePlainData } from "../../server/plain-data.mjs";
import { inspectDatabase, loadMigrations } from "../../server/migrations/runner.mjs";
import { maintenanceStatus } from "../../server/maintenance.mjs";

const SHA256 = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9._-]{1,128}$/;
// Deliberately pinned test catalogue; keep construction and resume in sync.
const FIXTURE_SCHEMA_VERSION = "0018";
const CHECKS = ["hostFenced", "databaseStable", "sendGatesDisabled", "ingressCovered", "spoolDrained", "checkpointVerified"];

function sync(value) {
  if (value && typeof value.then === "function") throw new Error("Autoridade assíncrona indisponível.");
  return value;
}

function namespace(db) {
  if (!db || db.isTransaction !== false) throw new Error("Conexão indisponível.");
  if (db.prepare("PRAGMA database_list").all().some((row) => !["main", "temp"].includes(row.name)) ||
      db.prepare("SELECT 1 FROM temp.sqlite_schema LIMIT 1").get()) throw new Error("Namespace indisponível.");
}

/**
 * No caller-provided boolean, clock, token, digest or attestation is itself
 * proof of authority. Only trusted internal composition may call this API.
 * Until a real issuer/fence exists, do not connect this to a CLI, HTTP route,
 * worker, public bootstrap or operational database.
 */
export async function createMaintenanceExitCore(config) {
  // There is no production issuer of the required authority today. Test or
  // internal-development callbacks must not become a production bypass.
  if (process.env.NODE_ENV === "production") throw new Error("Autoridade operacional indisponível.");
  const input = capturePlainData(config, ["db", "installationId", "storeId", "ownerUserId", "tenantId", "clock", "withFence", "verifyEvidence"]);
  const { db, installationId, storeId, ownerUserId, tenantId, clock, withFence, verifyEvidence } = input;
  if (![installationId, storeId, ownerUserId, tenantId].every((v) => typeof v === "string" && ID.test(v)) ||
      [clock, withFence, verifyEvidence].some((v) => typeof v !== "function" || types.isAsyncFunction(v) || types.isProxy(v))) throw new Error("Composição indisponível.");
  namespace(db);
  const migrations = await loadMigrations();
  namespace(db);
  if (migrations.at(-1)?.id !== FIXTURE_SCHEMA_VERSION) throw new Error("Catálogo indisponível.");
  let busy = false;

  function resume(request) {
    if (process.env.NODE_ENV === "production") throw new Error("Autoridade operacional indisponível.");
    const args = capturePlainData(request, ["session", "generation", "evidenceDigest", "checkpointDigest"]);
    if (typeof args.session !== "string" || !SHA256.test(args.session) || typeof args.generation !== "string" || !ID.test(args.generation) ||
        typeof args.evidenceDigest !== "string" || !SHA256.test(args.evidenceDigest) || typeof args.checkpointDigest !== "string" || !SHA256.test(args.checkpointDigest) || busy) throw new Error("Solicitação indisponível.");
    namespace(db);
    busy = true;
    let open = true;
    let calls = 0;
    try {
      const result = sync(withFence((capability) => {
        if (!open || ++calls !== 1 || !capability || typeof capability !== "object") throw new Error("Fence indisponível.");
        const context = Object.freeze({ capability, installationId, storeId, generation: args.generation, evidenceDigest: args.evidenceDigest, checkpointDigest: args.checkpointDigest, ownerUserId, tenantId });
        let expectedFence;
        const verify = () => {
          const proof = sync(verifyEvidence(context));
          if (!proof || typeof proof !== "object" || proof.valid !== true || proof.held !== true ||
              proof.installationId !== installationId || proof.storeId !== storeId || proof.ownerUserId !== ownerUserId || proof.tenantId !== tenantId || proof.generation !== args.generation ||
              proof.evidenceDigest !== args.evidenceDigest || proof.checkpointDigest !== args.checkpointDigest ||
              typeof proof.fenceGeneration !== "string" || !ID.test(proof.fenceGeneration) ||
              CHECKS.some((key) => proof[key] !== true) || (expectedFence && proof.fenceGeneration !== expectedFence)) throw new Error("Evidência indisponível.");
          expectedFence = proof.fenceGeneration;
        };
        let started = false;
        try {
          verify();
          namespace(db);
          db.exec("BEGIN IMMEDIATE");
          started = true;
          const now = sync(clock());
          if (!Number.isSafeInteger(now) || now < 0 || now > 8640000000000000) throw new Error("Relógio indisponível.");
          const user = db.prepare(`SELECT users.id,users.tenant,tenants.demo FROM sessions
            JOIN users ON users.id=sessions.user JOIN tenants ON tenants.id=users.tenant
            WHERE sessions.token=? AND sessions.expires>?`).get(args.session, now);
          if (!user || user.demo || user.id !== ownerUserId || user.tenant !== tenantId) throw new Error("Autorização indisponível.");
          const status = inspectDatabase(db, migrations, {});
          if (!status.databaseValid || status.schemaVersion !== FIXTURE_SCHEMA_VERSION || status.migrations.pending.length || status.ledgerCompatibility !== "ok") throw new Error("Schema indisponível.");
          const current = db.prepare("SELECT value FROM meta WHERE key='posta_maintenance_generation'").get()?.value;
          const state = maintenanceStatus(db);
          if (current !== args.generation || !state.active || !state.drained ||
              db.prepare("SELECT 1 FROM maintenance_send_attempts WHERE state IN ('prepared','uncertain') LIMIT 1").get() ||
              db.prepare("SELECT 1 FROM maintenance_operations WHERE state='open' LIMIT 1").get()) throw new Error("Manutenção não pode ser encerrada.");
          verify();
          const auditKey = `posta_maintenance_audit:${randomUUID()}`;
          const audit = { action: "resume", userId: user.id, tenantId, installationId, storeId, generation: args.generation, fenceGeneration: expectedFence, evidenceDigest: args.evidenceDigest, checkpointDigest: args.checkpointDigest, at: new Date(now).toISOString() };
          db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(auditKey, JSON.stringify(audit));
          const changed = db.prepare("UPDATE meta SET value='inactive' WHERE key='posta_maintenance_state' AND value='active' AND EXISTS (SELECT 1 FROM meta WHERE key='posta_maintenance_generation' AND value=?)").run(args.generation);
          if (changed.changes !== 1) throw new Error("Manutenção divergente.");
          verify();
          db.exec("COMMIT");
          started = false;
          // An error after COMMIT is uncertain; it cannot undo that commit.
          verify();
          return Object.freeze({ status: "resumed", auditId: auditKey });
        } catch (error) {
          if (started) { try { db.exec("ROLLBACK"); } catch {} }
          throw error;
        }
      }));
      if (calls !== 1) throw new Error("Fence indisponível.");
      return result;
    } finally { open = false; busy = false; }
  }
  return Object.freeze({ resume });
}
