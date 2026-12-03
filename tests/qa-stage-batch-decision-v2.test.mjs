import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { loadMigrations } from '../server/migrations/runner.mjs';
import { populateOperationalScheduleFixture } from './helpers/operational-schedule-seed.mjs';
import { backfillCampaignRevisionCompactOffline } from '../server/campaign-revision-compact-offline.mjs';
import { operationalScheduleOperations, operationalScheduleStore } from '../server/intake/operational-schedule-domain.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { prepareMainCheckpointV2Migration, openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway, beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation, captureMainCheckpointV2ReadRoots, computeMainCheckpointV2Gateway, verifyMainCheckpointV2GatewayReadSet } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { prepareScheduleMaterializationV2, inspectScopedScheduleWriteSetV2, resolveScopedScheduleWriteStepV2, applyScheduleMaterializationV2 } from '../server/intake/schedule-materialization-v2.mjs';
import { supportsStageBatchWriteSchemaV2 } from '../server/intake/stage-batch-write-schema-v2.mjs';
import { canonicalRowV2 } from '../server/intake/authenticated-row-multiset-v2.mjs';
import { auditCampaignQueueCounters } from '../server/campaign-queue-counters.mjs';

async function createFixture() {
  const db = new DatabaseSync(':memory:'); let gateway;
  try {
    db.exec('PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN');
    for (const migration of (await loadMigrations()).filter(value => value.id <= '0016')) migration.up(db);
    db.exec('COMMIT');
    const now = Date.now(), seed = populateOperationalScheduleFixture(db, { now, contacts: 129 });
    db.exec('BEGIN'); backfillCampaignRevisionCompactOffline(db, { now }); db.exec('COMMIT');
    const intent = operationalScheduleOperations.createRealScheduleIntent(operationalScheduleStore(db), { tenant: 'tenant', actor: 'actor', campaign: seed.campaign, ...seed.request, now });
    const source = { db, installationId: 'installation', storeId: 'main', generationId: 'old', epochId: 'epoch', policyVersion: 'policy', integrityKey: Buffer.alloc(32, 8), maxRows: 100000, maxBytes: 100000000, assertFence: () => true }, target = { ...source, generationId: 'generation' };
    db.exec('BEGIN'); const built = prepareMainCheckpointV2Migration({ source, target, expectedSourceCommitment: computeMainCommitment(source).commitment });
    gateway = openMainCheckpointV2Gateway({ ...target, expectedRoot: built.root }); db.exec('COMMIT');
    const args = { tenant: 'tenant', intentId: intent.id, installationId: 'installation', generationId: 'generation', ownerEmail: 'owner@example.invalid', now: Date.parse(seed.request.dueAt) + 1, ready: true, sendEnabled: true, providerMode: 'ses', appUrl: 'https://posta.example.invalid', sender: 'owner@example.invalid', remaining: 10000 };
    const proof = () => ({ gateway, receipt: captureMainCheckpointV2ReadRoots(gateway, { expectedGlobalRoot: computeMainCheckpointV2Gateway(gateway).commitment }) });
    const step = () => { db.exec('BEGIN'); try { const p = proof(), plan = prepareScheduleMaterializationV2(db, args, p); beginMainCheckpointV2Mutation(gateway, computeMainCheckpointV2Gateway(gateway).commitment); const value = applyScheduleMaterializationV2(db, plan.decision, p); finishMainCheckpointV2Mutation(gateway); db.exec('COMMIT'); return value; } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; } };
    return { db, gateway, args, proof, step, close() { if (db.isTransaction) db.exec('ROLLBACK'); closeMainCheckpointV2Gateway(gateway); db.close(); } };
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); if (gateway) closeMainCheckpointV2Gateway(gateway); db.close(); throw error; }
}

// Functional row comparison only. No capture/ledger reads or writes.
const encode = (db, table, row) => canonicalRowV2(db.prepare(`PRAGMA table_info("${table}")`).all().map(({ name }) => {
  const value = row[name]; return value === null ? { type: 'null', value: null } : typeof value === 'string' ? { type: 'text', value: Buffer.from(value) } : { type: 'integer', value: Buffer.from(String(value)) };
}));

test('QA complete0016 batch retains private generated identities across fresh proofs and consumes decision after rollback', async () => {
  const f = await createFixture();
  try {
    assert.equal(supportsStageBatchWriteSchemaV2(f.db), true);
    for (const step of ['compact-start', 'compact-page', 'compact-page', 'compact-activate', 'initial']) assert.equal(f.step().step, step);
    const originalIds = new Set(f.db.prepare('SELECT id FROM jobs').all().map(row => row.id)); assert.equal(originalIds.size, 128);
    f.db.exec('BEGIN'); const root = computeMainCheckpointV2Gateway(f.gateway).commitment, p = f.proof(), plan = prepareScheduleMaterializationV2(f.db, f.args, p);
    assert.equal(plan.step, 'batch'); assert.equal(resolveScopedScheduleWriteStepV2(plan.decision, f.gateway), 'batch');
    const expected = inspectScopedScheduleWriteSetV2(f.db, plan.decision, p);
    assert.deepEqual(inspectScopedScheduleWriteSetV2(f.db, plan.decision, p), expected); f.db.exec('ROLLBACK');
    f.db.exec('BEGIN'); const fresh = f.proof(); assert.deepEqual(inspectScopedScheduleWriteSetV2(f.db, plan.decision, fresh), expected);
    beginMainCheckpointV2Mutation(f.gateway, root); assert.equal(applyScheduleMaterializationV2(f.db, plan.decision, fresh).count, 129);
    const added = f.db.prepare('SELECT * FROM jobs').all().filter(row => !originalIds.has(row.id)); assert.equal(added.length, 1);
    assert.deepEqual(expected.changes.filter(value => value.table === 'jobs' && value.kind === 'insert').map(value => value.row), added.map(row => encode(f.db, 'jobs', row)));
    const next = finishMainCheckpointV2Mutation(f.gateway).commitment;
    assert.equal(verifyMainCheckpointV2GatewayReadSet(f.gateway).commitment, next); assert.equal(auditCampaignQueueCounters(f.db), true);
    assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_stage_scope').get().n, 0);
    f.db.exec('ROLLBACK');
    f.db.exec('BEGIN'); assert.equal(computeMainCheckpointV2Gateway(f.gateway).commitment, root);
    assert.equal(verifyMainCheckpointV2GatewayReadSet(f.gateway).commitment, root);
    assert.throws(() => inspectScopedScheduleWriteSetV2(f.db, plan.decision, f.proof()));
    assert.throws(() => applyScheduleMaterializationV2(f.db, plan.decision, f.proof())); f.db.exec('ROLLBACK');
    assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n, 128);
    assert.equal(f.step().step, 'batch');
    const committed = f.db.prepare('SELECT id,token FROM jobs').all().filter(row => !originalIds.has(row.id));
    assert.equal(committed.length, 1); assert.notEqual(committed[0].id, added[0].id); assert.notEqual(committed[0].token, added[0].token);
    assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n, 0);
    assert.equal(f.step().step, 'publish'); assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n, 129);
    assert.equal(f.db.prepare('SELECT count(DISTINCT token) n FROM jobs').get().n, 129);
    assert.equal(f.db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses, 129);
  } finally { f.close(); }
});
