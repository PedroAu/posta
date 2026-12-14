// Read-only full reconstruction used to qualify V1 -> V2 migration material.
// This is not an operational selector, write gateway, or business range index.
import { computeMainCommitment } from "./main-checkpoint.mjs";
import { hkdfSync } from "node:crypto";
import { requireSynchronousGuard } from "./guard-result.mjs";
import { canonicalRowV2, closeRowMultisetV2, createRowMultisetV2, frameV2, macV2,
  proveRowMultisetV2, summarizeRowMultisetV2, verifyRowMultisetV2 } from "./authenticated-row-multiset-v2.mjs";
import { ROW_MULTISET_V2_SQL, assertPersistentRowMultisetSchemaV2 } from "./persistent-row-multiset-v2.mjs";
import { MAIN_CAPTURE_TABLES_V2, assertMainCaptureSchemaV2 } from "./main-checkpoint-v2-change-capture.mjs";
import { ORDERED_INDEX_V2_SQL, assertOrderedIndexSchemaV2 } from "./ordered-index-v2.mjs";
import { auditInstalledScheduleIndexesV2, inspectScheduleIndexDefinitionsV2, rebuildScheduleIndexesV2 } from "./schedule-index-catalogue-v2.mjs";
import { auditCampaignQueueCounters } from "../campaign-queue-counters.mjs";
import { auditCampaignRevisionIdentities } from "../campaign-revision-identity-audit.mjs";

