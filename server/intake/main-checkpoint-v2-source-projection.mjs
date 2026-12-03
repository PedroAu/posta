// Read-only cross-database qualification. The caller authenticates/pins the
// sealed source file, keys, identities and expected V1/V2 heads independently.
// These functions grant neither remote authority nor operational admission.
import { computeMainCommitment } from "./main-checkpoint.mjs";
import { canonicalRowV2, createRowMultisetV2, closeRowMultisetV2, macV2 } from "./authenticated-row-multiset-v2.mjs";
import { deriveMainCheckpointV2Key, mainCheckpointV2Identity, mainCheckpointV2RootHash,
  inspectMainCheckpointV2Catalogue, scanMainCheckpointV2Table, rebuildInstalledMainCheckpointV2, closeMainCheckpointV2 } from "./main-checkpoint-v2.mjs";
import { rebuildScheduleIndexesV2 } from "./schedule-index-catalogue-v2.mjs";
import { ROW_MULTISET_V2_SQL } from "./persistent-row-multiset-v2.mjs";
import { ORDERED_INDEX_V2_SQL } from "./ordered-index-v2.mjs";
import { MAIN_CAPTURE_TABLES_V2, openMainChangeCaptureV2 } from "./main-checkpoint-v2-change-capture.mjs";
import { openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway } from "./main-checkpoint-v2-gateway.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";

const hash = /^[0-9a-f]{64}$/;
const ownTables = new Set([...Object.keys(ROW_MULTISET_V2_SQL), ...Object.keys(ORDERED_INDEX_V2_SQL), ...Object.keys(MAIN_CAPTURE_TABLES_V2)]);
const fail = () => { throw new Error("Projeção da fonte V1 para checkpoint V2 indisponível."); };
function check(options) {
  if (!options || !options.db || options.db.isTransaction !== true || typeof options.assertFence !== "function") fail();
  requireSynchronousGuard(options.assertFence(), "Projeção da fonte V1 para checkpoint V2 indisponível.");
  if (options.db.isTransaction !== true) fail();
}
function schemaRows(db) {
  return db.prepare("SELECT type,name,tbl_name,typeof(type) t0,CAST(type AS BLOB) v0,typeof(name) t1,CAST(name AS BLOB) v1,typeof(tbl_name) t2,CAST(tbl_name AS BLOB) v2,typeof(sql) t3,CAST(sql AS BLOB) v3 FROM main.sqlite_schema ORDER BY CAST(type AS BLOB),CAST(name AS BLOB),CAST(tbl_name AS BLOB),CAST(sql AS BLOB)").all();
}
function canonicalSchemaRow(row) {
  return canonicalRowV2(Array.from({ length: 4 }, (_, i) => ({ type: row[`t${i}`], value: row[`v${i}`] })));
}
function assertMatchingBusinessSchema(source, target, sourceCatalogue, targetCatalogue) {
  const original = schemaRows(source.db), destination = schemaRows(target.db);
  // There is no wildcard exclusion of old data or caller-controlled names.
  // A source already containing checkpoint structures is not a V1 source.
  if (original.some(row => ownTables.has(row.name) || row.name.startsWith("posta_v2_capture_"))) fail();
  const captureNames = new Set(sourceCatalogue.tables.flatMap(table => ["insert", "update", "delete"].map(operation => `posta_v2_capture_${operation}_${table.name}`)));
  const projected = destination.filter(row => !ownTables.has(row.tbl_name) && !(row.type === "trigger" && captureNames.has(row.name)));
  if (original.length !== projected.length || original.some((row, i) => !canonicalSchemaRow(row).equals(canonicalSchemaRow(projected[i])))) fail();
  // Exact column metadata includes generated expressions via table SQL,
  // hidden/generated flags, affinities, defaults, ordering and PK properties.
  if (sourceCatalogue.tables.length !== targetCatalogue.tables.length || sourceCatalogue.tables.some((table, i) =>
    table.name !== targetCatalogue.tables[i].name || JSON.stringify(table.columns) !== JSON.stringify(targetCatalogue.tables[i].columns))) fail();
}

