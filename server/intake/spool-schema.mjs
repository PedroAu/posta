// Versioned schema for the private managed composition only. Existing
// unversioned spools are deliberately not adopted or modified automatically.
import { createHash } from "node:crypto";

const statements = Object.freeze({
  intake_spool_intents: "CREATE TABLE intake_spool_intents (id TEXT PRIMARY KEY, installation TEXT NOT NULL, tenant TEXT NOT NULL, generation TEXT NOT NULL, kind TEXT NOT NULL, policy TEXT NOT NULL, delivery BLOB NOT NULL UNIQUE, digest BLOB NOT NULL, key_id TEXT NOT NULL, epoch_id TEXT NOT NULL, nonce BLOB NOT NULL, ciphertext BLOB NOT NULL, tag BLOB NOT NULL, created_at TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','applied','quarantine')))",
  intake_spool_conflicts: "CREATE TABLE intake_spool_conflicts (delivery BLOB PRIMARY KEY, detected_at TEXT NOT NULL)",
  intake_dedup_key_guards: "CREATE TABLE intake_dedup_key_guards (installation TEXT PRIMARY KEY, key_id TEXT NOT NULL, epoch_id TEXT NOT NULL, verifier BLOB NOT NULL CHECK(length(verifier)=32), identity_version INTEGER NOT NULL CHECK(identity_version=2))",
  intake_material_guards: "CREATE TABLE intake_material_guards (installation TEXT NOT NULL, purpose TEXT NOT NULL, key_id TEXT NOT NULL, epoch_id TEXT NOT NULL, verifier BLOB NOT NULL CHECK(length(verifier)=32), PRIMARY KEY(installation,purpose,key_id,epoch_id), UNIQUE(installation,verifier))",
  intake_nonce_epochs: "CREATE TABLE intake_nonce_epochs (installation TEXT NOT NULL, purpose TEXT NOT NULL, epoch TEXT NOT NULL, prefix BLOB NOT NULL CHECK(length(prefix)=4), counter BLOB NOT NULL CHECK(length(counter)=8), exhausted INTEGER NOT NULL CHECK(exhausted IN (0,1)), PRIMARY KEY(installation,purpose,epoch))",
  intake_intents_key_history_idx: "CREATE INDEX intake_intents_key_history_idx ON intake_spool_intents(installation,key_id,epoch_id)",
  intake_material_guard_key_id_uniq: "CREATE UNIQUE INDEX intake_material_guard_key_id_uniq ON intake_material_guards(installation,purpose,key_id)",
  intake_managed_schema: "CREATE TABLE intake_managed_schema (singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL CHECK(version=1), checksum TEXT NOT NULL)",
});
const normalize = (sql) => sql.replace(/\s+/g, " ").trim();
const checksum = createHash("sha256").update(Object.values(statements).join("\n")).digest("hex");
// This separately managed barrier may already exist before spool provisioning.
// Its DDL and opening protocol are not protected by this schema's ledger.
const barrierSql = "CREATE TABLE intake_recovery_barrier (installation TEXT PRIMARY KEY, store_id TEXT NOT NULL, store_generation TEXT NOT NULL, policy TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('UNCERTAIN','RECONCILING','CHECKPOINTED')), fence_generation TEXT NOT NULL, last_attempt TEXT NOT NULL, updated_at TEXT NOT NULL)";

// A malformed catalog must not be normalized through node:sqlite's TEXT
// decoding, which can truncate at NUL or replace invalid UTF-8. SQLite's
// internal autoindexes have NULL sql; list the expected ones explicitly.
const autoindexes = Object.freeze({
  sqlite_autoindex_intake_spool_intents_1: "intake_spool_intents",
  sqlite_autoindex_intake_spool_intents_2: "intake_spool_intents",
  sqlite_autoindex_intake_spool_conflicts_1: "intake_spool_conflicts",
  sqlite_autoindex_intake_dedup_key_guards_1: "intake_dedup_key_guards",
  sqlite_autoindex_intake_material_guards_1: "intake_material_guards",
  sqlite_autoindex_intake_material_guards_2: "intake_material_guards",
  sqlite_autoindex_intake_nonce_epochs_1: "intake_nonce_epochs",
  sqlite_autoindex_intake_recovery_barrier_1: "intake_recovery_barrier",
});

function strictText(type, bytes) {
  if (type !== "text" || !(bytes instanceof Uint8Array)) throw new Error("managed schema catalog invalid");
  const raw = Buffer.from(bytes);
  if (raw.includes(0)) throw new Error("managed schema catalog invalid");
  let value;
  try { value = new TextDecoder("utf-8", { fatal: true }).decode(raw); }
  catch { throw new Error("managed schema catalog invalid"); }
  // Also rejects a leading BOM stripped by TextDecoder; the contract uses
  // exact UTF-8 bytes, with no hidden normalization before comparison.
  if (!Buffer.from(value, "utf8").equals(raw)) throw new Error("managed schema catalog invalid");
  return value;
}

