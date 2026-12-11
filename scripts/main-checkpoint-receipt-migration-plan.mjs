import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { capturePlainData } from '../server/plain-data.mjs';
import { loadMigrations, readAppliedMigrations, validateMigrationHistory } from '../server/migrations/runner.mjs';
import { REVISION_IDENTITY_SCHEMA_PINS } from '../server/campaign-revision-identity-schema-compiled.mjs';
import migration, { CAMPAIGN_REVISION_RECEIPT_SQL, FIXTURE_REVISION_RECEIPT_SCHEMA_PIN } from '../server/migrations/fixtures/0019-campaign-revision-receipts.mjs';
import { macV2 } from '../server/intake/authenticated-row-multiset-v2.mjs';
import { authenticateMainCheckpointV2JournalHead, closeFreshnessJournalVerifier, createMainCheckpointV2JournalHeadVerifier } from '../server/intake/freshness-journal-verifier.mjs';
import { requireSynchronousGuard } from '../server/intake/guard-result.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/journal-schema.mjs';
import { installMainChangeCaptureV2 } from '../server/intake/main-checkpoint-v2-change-capture.mjs';
import { closeMainCheckpointV2Gateway, describeMainCheckpointV2Gateway, openMainCheckpointV2Gateway } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { closeMainCheckpointV2, deriveMainCheckpointV2Key, inspectMainCheckpointV2Catalogue, mainCheckpointV2Identity, rebuildInstalledMainCheckpointV2, scanMainCheckpointV2Table } from '../server/intake/main-checkpoint-v2.mjs';
import { installOrderedIndexSchemaV2 } from '../server/intake/ordered-index-v2.mjs';
import { installPersistentRowMultisetSchemaV2 } from '../server/intake/persistent-row-multiset-v2.mjs';
import { checkpointBusinessCatalogueHashV2 } from '../server/intake/stage-revision-identity-schema-v2.mjs';

