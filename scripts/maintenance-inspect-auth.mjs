#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { maintenanceStatus } from "../server/maintenance.mjs";
import attributionMigration from "../server/migrations/0004-maintenance-attribution.mjs";
import scheduleMigration from "../server/migrations/0005-campaign-schedule-intents.mjs";
import scheduleOperationsMigration from "../server/migrations/0006-schedule-operation-reconciliation.mjs";
import reconciliationMigration from "../server/migrations/0007-queue-reconciliation.mjs";
import consentMigration from "../server/migrations/0008-consent-ledger.mjs";
import suppressionMigration from "../server/migrations/0009-suppression-lookup.mjs";
import consentGuardMigration from "../server/migrations/0010-consent-suppression-guard.mjs";
import { verifyManagedSpoolSchema } from "../server/intake/spool-schema.mjs";
import { readAppliedMigrations } from "../server/migrations/runner.mjs";

const PREFIX = "posta_maintenance_lease:";

// A connection with attached or temporary objects can shadow unqualified
// business tables. This checks the borrowed connection; it is not a sandbox
// against privileged code holding the raw handle or against host races.
function requirePrivateNamespace(db) {
  if (!db || db.isTransaction !== false) throw new Error("Conexão de inspeção indisponível.");
  const databases = db.prepare("PRAGMA database_list").all();
  if (databases.some((row) => row.name !== "main" && row.name !== "temp")) throw new Error("Namespace de inspeção indisponível.");
  if (db.prepare("SELECT 1 FROM temp.sqlite_schema LIMIT 1").get()) throw new Error("Namespace de inspeção indisponível.");
}

// Structural preflight for future token-index construction only. No mapping,
// token, recipient, or claim of a complete index is emitted or persisted.
function tokenCoverage(db, schemaVersion) {
  if (!["0008", "0009", "0010"].includes(schemaVersion)) return { available: false, reason: "consent_schema_unavailable", indexReady: false };
  const rows = db.prepare(`WITH ambiguous AS (
      SELECT tenant,email FROM main.contacts GROUP BY tenant,email COLLATE NOCASE HAVING COUNT(*)>1
    ) SELECT CASE
      WHEN typeof(j.token) <> 'text' OR length(CAST(j.token AS BLOB)) NOT BETWEEN 1 AND 1024 OR instr(CAST(j.token AS BLOB),x'00') > 0 THEN 'invalid_token'
      WHEN b.job IS NULL THEN 'unbound'
      WHEN b.tenant <> j.tenant OR b.contact <> j.contact OR e.epoch_id IS NULL OR e.current NOT IN (0,1) THEN 'invalid_binding'
      WHEN c.id IS NULL OR c.email <> j.email THEN 'identity_mismatch'
      WHEN a.tenant IS NOT NULL THEN 'ambiguous_owner'
      WHEN length(CAST(j.token AS BLOB))<>64 OR j.token GLOB '*[^0-9a-f]*' THEN 'unsupported_token'
      WHEN e.current=1 THEN 'bound_current'
      ELSE 'bound_historical' END AS category, COUNT(*) AS n
    FROM main.jobs j
    LEFT JOIN main.intake_job_consent b ON b.job=j.id
    LEFT JOIN main.intake_subscription_epochs e ON e.tenant=b.tenant AND e.contact=b.contact AND e.epoch_id=b.epoch_id AND e.purpose_id=b.purpose_id
    LEFT JOIN main.contacts c ON c.tenant=j.tenant AND c.id=j.contact
    LEFT JOIN ambiguous a ON a.tenant=c.tenant AND a.email=c.email COLLATE NOCASE
    WHERE j.mode IN ('ses','smtp','ses-test') GROUP BY category`).all();
  const counts = { invalid_token: 0, unbound: 0, invalid_binding: 0, identity_mismatch: 0, ambiguous_owner: 0, unsupported_token: 0, bound_current: 0, bound_historical: 0 };
  for (const row of rows) {
    if (!Object.hasOwn(counts, row.category) || !Number.isSafeInteger(row.n) || row.n < 1) throw new Error("Cobertura indisponível.");
    counts[row.category] = row.n;
  }
  return { available: true, counts, indexReady: false,
    limitations: "Classificação estrutural dos jobs locais; verifica formato e ambiguidade de endereço ASCII, sem validar histórico completo, tamanho da referência, integridade do ledger, receptor ou corte. Vínculos ausentes não são presumidos." };
}