export function rebuildMainCheckpointV2SourceProjection({ source, target, expectedSourceCommitment, expectedGenesisRoot }) {
  check(source); check(target);
  if (source.db === target.db || source.installationId !== target.installationId || source.storeId !== target.storeId ||
    source.generationId === target.generationId || typeof expectedSourceCommitment !== "string" || !hash.test(expectedSourceCommitment) ||
    typeof expectedGenesisRoot !== "string" || !hash.test(expectedGenesisRoot) ||
    !Number.isSafeInteger(target.maxRows) || target.maxRows < 0 || !Number.isSafeInteger(target.maxBytes) || target.maxBytes < 1) fail();
  const fence = () => { check(source); check(target); return true; };
  const sourceCommitment = computeMainCommitment(source).commitment;
  if (sourceCommitment !== expectedSourceCommitment) fail();
  const sourceCatalogue = inspectMainCheckpointV2Catalogue(source, false);
  const targetCatalogue = inspectMainCheckpointV2Catalogue(target, true);
  assertMatchingBusinessSchema(source, target, sourceCatalogue, targetCatalogue);
  // Validate exactly the current, supported capture layout/trigger catalogue;
  // this does not begin a mutation. OFF/recursive policy is established on the
  // private target connection, with no source changes or data/DDL writes.
  const capture = openMainChangeCaptureV2(target); capture.close();
  const key = deriveMainCheckpointV2Key(target.integrityKey, target), scope = mainCheckpointV2Identity(target);
  let rowCount = 0, byteCount = 0;
  try {
    const tables = [];
    for (const table of sourceCatalogue.tables) {
      fence();
      function* rows() {
        for (const value of scanMainCheckpointV2Table(source.db, table)) {
          fence();
          if (++rowCount > target.maxRows || (byteCount += value.length) > target.maxBytes) fail();
          yield value;
        }
      }
      const tree = createRowMultisetV2({ integrityKey: key, namespace: macV2(key, "posta/main-v2/table-context", scope, table.name),
        rows: rows(), assertFence: fence, maxRows: target.maxRows, maxBytes: target.maxBytes, maxNodes: target.maxNodes ?? 1000000 });
      try { tables.push({ name: table.name, root: tree.root, count: tree.count, distinct: tree.distinct }); }
      finally { closeRowMultisetV2(tree); }
    }
    const indexState = rebuildScheduleIndexesV2({ sourceDb: source.db, key, scope, assertFence: fence, maxRows: target.maxRows, maxBytes: target.maxBytes });
    const sourceRebuildRoot = mainCheckpointV2RootHash(key, scope, targetCatalogue.schema, tables, indexState);
    if (sourceRebuildRoot !== expectedGenesisRoot) fail();
    fence();
    const finalSourceCatalogue = inspectMainCheckpointV2Catalogue(source, false), finalTargetCatalogue = inspectMainCheckpointV2Catalogue(target, true);
    if (finalSourceCatalogue.schema !== sourceCatalogue.schema || finalTargetCatalogue.schema !== targetCatalogue.schema) fail();
    assertMatchingBusinessSchema(source, target, finalSourceCatalogue, finalTargetCatalogue);
    return Object.freeze({ sourceCommitment, sourceRebuildRoot, schemaHash: targetCatalogue.schema, indexCatalogHash: indexState.catalogHash,
      rowCount, byteCount, authorityVerified: false, activationPermitted: false });
  } finally { key.fill(0); }
}

// Administrative copy qualification only: unlike a normal V3 reopen, the
// candidate must still equal its new genesis before any domain mutation.
export function verifyMainCheckpointV2MigrationCopy(options) {
  const projection = rebuildMainCheckpointV2SourceProjection(options), target = options.target;
  const rebuilt = rebuildInstalledMainCheckpointV2(target); let gateway;
  try {
    if (rebuilt.root !== options.expectedGenesisRoot || rebuilt.schema !== projection.schemaHash || rebuilt.indexState.catalogHash !== projection.indexCatalogHash) fail();
    // The independent physical reconstruction alone does not audit persisted
    // nodes. Opening the gateway also checks every stored tree/index path.
    gateway = openMainCheckpointV2Gateway({ ...target, expectedRoot: rebuilt.root });
    check(options.source); check(target);
    return Object.freeze({ ...projection, targetRebuildRoot: rebuilt.root });
  } finally { closeMainCheckpointV2Gateway(gateway); closeMainCheckpointV2(rebuilt); }
}
