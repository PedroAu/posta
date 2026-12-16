// Story 1.1.2 AC4. Inert synthetic clone only. No V1 source or handover.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { loadMigrations, readAppliedMigrations, validateMigrationHistory } from '../../server/migrations/runner.mjs';
import { describeMainReceiptMigrationPlan, proveMainReceiptMigrationCandidate } from '../../scripts/main-checkpoint-receipt-migration-plan.mjs';
import { macV2 } from '../../server/intake/authenticated-row-multiset-v2.mjs';
import { checkpointBusinessCatalogueHashV2 } from '../../server/intake/stage-revision-identity-schema-v2.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from '../../server/intake/journal-schema.mjs';
import { closeMainCheckpointV2, deriveMainCheckpointV2Key, inspectMainCheckpointV2Catalogue, mainCheckpointV2Identity,
  rebuildInstalledMainCheckpointV2, scanMainCheckpointV2Table } from '../../server/intake/main-checkpoint-v2.mjs';
import { closeMainCheckpointV2Gateway, openMainCheckpointV2Gateway } from '../../server/intake/main-checkpoint-v2-gateway.mjs';
import { installMainChangeCaptureV2 } from '../../server/intake/main-checkpoint-v2-change-capture.mjs';
import { installPersistentRowMultisetSchemaV2, openPersistentRowMultisetV2, initializePersistentRowMultisetV2,
  applyPersistentRowChangesV2, auditPersistentRowMultisetV2, closePersistentRowMultisetV2 } from '../../server/intake/persistent-row-multiset-v2.mjs';
import { installOrderedIndexSchemaV2 } from '../../server/intake/ordered-index-v2.mjs';
import { buildScheduleIndexesV2 } from '../../server/intake/schedule-index-catalogue-v2.mjs';
import { authenticateMainCheckpointV2JournalHead, createMainCheckpointV2JournalHeadVerifier, closeFreshnessJournalVerifier } from '../../server/intake/freshness-journal-verifier.mjs';
import { canonical, requireProof, sha } from './legacy-v0-admin-contract.mjs';

export const plan = describeMainReceiptMigrationPlan({ sourceSchemaVersion: '0018', targetSchemaVersion: '0019' });
const limits = { maxRows: 5000, maxBytes: 5000000 };

function configuration(db, input, integrityKey, assertFence) {
  const [installationId, , storeId, generationId, epochId, policyVersion] = input.identity;
  requireProof(sha(integrityKey) === input.keyHash && assertFence());
  return { db, installationId, storeId, generationId, epochId, policyVersion, integrityKey, assertFence, ...limits };
}

export function genesisOf(input, integrityKey, root) {
  requireProof(/^[0-9a-f]{64}$/.test(root) && integrityKey.length === 32);
  const message = canonical(['POSTA_TEST_V0_GENESIS_V1', ...input.identity, input.t, '0018', '0', '1', root]);
  const commitment = createHmac('sha256', integrityKey).update(message).digest('hex');
  return { position: '0', version: '1', commitment, snapshot: root };
}

function bagDigest(options, installed) {
  const { db } = options;
  requireProof(Object.values(db.prepare('PRAGMA integrity_check(1)').get())[0] === 'ok' &&
    !db.prepare('PRAGMA foreign_key_check').get() && checkpointBusinessCatalogueHashV2(db) === plan.sourceBusinessCatalogue);
  const { tables } = inspectMainCheckpointV2Catalogue(options, installed);
  return sha(canonical(tables.map(table => [table.name, Array.from(scanMainCheckpointV2Table(db, table), sha).sort()])));
}

// Only the physical population step of prepareMainCheckpointV2Migration.
// Using that migration directly would create an inapplicable V1 predecessor.
function populate(options) {
  const { db, assertFence } = options;
  const key = deriveMainCheckpointV2Key(options.integrityKey, options);
  const scope = mainCheckpointV2Identity(options);
  try {
    for (const table of inspectMainCheckpointV2Catalogue(options).tables) {
      const namespace = macV2(key, 'posta/main-v2/table-context', scope, table.name);
      const tree = openPersistentRowMultisetV2({ ...options, integrityKey: key, tree: table.name, namespace, maxRowBytes: limits.maxBytes });
      try {
        let root = initializePersistentRowMultisetV2(tree);
        for (const row of scanMainCheckpointV2Table(db, table)) {
          root = applyPersistentRowChangesV2(tree, root, [{ kind: 'insert', row }]);
        }
        auditPersistentRowMultisetV2(tree, root);
      } finally { closePersistentRowMultisetV2(tree); }
    }
    buildScheduleIndexesV2({ sourceDb: db, storeDb: db, key, scope, assertFence, ...limits });
  } finally { key.fill(0); }
}

