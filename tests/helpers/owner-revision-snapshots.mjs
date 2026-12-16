import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canonicalMainCheckpointV2AnchorBytes } from '../../server/intake/main-checkpoint-v2-anchor.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from '../../server/intake/journal-schema.mjs';
import { computeMainCommitment } from '../../server/intake/main-checkpoint.mjs';
import { prepareMainCheckpointV2Migration } from '../../server/intake/main-checkpoint-v2-gateway.mjs';
import { loadMigrations } from '../../server/migrations/runner.mjs';
import receipts from '../../server/migrations/fixtures/0019-campaign-revision-receipts.mjs';
import { describeMainReceiptMigrationPlan } from '../../scripts/main-checkpoint-receipt-migration-plan.mjs';
import { mainCheckpointMigrationHandoverFixture } from './main-checkpoint-migration-fixture.mjs';
import { seedMigrationLedger } from './receipt-migration-fixture.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const plan = describeMainReceiptMigrationPlan({sourceSchemaVersion:'0018', targetSchemaVersion:'0019'});
export const selection = Object.freeze({
  installationId:'installation', tenantId:'tenant', generationId:'new-generation', epochId:'new-epoch',
  policyVersion:'policy', storeId:'main', mainDev:'0', mainIno:'2', actor:'user:1', campaign:'campaign:1',
  schemaVersion:'0019', checkpointVersion:2, planSha256:plan.planSha256, catalogueSha256:plan.targetBusinessCatalogue,
  anchorSha256:'a'.repeat(64), originSha256:'b'.repeat(64),
});

export async function snapshots(t, {mutate, withReceipts = true, useV2Identity = false,
  authorityFactory = mainCheckpointMigrationHandoverFixture} = {}) {
  const bindings = useV2Identity
    ? {installationId:'install-v2', oldGeneration:'generation-old', oldEpoch:'epoch-old',
      generationId:'generation-v2', epochId:'epoch-v2'}
    : {installationId:'installation', oldGeneration:'old-generation', oldEpoch:'old-epoch',
      generationId:'new-generation', epochId:'new-epoch'};
  const {installationId, generationId, epochId} = bindings;
  const history = await loadMigrations();
  assert.equal(history.at(-1).id, '0018');
  function make(next) {
    const db = new DatabaseSync(':memory:'), integrityKey = Buffer.alloc(32, next ? 22 : 11);
    t.after(() => { db.close(); integrityKey.fill(0); });
    const config = {db, installationId, storeId:'main', policyVersion:'policy',
      generationId:next ? generationId : bindings.oldGeneration, epochId:next ? epochId : bindings.oldEpoch,
      maxRows:5000, maxBytes:5000000, integrityKey, assertFence:() => true};
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN');
    for (const migration of history) migration.up(db);
    seedMigrationLedger(db, history);
    if (next && withReceipts) receipts.up(db);
    db.exec(`INSERT INTO tenants VALUES('tenant','Tenant',0,'{}');
      INSERT INTO users VALUES('user:1','tenant','owner@example.invalid','Owner','unused');
      INSERT INTO entities VALUES('campaign:1','tenant','campaigns','{}','2026-12-16');
      INSERT INTO meta VALUES('typed',X'FF0001')`);
    if (mutate) mutate(db, next);
    db.exec(FRESHNESS_JOURNAL_SCHEMA.head);
    db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    const legacy = {...config, generationId:'legacy'};
    const built = prepareMainCheckpointV2Migration({source:legacy, target:config,
      expectedSourceCommitment:computeMainCommitment(legacy).commitment});
    return {db, integrityKey, config, built};
  }
  function seal({db, integrityKey, config, built}, genesis, mainIno) {
    db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)')
      .run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
    db.exec('COMMIT; PRAGMA query_only=ON');
    const anchorBytes = canonicalMainCheckpointV2AnchorBytes({
      protocol:'POSTA_INTAKE_MAIN_ANCHOR_V4', installationId, tenantId:'tenant', storeId:'main',
      generationId:config.generationId, epochId:config.epochId, policyVersion:'policy',
      mainDev:'0', mainIno, mainPath:'/var/lib/posta-intake-coordinator/main.sqlite', integrityKeySha256:sha(integrityKey),
      genesis, maxRows:config.maxRows, maxBytes:config.maxBytes, maxJournalEntries:100, ownerEmail:'owner@example.invalid',
      authFingerprintKeyId:'auth-key', authFingerprintKeySha256:sha(Buffer.alloc(32,33)),
      checkpoint:{protocol:'POSTA_MAIN_MERKLE_V2', genesisRoot:built.root, schemaHash:built.schema,
        indexCatalogHash:built.indexCatalogHash, migrationSealSha256:'c'.repeat(64), migrationLinkSha256:'d'.repeat(64)},
    });
    return {db, integrityKey, anchorBytes, mainDev:'0', mainIno};
  }
  const from = make(false), to = make(true);
  const oldHead = {position:'0', version:'41', commitment:'a'.repeat(64), snapshot:from.built.root};
  const proof = await authorityFactory({oldHead, newRoot:to.built.root, targetKey:to.integrityKey});
  const source = seal(from, oldHead, '1'), target = seal(to, proof.verifiedHandover.payload.newGenesis, '2');
  return {source, target, ...proof, assertFence:() => true,
    selection:{...selection, installationId, generationId, epochId, anchorSha256:sha(target.anchorBytes), originSha256:proof.verifiedHandover.digest}};
}