// Offline projection only. The source is a V2 database, never a V1
// commitment or a caller-supplied bag. No physical target or genesis is issued.
const hash = /^[a-f0-9]{64}$/;
const namePattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const headFields = ['position', 'version', 'commitment', 'snapshot'];
const checkpointIdentityFields = ['installationId', 'storeId', 'generationId', 'epochId', 'policyVersion'];
const identityFields = [...checkpointIdentityFields, 'tenantId'];
const limitFields = ['maxRows', 'maxBytes'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = () => { throw new Error('Projeção offline de recibos 0019 indisponível.'); };
const quote = name => { if (!namePattern.test(name)) fail(); return `"${name}"`; };
const pick = (object, keys) => Object.fromEntries(keys.map(key => [key, object[key]]));
const captureNames = ['insert', 'update', 'delete'];
const migrationIds = Array.from({length:18}, (_, index) => String(index + 1).padStart(4, '0'));
const pinnedLedgerSha256 = '0667553dc30f9e692633cbf99c1e5e41472f0ab71cadcda10c8b149a94437e4f';
const ledgerFailure = () => { throw new Error('Ledger da origem 0018 incompatível.'); };

function completeLedger(rows) {
  return rows.length === migrationIds.length && rows.every((row, index) => row.id === migrationIds[index]);
}

async function pinnedMigrationHistory() {
  const local = (await loadMigrations()).filter(({id}) => id >= '0001' && id <= '0018');
  if (!completeLedger(local) || sha(JSON.stringify(local.map(({id, checksum}) => [id, checksum]))) !== pinnedLedgerSha256) ledgerFailure();
  return local;
}

function requireSourceLedger(projection, history) {
  // The source gateway already checked its capture triggers. The scratch
  // ledger contains the exact business DDL and no runtime capture triggers.
  const applied = readAppliedMigrations(projection);
  const {orderValid, unknownApplied, checksumMismatches, metadataMismatches} = validateMigrationHistory(history, applied);
  if (!completeLedger(applied) || !orderValid || unknownApplied.length || checksumMismatches.length || metadataMismatches.length) ledgerFailure();
}

export function describeMainReceiptMigrationPlan(input) {
  const versions = capturePlainData(input, ['sourceSchemaVersion', 'targetSchemaVersion']);
  if (versions.sourceSchemaVersion !== '0018' || versions.targetSchemaVersion !== '0019') fail();
  const plan = {
    protocol: 'POSTA_MAIN_RECEIPT_MIGRATION_PLAN_V1',
    version: 1,
    sourceSchemaVersion: '0018',
    targetSchemaVersion: '0019',
    sourceCheckpointVersion: 2,
    targetCheckpointVersion: 2,
    sourceBusinessCatalogue: REVISION_IDENTITY_SCHEMA_PINS.target,
    sourceLedgerSha256: pinnedLedgerSha256,
    targetBusinessCatalogue: FIXTURE_REVISION_RECEIPT_SCHEMA_PIN,
    receiptSqlSha256: sha(CAMPAIGN_REVISION_RECEIPT_SQL),
    journalLayoutSha256: sha(JSON.stringify(FRESHNESS_JOURNAL_SCHEMA)),
  };
  return Object.freeze({...plan, planSha256: sha(JSON.stringify(plan))});
}

function requirePlan(input) {
  const expected = describeMainReceiptMigrationPlan({sourceSchemaVersion: '0018', targetSchemaVersion: '0019'});
  const received = capturePlainData(input, Object.keys(expected));
  if (Object.keys(expected).some(key => expected[key] !== received[key])) fail();
  return expected;
}

function identify(input) {
  const identity = Object.freeze(pick(input, identityFields));
  mainCheckpointV2Identity(identity);
  if (identity.storeId !== 'main') fail();
  mainCheckpointV2Identity({...identity, installationId: identity.tenantId});
  return identity;
}

function captureHead(input) {
  const head = capturePlainData(input, headFields);
  if (!['position', 'version'].every(key => typeof head[key] === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(head[key])) ||
      !['commitment', 'snapshot'].every(key => typeof head[key] === 'string' && hash.test(head[key]))) fail();
  return Object.freeze(pick(head, headFields));
}

function requireSourceVersion(db, catalogue) {
  if (checkpointBusinessCatalogueHashV2(db) !== REVISION_IDENTITY_SCHEMA_PINS.target) fail();
  if (!catalogue.tables.some(table => table.name === 'schema_migrations')) ledgerFailure();
}

function copyRows(source, projection, {name, columns}, fence) {
  const visible = columns.filter(column => column.hidden === 0).map(column => quote(column.name));
  const fields = visible.flatMap((column, i) => [`typeof(${column}) t${i}`, `CAST(${column} AS BLOB) v${i}`]);
  for (const row of source.prepare(`SELECT ${fields.join(',')} FROM main.${quote(name)} NOT INDEXED`).iterate()) {
    fence();
    const cells = visible.map((_, i) => {
      const type = row[`t${i}`], value = row[`v${i}`];
      if (type === 'null' && value === null) return ['?', null];
      if (!(value instanceof Uint8Array)) fail();
      const bytes = Buffer.from(value);
      if (type === 'integer') return ['?', BigInt(bytes.toString('ascii'))];
      if (type === 'text') return ['CAST(? AS TEXT)', bytes];
      if (type === 'blob') return ['?', bytes];
      return fail();
    });
    projection.prepare(`INSERT INTO main.${quote(name)} (${visible.join(',')}) VALUES (${cells.map(([sql]) => sql).join(',')})`)
      .run(...cells.map(([, value]) => value));
  }
}

function projectBusiness(source, projection, tables, fence) {
  const business = new Set(tables.map(table => table.name));
  const capture = new Set(tables.flatMap(({name}) => captureNames.map(operation => `posta_v2_capture_${operation}_${name}`)));
  const ddl = source.prepare('SELECT type,name,tbl_name,sql FROM main.sqlite_schema WHERE sql IS NOT NULL ORDER BY name').all();
  // Runtime-owned structures were audited by the source gateway. Copy only
  // schema objects on authenticated business tables and ordinary views.
  const views = new Set(ddl.filter(row => row.type === 'view').map(row => row.name));
  const selected = ddl.filter(row => (business.has(row.tbl_name) || views.has(row.tbl_name)) && !capture.has(row.name));
  for (const entry of selected.filter(row => row.type === 'table')) {
    fence();
    projection.exec(entry.sql);
  }
  for (const table of tables) copyRows(source, projection, table, fence);
  for (const type of ['index', 'view', 'trigger']) {
    for (const entry of selected.filter(row => row.type === type)) {
      fence();
      projection.exec(entry.sql);
    }
  }
}

function attestBags(source, target, sourceCatalogue, targetCatalogue, fence) {
  const targetTables = new Map(targetCatalogue.tables.map(table => [table.name, table]));
  const bags = sourceCatalogue.tables.map(sourceTable => {
    fence();
    const current = targetTables.get(sourceTable.name);
    if (!current || JSON.stringify(current.columns) !== JSON.stringify(sourceTable.columns)) fail();
    const bag = (db, table) => Array.from(scanMainCheckpointV2Table(db, table), row => row.toString('hex')).sort();
    const before = bag(source, sourceTable), after = bag(target, current);
    if (before.length !== after.length || before.some((row, index) => row !== after[index])) fail();
    return [sourceTable.name, before.length, sha(JSON.stringify(before))];
  });
  if (targetTables.size !== bags.length + 1 || !targetTables.has('campaign_revision_receipts') ||
      target.prepare('SELECT 1 FROM main.campaign_revision_receipts LIMIT 1').get()) fail();
  return sha(JSON.stringify(bags));
}

function evidenceMac(options, side, payload) {
  const key = deriveMainCheckpointV2Key(options.integrityKey, options, 'migration');
  try {
    return macV2(key, `posta/main-receipt-migration/v1/${side}`, payload);
  } finally {
    key.fill(0);
  }
}

async function projectMainReceiptMigration({source, target, expectedHead, plan: input}, keepProjection) {
  const plan = requirePlan(input), sourceHead = captureHead(expectedHead);
  const history = await pinnedMigrationHistory();
  const predecessor = identify(source), successor = identify(target);
  if (source.db?.isTransaction !== false || source.db === target.db || Object.hasOwn(target, 'db') ||
      ['installationId', 'tenantId', 'storeId'].some(key => predecessor[key] !== successor[key]) ||
      predecessor.generationId === successor.generationId || predecessor.epochId === successor.epochId) fail();
  const fence = () => {
    requireSynchronousGuard(source.assertFence(), 'Projeção offline de recibos 0019 indisponível.');
    if (source.db.isTransaction !== true) fail();
    return true;
  };
  if (!(source.integrityKey instanceof Uint8Array) || source.integrityKey.byteLength !== 32 ||
      !(target.integrityKey instanceof Uint8Array) || target.integrityKey.byteLength !== 32) fail();
  const sourceKey = Buffer.from(source.integrityKey), targetKey = Buffer.from(target.integrityKey);
  const config = {...pick(predecessor, checkpointIdentityFields), ...pick(source, limitFields), maxJournalEntries: source.maxJournalEntries,
    db: source.db, integrityKey: sourceKey, genesis: source.genesis,
    assertFence: fence, resourceKind: 'main', orderedSpool: false};
  let verifier, gateway, projection, capture, rebuilt;
  try {
    verifier = createMainCheckpointV2JournalHeadVerifier(config);
    const dataVersion = source.db.prepare('PRAGMA main.data_version').get().data_version;
    source.db.exec('BEGIN');
    const verified = authenticateMainCheckpointV2JournalHead(verifier);
    if (headFields.some(key => verified[key] !== sourceHead[key])) fail();
    gateway = openMainCheckpointV2Gateway({...config, expectedRoot: sourceHead.snapshot});
    const sourceCatalogue = inspectMainCheckpointV2Catalogue(config);
    requireSourceVersion(source.db, sourceCatalogue);
    const sourceCheckpoint = describeMainCheckpointV2Gateway(gateway);

    projection = new DatabaseSync(':memory:');
    projection.exec('PRAGMA foreign_keys=OFF; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN');
    projectBusiness(source.db, projection, sourceCatalogue.tables, fence);
    requireSourceLedger(projection, history);
    projection.exec('COMMIT; PRAGMA foreign_keys=ON; BEGIN');
    migration.up(projection);
    if (checkpointBusinessCatalogueHashV2(projection) !== plan.targetBusinessCatalogue) fail();
    projection.exec(FRESHNESS_JOURNAL_SCHEMA.head);
    projection.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    const projected = {...successor, ...pick(target, limitFields), db: projection, integrityKey: targetKey, assertFence: fence};
    installPersistentRowMultisetSchemaV2(projected);
    installOrderedIndexSchemaV2(projected);
    capture = installMainChangeCaptureV2(projected);
    const targetCatalogue = inspectMainCheckpointV2Catalogue(projected);
    const preservedBagsSha256 = attestBags(source.db, projection, sourceCatalogue, targetCatalogue, fence);
    rebuilt = rebuildInstalledMainCheckpointV2(projected);
    if (rebuilt.root === sourceHead.snapshot || rebuilt.schema === sourceCheckpoint.schemaHash ||
        rebuilt.indexState.catalogHash === sourceCheckpoint.indexCatalogHash) fail();
    const finalHead = authenticateMainCheckpointV2JournalHead(verifier);
    if (headFields.some(key => finalHead[key] !== sourceHead[key])) fail();
    const report = {
      protocol: 'POSTA_MAIN_RECEIPT_MIGRATION_EVIDENCE_V1',
      version: 1,
      planSha256: plan.planSha256,
      source: Object.freeze({identity: predecessor, head: sourceHead, schemaHash: sourceCheckpoint.schemaHash, indexCatalogHash: sourceCheckpoint.indexCatalogHash}),
      target: Object.freeze({identity: successor, projectedRoot: rebuilt.root, schemaHash: rebuilt.schema, indexCatalogHash: rebuilt.indexState.catalogHash, receiptCount: 0}),
      preservedBagsSha256,
      candidateOnly: true,
      authorityVerified: false,
      activationPermitted: false,
    };
    const payload = JSON.stringify(report);
    const evidence = Object.freeze({...report, evidenceSha256: sha(payload), sourceMac: evidenceMac(config, 'source', payload), targetMac: evidenceMac(projected, 'target', payload)});
    source.db.exec('ROLLBACK');
    if (source.db.prepare('PRAGMA main.data_version').get().data_version !== dataVersion) fail();
    if (!keepProjection) return evidence;
    projection.exec('COMMIT');
    const scratch = projection;
    projection = undefined;
    return Object.freeze({evidence, scratch});
  } finally {
    if (capture) capture.close();
    if (rebuilt) closeMainCheckpointV2(rebuilt);
    projection?.close();
    if (gateway) closeMainCheckpointV2Gateway(gateway);
    if (verifier) closeFreshnessJournalVerifier(verifier);
    sourceKey.fill(0);
    targetKey.fill(0);
    if (source.db.isTransaction) source.db.exec('ROLLBACK');
  }
}

export function proveMainReceiptMigrationCandidate(input) {
  return projectMainReceiptMigration(input, false);
}

// Private offline tooling consumes this in-memory projection to populate
// persistent V2 structures. The caller owns and must close the scratch DB.
export function openMainReceiptMigrationScratch(input) {
  return projectMainReceiptMigration(input, true);
}
