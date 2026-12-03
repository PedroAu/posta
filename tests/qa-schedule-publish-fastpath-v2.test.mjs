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
import { supportsSchedulePublishSchemaV2 } from '../server/intake/schedule-publish-schema-v2.mjs';
import { canonicalRowV2 } from '../server/intake/authenticated-row-multiset-v2.mjs';
import { auditCampaignQueueCounters } from '../server/campaign-queue-counters.mjs';
import { createMainV3Fixture, createMainV3Supervisor, createMainV3Diagnostics } from './helpers/operational-main-v3-fixture.mjs';
import { executeOperationalScheduleTick } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';
import { closeProviderDiagnosticsChannel } from '../server/intake/operational-provider-diagnostics-channel.mjs';

async function createFixture(version = '0016') {
  const db = new DatabaseSync(':memory:'); let gateway;
  try {
    db.exec('PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN');
    for (const migration of (await loadMigrations()).filter(value => value.id <= version)) migration.up(db);
    db.exec('COMMIT');
    const now = Date.now(), seed = populateOperationalScheduleFixture(db, { now, contacts: 3 });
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

// Compare only normal application rows, never capture/ledger internals.
const encode = (db, table, row) => canonicalRowV2(db.prepare(`PRAGMA table_info("${table}")`).all().map(({ name }) => {
  const value = row[name]; return value === null ? { type: 'null', value: null } : typeof value === 'string' ? { type: 'text', value: Buffer.from(value) } : { type: 'integer', value: Buffer.from(String(value)) };
})).toString('hex');
const snapshot = (db, tables) => new Map(tables.map(table => [table, db.prepare(`SELECT * FROM "${table}"`).all().map(row => encode(db, table, row)).sort()]));
const advance = f => { for (const step of ['compact-start', 'compact-page', 'compact-activate', 'initial']) assert.equal(f.step().step, step); };

test('QA publication models 16 effects, rolls back all visible state and consumes its original decision', async () => {
  const f = await createFixture();
  try {
    advance(f); assert.equal(supportsSchedulePublishSchemaV2(f.db), true);
    f.db.exec('BEGIN');
    const root = computeMainCheckpointV2Gateway(f.gateway).commitment;
    const plan = prepareScheduleMaterializationV2(f.db, f.args, f.proof());
    assert.equal(plan.step, 'publish'); assert.equal(resolveScopedScheduleWriteStepV2(plan.decision, f.gateway), 'publish');
    const oracle = inspectScopedScheduleWriteSetV2(f.db, plan.decision, f.proof());
    assert.equal(oracle.changes.length, 16);
    assert.throws(() => inspectScopedScheduleWriteSetV2(f.db, { ...plan.decision }, f.proof()));
    const tables = [...new Set(oracle.changes.map(change => change.table))];
    const before = snapshot(f.db, tables); f.db.exec('ROLLBACK');
    f.db.exec('BEGIN');
    assert.deepEqual(inspectScopedScheduleWriteSetV2(f.db, plan.decision, f.proof()), oracle);
    beginMainCheckpointV2Mutation(f.gateway, root);
    assert.equal(applyScheduleMaterializationV2(f.db, plan.decision, f.proof()).queued, 3);
    const model = new Map([...before].map(([table, rows]) => [table, [...rows]]));
    for (const change of oracle.changes) {
      const rows = model.get(change.table), row = change.row.toString('hex');
      if (change.kind === 'insert') rows.push(row);
      else { const index = rows.indexOf(row); assert.notEqual(index, -1); rows.splice(index, 1); }
    }
    for (const rows of model.values()) rows.sort();
    assert.deepEqual(snapshot(f.db, tables), model);
    const next = finishMainCheckpointV2Mutation(f.gateway).commitment;
    assert.equal(verifyMainCheckpointV2GatewayReadSet(f.gateway).commitment, next);
    assert.equal(auditCampaignQueueCounters(f.db), true);
    assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n, 3);
    assert.throws(() => applyScheduleMaterializationV2(f.db, plan.decision, f.proof()));
    f.db.exec('ROLLBACK');
    assert.deepEqual(snapshot(f.db, tables), before);
    assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n, 0);
    f.db.exec('BEGIN'); assert.equal(computeMainCheckpointV2Gateway(f.gateway).commitment, root);
    assert.throws(() => inspectScopedScheduleWriteSetV2(f.db, plan.decision, f.proof()));
    const retry = prepareScheduleMaterializationV2(f.db, f.args, f.proof());
    const fresh = inspectScopedScheduleWriteSetV2(f.db, retry.decision, f.proof());
    assert.notDeepEqual(fresh.changes[0].row, oracle.changes[0].row); f.db.exec('ROLLBACK');
    assert.equal(f.step().step, 'publish');
    assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n, 1);
    assert.equal(f.db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses, 3);
  } finally { f.close(); }
});