function readCatalog(db) {
  const rows = db.prepare("SELECT typeof(name) AS name_type,CAST(name AS BLOB) AS name_bytes,typeof(type) AS type_type,CAST(type AS BLOB) AS type_bytes,typeof(tbl_name) AS table_type,CAST(tbl_name AS BLOB) AS table_bytes,typeof(sql) AS sql_type,CAST(sql AS BLOB) AS sql_bytes FROM main.sqlite_schema").all();
  return rows.map((row) => ({
    name: strictText(row.name_type, row.name_bytes),
    type: strictText(row.type_type, row.type_bytes),
    tbl_name: strictText(row.table_type, row.table_bytes),
    sql: row.sql_type === "null" && row.sql_bytes === null ? null : strictText(row.sql_type, row.sql_bytes),
  }));
}

function catalogForManagedSpool(db) {
  if (!db || db.isTransaction !== true) throw new Error("managed schema transaction required");
  if (db.prepare("PRAGMA database_list").all().some((row) => !["main", "temp"].includes(row.name)) || db.prepare("SELECT 1 FROM temp.sqlite_schema LIMIT 1").get()) throw new Error("managed schema namespace unavailable");
  const existing = readCatalog(db);
  const allowed = new Set([...Object.keys(statements), "intake_recovery_barrier"]);
  const protectedTables = new Set([...Object.keys(statements).filter((name) => !name.endsWith("_idx") && !name.endsWith("_uniq")), "intake_recovery_barrier"]);
  if (existing.some((row) => {
    if (Object.hasOwn(autoindexes, row.name)) return row.type !== "index" || row.tbl_name !== autoindexes[row.name] || row.sql !== null;
    return (/^intake_/i.test(row.name) && !allowed.has(row.name)) || (protectedTables.has(row.tbl_name) && ["trigger", "index"].includes(row.type) && !allowed.has(row.name));
  })) throw new Error("managed schema unexpected object");
  const catalog = new Map(existing.map((row) => [row.name, row]));
  if (catalog.size !== existing.length) throw new Error("managed schema duplicate object");
  const barrier = catalog.get("intake_recovery_barrier");
  if (barrier && (barrier.type !== "table" || normalize(barrier.sql) !== normalize(barrierSql))) throw new Error("managed barrier schema mismatch");
  return catalog;
}

/** Validate the existing ledger and schema without creating or repairing any
 * object. Must be called inside the caller's existing SQLite transaction. */
export function verifyManagedSpoolSchema(db) {
  const catalog = catalogForManagedSpool(db);
  if (!catalog.has("intake_managed_schema")) throw new Error("managed schema unavailable");
  for (const [name, table] of Object.entries(autoindexes)) {
    if (catalog.has(table) && !catalog.has(name)) throw new Error("managed schema autoindex missing");
  }
  for (const [name, expected] of Object.entries(statements)) {
    const row = catalog.get(name);
    const type = name.endsWith("_idx") || name.endsWith("_uniq") ? "index" : "table";
    if (!row || row.type !== type || typeof row.sql !== "string" || normalize(row.sql) !== normalize(expected)) throw new Error("managed schema mismatch");
  }
  // node:sqlite decodes TEXT through JavaScript; embedded NUL or malformed
  // UTF-8 can be truncated or replaced. Validate both SQLite storage classes
  // and the exact ASCII bytes, never a decoded checksum string.
  const versions = db.prepare("SELECT typeof(singleton) AS singleton_type,singleton,typeof(version) AS version_type,version,typeof(checksum) AS checksum_type,CAST(checksum AS BLOB) AS checksum_bytes FROM main.intake_managed_schema").all();
  const row = versions[0];
  const expected = Buffer.from(checksum, "ascii");
  if (versions.length !== 1 || row.singleton_type !== "integer" || row.singleton !== 1 || row.version_type !== "integer" || row.version !== 1 || row.checksum_type !== "text" || !(row.checksum_bytes instanceof Uint8Array) || row.checksum_bytes.byteLength !== expected.byteLength || !Buffer.from(row.checksum_bytes).equals(expected)) throw new Error("managed schema version mismatch");
}

/** Must run inside the coordinator's guarded transaction. */
export function initializeManagedSpoolSchema(db) {
  const catalog = catalogForManagedSpool(db);
  if (!catalog.has("intake_managed_schema")) {
    // Recovery barrier has its own independent ledger. Any preexisting spool
    // object requires explicit migration; never mark it as a fresh database.
    if (Object.keys(statements).some((name) => catalog.has(name))) throw new Error("unversioned spool requires migration");
    for (const sql of Object.values(statements)) db.exec(sql);
    db.prepare("INSERT INTO intake_managed_schema VALUES(1,1,?)").run(checksum);
  }
  verifyManagedSpoolSchema(db);
}