const states = new WeakMap();
const journals = new Set(["posta_freshness_head", "posta_freshness_log"]);
const namePattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const identityPattern = /^[A-Za-z0-9._-]{1,128}$/;
const fail = () => { throw new Error("Reconstrução do checkpoint V2 indisponível."); };
const quote = value => { if (!namePattern.test(value)) fail(); return `"${value}"`; };
export function mainCheckpointV2Identity(options) {
  const values = [options.installationId, options.storeId, options.generationId, options.epochId, options.policyVersion];
  if (!values.every(value => typeof value === "string" && identityPattern.test(value))) fail();
  return frameV2(values);
}
export function deriveMainCheckpointV2Key(integrityKey, options, purpose = "root") {
  if (!(integrityKey instanceof Uint8Array) || integrityKey.byteLength !== 32 || !["root", "migration"].includes(purpose)) fail();
  return Buffer.from(hkdfSync("sha256", integrityKey, Buffer.alloc(0), frameV2(["posta/main-checkpoint/v2/derive", purpose, mainCheckpointV2Identity(options)]), 32));
}
export function mainCheckpointV2RootHash(key, scope, schema, tables, indexState) {
  return macV2(key, "posta/main-checkpoint/v2/root", scope, schema,
    ...tables.map(table => frameV2([table.name, table.root, String(table.count), String(table.distinct)])),
    ...(indexState ? ["ordered-index-catalog/v1", indexState.catalogHash, ...indexState.indexes.map(index => frameV2([index.id, index.root, String(index.count)]))] : []));
}
function projected(row, length) {
  return canonicalRowV2(Array.from({ length }, (_, i) => ({ type: row[`t${i}`], value: row[`v${i}`] })));
}
export function inspectMainCheckpointV2Catalogue(options, installed = true) {
  const { db, integrityKey, assertFence } = options;
  requireSynchronousGuard(assertFence(), "Reconstrução do checkpoint V2 indisponível.");
  if (db.isTransaction !== true || !(integrityKey instanceof Uint8Array) || integrityKey.byteLength !== 32) fail();
  if (db.prepare("PRAGMA database_list").all().some(row => !["main", "temp"].includes(row.name)) || db.prepare("SELECT 1 FROM temp.sqlite_schema LIMIT 1").get()) fail();
  if (installed) {
    assertPersistentRowMultisetSchemaV2(db);
    assertOrderedIndexSchemaV2(db);
    assertMainCaptureSchemaV2(db);
  }
  const schemaRows = db.prepare("SELECT typeof(type) t0,CAST(type AS BLOB) v0,typeof(name) t1,CAST(name AS BLOB) v1,typeof(tbl_name) t2,CAST(tbl_name AS BLOB) v2,typeof(sql) t3,CAST(sql AS BLOB) v3 FROM main.sqlite_schema ORDER BY CAST(type AS BLOB),CAST(name AS BLOB),CAST(tbl_name AS BLOB),CAST(sql AS BLOB)").all();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const row of schemaRows) {
    for (let i = 0; i < 4; i++) {
      if (i === 3 && row.t3 === "null" && row.v3 === null) continue;
      if (row[`t${i}`] !== "text" || !(row[`v${i}`] instanceof Uint8Array)) fail();
      const bytes = Buffer.from(row[`v${i}`]), value = decoder.decode(bytes);
      if (value.includes("\0") || !Buffer.from(value).equals(bytes) || (i === 0 && !["table", "index", "trigger", "view"].includes(value)) || ([1, 2].includes(i) && !namePattern.test(value))) fail();
    }
  }
  const schemaFrames = schemaRows.map(row => projected(row, 4));
  const ownTables = new Set(installed ? [...Object.keys(ROW_MULTISET_V2_SQL), ...Object.keys(ORDERED_INDEX_V2_SQL), ...Object.keys(MAIN_CAPTURE_TABLES_V2)] : []);
  const names = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' ORDER BY CAST(name AS BLOB)").all().map(row => row.name).filter(name => !journals.has(name) && !ownTables.has(name));
  if (["contacts", "jobs", "suppressions", "intake_replay_applied"].some(name => !names.includes(name))) fail();
  const tables = names.map(name => {
    quote(name); const columns = db.prepare(`PRAGMA main.table_xinfo(${quote(name)})`).all();
    if (!columns.length || columns.some(column => !namePattern.test(column.name) || ![0, 2, 3].includes(column.hidden))) fail();
    schemaFrames.push(frameV2([name, ...columns.map(column => frameV2([String(column.cid), column.name, column.type, String(column.notnull),
      column.dflt_value === null ? "null" : `text:${column.dflt_value}`, String(column.pk), String(column.hidden)]))]));
    return { name, columns };
  });
  requireSynchronousGuard(assertFence(), "Reconstrução do checkpoint V2 indisponível.");
  const key = deriveMainCheckpointV2Key(integrityKey, options);
  try { return { tables, schema: macV2(key, "posta/main-v2/schema", mainCheckpointV2Identity(options), ...schemaFrames) }; }
  finally { key.fill(0); }
}
export function* scanMainCheckpointV2Table(db, table) {
  const projection = table.columns.flatMap((column, i) => [`typeof(${quote(column.name)}) t${i}`, `CAST(${quote(column.name)} AS BLOB) v${i}`]).join(",");
  for (const row of db.prepare(`SELECT ${projection} FROM main.${quote(table.name)} NOT INDEXED`).iterate()) yield projected(row, table.columns.length);
}
export function rebuildMainCheckpointV2(options) { return rebuild(options, false); }
export function rebuildInstalledMainCheckpointV2(options) { return rebuild(options, true); }
export function auditInstalledMainCheckpointV2(options) { return rebuild(options, true, false); }
function rebuild(options, installed, proofs = true) {
  const { db, integrityKey, assertFence, maxRows, maxBytes, maxNodes = 1000000 } = options;
  let key;
  const trees = new Map();
  try {
    if (!(integrityKey instanceof Uint8Array) || integrityKey.byteLength !== 32 || typeof assertFence !== "function" ||
      !Number.isSafeInteger(maxRows) || maxRows < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) fail();
    key = deriveMainCheckpointV2Key(integrityKey, options);
    const scope = mainCheckpointV2Identity(options);
    const fence = () => { requireSynchronousGuard(assertFence(), "Reconstrução do checkpoint V2 indisponível."); if (db.isTransaction !== true) fail(); };
    fence();
    // The existing algorithm remains the compatibility oracle, including its
    // accepted types, schema, generated columns, namespaces and capacity rules.
    const v1 = installed ? null : computeMainCommitment(options);
    if (installed) {
      const integrity = db.prepare("PRAGMA main.integrity_check(1)").all();
      if (integrity.length !== 1 || Object.values(integrity[0])[0] !== "ok") fail();
    }
    fence();
    const catalogue = inspectMainCheckpointV2Catalogue(options, installed);
    if (db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='campaign_revision_identity'").get()) auditCampaignRevisionIdentities(db);
    if (installed && db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='campaign_queue_quota'").get()) auditCampaignQueueCounters(db);
    if (installed && db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='campaign_schedule_publish_scope'").get() && db.prepare("SELECT 1 FROM main.campaign_schedule_publish_scope LIMIT 1").get()) fail();
    if (installed && db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='campaign_schedule_stage_scope'").get() && db.prepare("SELECT 1 FROM main.campaign_schedule_stage_scope LIMIT 1").get()) fail();
    if (installed) {
      // Per-tree path audits cannot see rows assigned to a tree that is not in
      // the physical catalogue. Cover the entire internal namespace as well.
      const declared = new Set(catalogue.tables.map(table => table.name));
      for (const table of Object.keys(ROW_MULTISET_V2_SQL)) {
        for (const row of db.prepare(`SELECT DISTINCT tree FROM main.${quote(table)} NOT INDEXED`).iterate()) {
          fence(); if (typeof row.tree !== "string" || !declared.has(row.tree)) fail();
        }
      }
      const indexes = new Set(inspectScheduleIndexDefinitionsV2(db).map(def => def.id));
      for (const table of Object.keys(ORDERED_INDEX_V2_SQL)) {
        for (const row of db.prepare(`SELECT DISTINCT index_id FROM main.${quote(table)} NOT INDEXED`).iterate()) {
          fence(); if (typeof row.index_id !== "string" || !indexes.has(row.index_id)) fail();
        }
      }
    }
    let rowCount = 0, byteCount = 0;
    const tables = [];
    for (const table of catalogue.tables) {
      const { name, columns } = table;
      fence();
      function* rows() {
        for (const value of scanMainCheckpointV2Table(db, table)) {
          fence();
          if (++rowCount > maxRows || (byteCount += value.length) > maxBytes) fail();
          yield value;
        }
      }
      const namespace = macV2(key, "posta/main-v2/table-context", scope, name);
      const build = proofs ? createRowMultisetV2 : summarizeRowMultisetV2;
      const tree = build({ integrityKey: key, namespace, rows: rows(), assertFence: fence, maxRows, maxBytes, maxNodes });
      if (proofs) trees.set(name, { tree, namespace, columns: columns.length });
      tables.push(Object.freeze({ name, root: tree.root, count: tree.count, distinct: tree.distinct }));
    }
    fence();
    const schema = catalogue.schema;
    const buildIndexes = proofs ? rebuildScheduleIndexesV2 : auditInstalledScheduleIndexesV2;
    const indexState = installed ? buildIndexes({ sourceDb: db, key, scope, assertFence: fence, maxRows, maxBytes }) : undefined;
    const root = mainCheckpointV2RootHash(key, scope, schema, tables, indexState);
    const result = Object.freeze({ version: 2, format: "posta-main-row-multiset-sparse-v2", root, schema,
      ...(v1 ? { v1Commitment: v1.commitment } : {}), ...(indexState ? { indexState } : {}), rowCount, tableCount: tables.length, tables: Object.freeze(tables), clean: false });
    if (proofs) states.set(result, { trees, closed: false });
    return result;
  } catch { for (const { tree } of trees.values()) closeRowMultisetV2(tree); fail(); }
  finally { key?.fill(0); }
}
export function proveMainCheckpointV2Row(checkpoint, table, cells) {
  const state = states.get(checkpoint), entry = state?.trees.get(table);
  if (!state || state.closed || !entry || !Array.isArray(cells) || cells.length !== entry.columns) fail();
  return Object.freeze({ version: 2, table, schema: checkpoint.schema, tables: checkpoint.tables,
    ...(checkpoint.indexState ? { indexState: checkpoint.indexState } : {}),
    row: proveRowMultisetV2(entry.tree, canonicalRowV2(cells)) });
}
export function verifyMainCheckpointV2Row({ root, table, cells, proof, ...options }) {
  let key;
  try {
    if (!(options.integrityKey instanceof Uint8Array) || options.integrityKey.byteLength !== 32) return false;
    key = deriveMainCheckpointV2Key(options.integrityKey, options); const scope = mainCheckpointV2Identity(options);
    if (proof?.version !== 2 || proof.table !== table || !Array.isArray(proof.tables) || !/^[0-9a-f]{64}$/.test(proof.schema)) return false;
    let previous;
    for (const entry of proof.tables) {
      if (!namePattern.test(entry.name) || (previous !== undefined && Buffer.compare(Buffer.from(previous), Buffer.from(entry.name)) >= 0) ||
        !/^[0-9a-f]{64}$/.test(entry.root) || ![entry.count, entry.distinct].every(value => Number.isSafeInteger(value) && value >= 0) || entry.distinct > entry.count) return false;
      previous = entry.name;
    }
    if (mainCheckpointV2RootHash(key, scope, proof.schema, proof.tables, proof.indexState) !== root) return false;
    const entry = proof.tables.find(value => value.name === table);
    if (!entry) return false;
    return verifyRowMultisetV2({ integrityKey: key, namespace: macV2(key, "posta/main-v2/table-context", scope, table),
      root: entry.root, count: entry.count, canonicalRow: canonicalRowV2(cells), proof: proof.row });
  } catch { return false; }
  finally { key?.fill(0); }
}
export function closeMainCheckpointV2(checkpoint) {
  const state = states.get(checkpoint); if (!state || state.closed) return;
  state.closed = true;
  for (const { tree } of state.trees.values()) closeRowMultisetV2(tree);
  state.trees.clear();
}