test('QA migration0017 retains publication fallback and a single effective marker', async () => {
  const f = await createFixture('0017');
  try {
    assert.equal(supportsSchedulePublishSchemaV2(f.db), false); advance(f);
    f.db.exec('BEGIN'); const plan = prepareScheduleMaterializationV2(f.db, f.args, f.proof());
    assert.equal(plan.step, 'publish'); assert.equal(resolveScopedScheduleWriteStepV2(plan.decision, f.gateway), null);
    assert.throws(() => inspectScopedScheduleWriteSetV2(f.db, plan.decision, f.proof())); f.db.exec('ROLLBACK');
    assert.equal(f.step().step, 'publish');
    assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n, 3);
    assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_runtime_status').get().n, 1);
    f.db.exec('BEGIN'); assert.equal(auditCampaignQueueCounters(f.db), true); f.db.exec('ROLLBACK');
  } finally { f.close(); }
});

test('QA cancellation after a prepared publication revokes the decision without exposing staged jobs', async () => {
  const f = await createFixture();
  try {
    advance(f); f.db.exec('BEGIN');
    const plan = prepareScheduleMaterializationV2(f.db, f.args, f.proof()); f.db.exec('ROLLBACK');
    f.db.exec('BEGIN'); beginMainCheckpointV2Mutation(f.gateway, computeMainCheckpointV2Gateway(f.gateway).commitment);
    const intent = f.db.prepare('SELECT * FROM campaign_schedule_intents').get();
    const cancelled = operationalScheduleOperations.executeScheduleOperationInTransaction(operationalScheduleStore(f.db), { tenant: 'tenant', actor: 'actor', campaign: intent.campaign, operationId: '11111111-1111-4111-8111-111111111111', payload: { action: 'cancel', intentId: intent.id }, now: f.args.now + 1 });
    assert.equal(cancelled.state, 'completed');
    finishMainCheckpointV2Mutation(f.gateway); f.db.exec('COMMIT');
    f.db.exec('BEGIN');
    assert.throws(() => inspectScopedScheduleWriteSetV2(f.db, plan.decision, f.proof()), error => error.reason === 'cancelled');
    assert.throws(() => prepareScheduleMaterializationV2(f.db, f.args, f.proof()), error => error.reason === 'cancelled');
    f.db.exec('ROLLBACK');
    assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n, 0);
    assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n, 0);
  } finally { f.close(); }
});

test('QA supervisor closure during publication proof after reserve leaves every job staged', { skip: process.platform !== 'linux' }, async () => {
  const saved = Object.fromEntries(['NODE_ENV', 'POSTA_TEST_SLICE', 'AWS_LAMBDA_FUNCTION_NAME'].map(name => [name, process.env[name]]));
  const f = await createMainV3Fixture({ staging: true, compact: true, runtimeStatus: true, reviewedBatchSchema: true, contacts: 3 });
  let context, session, diagnostics; const original = DatabaseSync.prototype.prepare; let closed = false;
  const reserves = () => f.calls.filter(value => value === 'reserve').length;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true); diagnostics = createMainV3Diagnostics(context);
    const tick = () => executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config);
    for (const step of ['compact-start', 'compact-page', 'compact-activate', 'initial']) assert.equal((await tick()).value.step, step);
    DatabaseSync.prototype.prepare = function (sql) {
      if (!closed && reserves() === 5 && sql.includes('FROM main."campaign_revision_compact_state" WHERE')) {
        closed = true; closeOperationalSupervisorSession(session);
      }
      return original.call(this, sql);
    };
    await assert.rejects(tick()); DatabaseSync.prototype.prepare = original;
    assert.equal(closed, true); assert.equal(reserves(), 5);
    await assert.rejects(tick()); assert.equal(reserves(), 5);
    const db = new DatabaseSync(f.mainPath, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n, 0);
      assert.equal(db.prepare('SELECT count(*) n FROM campaign_runtime_status').get().n, 0);
      assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n, 0);
      assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE status='staged'").get().n, 3);
      assert.equal(db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses, 0);
      assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n, 4);
    } finally { db.close(); }
  } finally {
    DatabaseSync.prototype.prepare = original;
    if (diagnostics) closeProviderDiagnosticsChannel(diagnostics.channel);
    if (session) closeOperationalSupervisorSession(session);
    context?.close(); await f.close();
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