export function sourceBags(db,input,key,fence) {
  const options = configuration(db,input,key,fence);
  db.exec('PRAGMA trusted_schema=OFF; BEGIN');
  try { return bagDigest(options,false); }
  finally { db.exec('ROLLBACK'); }
}

export async function installFixture(db, input, integrityKey, assertFence, beforeCommit) {
  const options = configuration(db, input, integrityKey, assertFence);
  const history = (await loadMigrations()).filter(row => row.id >= '0001' && row.id <= '0018');
  db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN IMMEDIATE');
  try {
    const applied = readAppliedMigrations(db);
    const check = validateMigrationHistory(history, applied);
    requireProof(sha(JSON.stringify(history.map(({ id, checksum }) => [id, checksum]))) === plan.sourceLedgerSha256 &&
      applied.length === 18 && check.orderValid && !check.unknownApplied.length && !check.checksumMismatches.length &&
      !check.metadataMismatches.length && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('posta_freshness_head','posta_freshness_log')").get());
    const bags = bagDigest(options, false);
    db.exec(FRESHNESS_JOURNAL_SCHEMA.head);
    db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    installPersistentRowMultisetSchemaV2(options);
    installOrderedIndexSchemaV2(options);
    const capture = installMainChangeCaptureV2(options);
    try { populate(options); } finally { capture.close(); }
    const built = rebuildInstalledMainCheckpointV2(options);
    try {
      const genesis = genesisOf(input, integrityKey, built.root);
      db.prepare('INSERT INTO posta_freshness_head VALUES (1,?,?,?,?)').run(...Object.values(genesis));
      closeMainCheckpointV2Gateway(openMainCheckpointV2Gateway({ ...options, expectedRoot: built.root }));
      requireProof(bags === bagDigest(options, true) && assertFence());
      beforeCommit?.();
      db.exec('COMMIT');
      return { bags, genesis };
    } finally { closeMainCheckpointV2(built); }
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
}

export function verifyInstalled(db, input, integrityKey, assertFence) {
  const options = configuration(db, input, integrityKey, assertFence);
  const genesis = genesisOf(input, integrityKey, input.genesis.snapshot);
  requireProof(JSON.stringify(genesis) === JSON.stringify(input.genesis));
  const verifier = createMainCheckpointV2JournalHeadVerifier({ ...options, genesis, resourceKind: 'main', orderedSpool: false, maxJournalEntries: 1 });
  try {
    db.exec('BEGIN');
    const head = authenticateMainCheckpointV2JournalHead(verifier);
    requireProof(head.count === 0 && Object.keys(genesis).every(k => head[k] === genesis[k]));
    closeMainCheckpointV2Gateway(openMainCheckpointV2Gateway({ ...options, expectedRoot: genesis.snapshot }));
    requireProof(bagDigest(options, true) === input.bags);
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    closeFreshnessJournalVerifier(verifier);
  }
  return {options,genesis};
}

export async function projectFixture(db, input, integrityKey, assertFence) {
  const {options,genesis}=verifyInstalled(db,input,integrityKey,assertFence);
  const tenantId = input.identity[1];
  const source = { ...options, tenantId, genesis, maxJournalEntries: 1 };
  const target = { installationId: options.installationId, tenantId, storeId: 'main', generationId: randomUUID(),
    epochId: randomUUID(), policyVersion: options.policyVersion, integrityKey: randomBytes(32), ...limits };
  try {
    const report = await proveMainReceiptMigrationCandidate({ source, target, plan, expectedHead: genesis });
    requireProof(report.planSha256 === plan.planSha256 && JSON.stringify(report.source.head) === JSON.stringify(genesis) &&
      report.target.receiptCount === 0 && report.candidateOnly === true && report.authorityVerified === false &&
      report.activationPermitted === false && assertFence());
    return { result: 'synthetic_projection_0019', state: 'UNKNOWN', receiptCount: report.target.receiptCount,
      candidateOnly: report.candidateOnly, authorityVerified: report.authorityVerified, activationPermitted: report.activationPermitted,
      migrationSourceEligible: false, selection: false, ack: false, send: false };
  } finally { target.integrityKey.fill(0); }
}