// Inspection only: it provides no attestation or authority to clear a lease.
export function inspectMaintenance(db, token, owner, now = Date.now(), env = process.env) {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) ||
      typeof owner !== "string" || !owner.trim()) {
    throw new Error("Autenticação operacional indisponível.");
  }
  requirePrivateNamespace(db);
  // A read transaction keeps identity, status, generation and lease inventory
  // on one SQLite snapshot; this report never grants authority to reconcile.
  db.exec("BEGIN");
  try {
  const user = db.prepare(`SELECT users.id, users.email, users.tenant, tenants.demo
    FROM sessions JOIN users ON users.id=sessions.user
    JOIN tenants ON tenants.id=users.tenant
    WHERE sessions.token=? AND sessions.expires>?`).get(token, now);
  if (!user || user.demo || user.email.toLowerCase() !== owner.trim().toLowerCase()) {
    throw new Error("Autenticação operacional indisponível.");
  }
  const status = maintenanceStatus(db);
  const leaseRows = db.prepare("SELECT key,value FROM meta WHERE substr(key,1,?)=? ORDER BY key")
    .all(PREFIX.length, PREFIX);
  // Version 0004 is optional for old databases. A partial or altered catalog
  // must never be interpreted as an empty set of unresolved attempts.
  const tables = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name IN ('maintenance_operations','maintenance_send_attempts') ORDER BY name").all();
  let attribution = { available: false, reason: "schema_0004_unavailable", unresolved: null, attempts: [], inconsistencies: null };
  let v2Operations = [];
  if (tables.length === 2) {
    try {
      // Validate raw catalog bytes before legacy validators can see truncated
      // SQLite TEXT. An absent ledger is permitted for diagnostic fixtures;
      // this check alone does not establish migration history or authority.
      readAppliedMigrations(db);
      // Validators compare the entire catalogue, not only 0004 objects. A
      // later valid migration must be checked against its own exact schema.
      let schemaVersion = null;
      for (const migration of [consentGuardMigration, suppressionMigration, consentMigration, reconciliationMigration, scheduleOperationsMigration, scheduleMigration, attributionMigration]) {
        try { migration.validateSchema(db); schemaVersion = migration.id; break; } catch { /* Try the next known schema. */ }
      }
      if (!schemaVersion) throw new Error("Schema incompatível.");
      v2Operations = db.prepare("SELECT operation_id,lease_key,kind,state FROM main.maintenance_operations ORDER BY operation_id").all();
      const attempts = db.prepare("SELECT attempt_id,operation_id,tenant_id,channel,state FROM main.maintenance_send_attempts WHERE state IN ('prepared','uncertain') ORDER BY attempt_id").all();
      const leaseMap = new Map(leaseRows.map((row) => [row.key, row.value]));
      const issues = v2Operations.filter((row) => row.state === 'open' ? leaseMap.get(row.lease_key) !== row.kind : leaseMap.has(row.lease_key)).length;
      const visible = attempts.filter((row) => row.tenant_id === user.tenant).map((row) => ({
        id: row.attempt_id,
        operationId: row.operation_id,
        channel: row.channel,
        state: row.state,
      }));
      attribution = { available: true, reason: null, schemaVersion,
        unresolved: { prepared: attempts.filter((row) => row.state === 'prepared').length, uncertain: attempts.filter((row) => row.state === 'uncertain').length },
        attempts: visible, inconsistencies: issues };
    } catch {
      attribution = { available: false, reason: "schema_0004_invalid", unresolved: null, attempts: [], inconsistencies: null };
    }
  } else if (tables.length !== 0) {
    attribution = { ...attribution, reason: "schema_0004_incomplete" };
  }
  const operations = leaseRows.map((row) => {
      const id = row.key.slice(PREFIX.length);
      return {
        id: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : "invalid",
        kind: ["startup", "http", "worker"].includes(row.value) ? row.value : "unknown",
        attribution: "unverified",
      };
    });
  const generation = db.prepare("SELECT value FROM meta WHERE key='posta_maintenance_generation'").get()?.value ?? null;
  const gates = Object.fromEntries(["SEND_ENABLED", "TEST_SEND_ENABLED"].map((key) => [
    key, env[key] === "false" ? "disabled" : env[key] === "true" ? "enabled" : "unknown",
  ]));
  const coverage = tokenCoverage(db, attribution.schemaVersion);
  const digest = createHash("sha256").update(JSON.stringify({ status, generation, leases: leaseRows, gates, attribution, v2Operations, coverage })).digest("hex");
  const blockers = [];
  if (!status.active) blockers.push("maintenance_inactive");
  if (!generation) blockers.push("missing_generation");
  if (status.leases) blockers.push("unreconciled_leases");
  if (status.processing) blockers.push("processing_jobs");
  if (!attribution.available) blockers.push("attempt_attribution_unavailable");
  if (attribution.unresolved?.prepared) blockers.push("prepared_attempts");
  if (attribution.unresolved?.uncertain) blockers.push("uncertain_attempts");
  if (attribution.inconsistencies) blockers.push("operation_lease_inconsistency");
  if (Object.values(gates).some((gate) => gate !== "disabled")) blockers.push("send_gates_not_verified_disabled");
  blockers.push("external_fencing_not_attested", "recovery_and_ingress_reconciliation_not_attested");
  db.exec("COMMIT");
  return { ...status, generation, operations, gates, gatesSource: "inspection_process_environment_only", storageEffects: "sqlite_readonly_may_create_wal_shm_and_locks", attribution, tokenCoverage: coverage, snapshotSha256: digest,
    readyToResume: false, blockers,
    limitations: "Leases legados não identificam processo ou efeito externo; nenhum lease foi removido. SQLite readOnly não grava tabelas, mas pode criar ou alterar arquivos WAL/SHM e adquirir locks no filesystem. O esquema é verificado estruturalmente, sem atestar ledger, checksum ou identidade física. Gates refletem apenas o ambiente desta CLI, não os processos em execução. O snapshot não atesta fencing nem autoriza retomada." };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

// Read-only, unauthenticated metadata from a separately selected spool. It is
// not a checkpoint, authenticated ledger, proof of completeness, or fence.
export function inspectSpoolMetadata(db) {
  requirePrivateNamespace(db);
  db.exec("BEGIN");
  try {
    verifyManagedSpoolSchema(db);
    const rows = db.prepare("SELECT kind,state,COUNT(*) n FROM main.intake_spool_intents GROUP BY kind,state").all();
    const counts = { pending: 0, applied: 0, quarantine: 0 };
    const kinds = { unsubscribe: 0, sns: 0 };
    for (const row of rows) {
      if (!Object.hasOwn(counts, row.state) || !Object.hasOwn(kinds, row.kind) || !Number.isSafeInteger(row.n) || row.n < 1) throw new Error("Spool inválido.");
      counts[row.state] += row.n;
      kinds[row.kind] += row.n;
      if (!Number.isSafeInteger(counts[row.state]) || !Number.isSafeInteger(kinds[row.kind])) throw new Error("Spool inválido.");
    }
    const conflicts = db.prepare("SELECT COUNT(*) n FROM main.intake_spool_conflicts").get().n;
    if (!Number.isSafeInteger(conflicts) || conflicts < 0) throw new Error("Spool inválido.");
    db.exec("COMMIT");
    return { counts, kinds, conflicts, authenticated: false, complete: false, readyToResume: false,
      limitations: "Contagens locais não autenticam envelopes ou journal, nem comprovam frescor, completude, contenção ou reconciliação." };
  } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
}

export function run(args, input, env = process.env) {
  if (![2, 4].includes(args.length) || args[0] !== "--db" || !args[1] || (args.length === 4 && (args[2] !== "--spool" || !args[3]))) {
    throw new Error("Banco explícito obrigatório.");
  }
  const payload = JSON.parse(input);
  if (!payload || Object.keys(payload).length !== 1 || typeof payload.session !== "string") {
    throw new Error("Sessão obrigatória na entrada padrão.");
  }
  const db = new DatabaseSync(resolve(args[1]), { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=10000;");
    const result = inspectMaintenance(db, payload.session, env.SES_OWNER_EMAIL, Date.now(), env);
    if (args.length === 2) return result;
    const principal = statSync(resolve(args[1])), spool = statSync(resolve(args[3]));
    if (!principal.isFile() || !spool.isFile() || (principal.dev === spool.dev && principal.ino === spool.ino)) throw new Error("Spool indisponível.");
    const spoolDb = new DatabaseSync(resolve(args[3]), { readOnly: true });
    try {
      spoolDb.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=10000;");
      return { ...result, spool: inspectSpoolMetadata(spoolDb) };
    } finally { spoolDb.close(); }
  } finally { db.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(run(process.argv.slice(2), readFileSync(0, "utf8")))); }
  catch { console.error(JSON.stringify({ error: "Não foi possível inspecionar a manutenção." })); process.exitCode = 1; }
}
