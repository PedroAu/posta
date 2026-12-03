import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createScheduleV2Fixture } from './helpers/schedule-materialization-v2-fixture.mjs';
import { computeMainCheckpointV2Gateway, captureMainCheckpointV2ReadRoots, beginMainCheckpointV2Mutation,
  finishMainCheckpointV2Mutation } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { prepareScheduleMaterializationV2, applyScheduleMaterializationV2, inspectCompactScheduleWriteSetV2,
  assertCompactScheduleWriteCompletedV2 } from '../server/intake/schedule-materialization-v2.mjs';
import { createMainV3Fixture, createMainV3Supervisor, createMainV3Diagnostics } from './helpers/operational-main-v3-fixture.mjs';
import { executeOperationalScheduleTick } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { runOperationalCoordinatorRecovery } from '../server/intake/operational-coordinator-recovery.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';
import { closeProviderDiagnosticsChannel } from '../server/intake/operational-provider-diagnostics-channel.mjs';

const originalEnv = Object.fromEntries(['NODE_ENV', 'POSTA_TEST_SLICE', 'AWS_LAMBDA_FUNCTION_NAME'].map(key => [key, process.env[key]]));
test.after(() => { for (const [key, value] of Object.entries(originalEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
function proof(f) {
  return { gateway: f.gateway, receipt: captureMainCheckpointV2ReadRoots(f.gateway, { expectedGlobalRoot: computeMainCheckpointV2Gateway(f.gateway).commitment }) };
}

test('QA original compact decision is gateway-bound, cannot claim completion early and remains consumed after rollback', () => {
  const a = createScheduleV2Fixture(1, { compact: true }), b = createScheduleV2Fixture(1, { compact: true });
  try {
    a.db.exec('BEGIN'); b.db.exec('BEGIN');
    const pa = proof(a), pb = proof(b), plan = prepareScheduleMaterializationV2(a.db, a.args, pa);
    assert.equal(plan.step, 'compact-start');
    assert.throws(() => inspectCompactScheduleWriteSetV2(b.db, plan.decision, pb));
    assert.throws(() => applyScheduleMaterializationV2(b.db, plan.decision, pb));
    assert.throws(() => inspectCompactScheduleWriteSetV2(a.db, { ...plan.decision }, pa));
    assert.throws(() => assertCompactScheduleWriteCompletedV2(plan.decision, a.gateway, 'compact-start'));
    assert.equal(inspectCompactScheduleWriteSetV2(a.db, plan.decision, pa).step, 'compact-start');
    beginMainCheckpointV2Mutation(a.gateway, computeMainCheckpointV2Gateway(a.gateway).commitment);
    assert.equal(applyScheduleMaterializationV2(a.db, plan.decision, pa).step, 'compact-start');
    assert.equal(assertCompactScheduleWriteCompletedV2(plan.decision, a.gateway, 'compact-start'), true);
    assert.throws(() => assertCompactScheduleWriteCompletedV2(plan.decision, a.gateway, 'compact-page'));
    finishMainCheckpointV2Mutation(a.gateway);
    a.db.exec('ROLLBACK'); a.db.exec('BEGIN');
    assert.equal(a.db.prepare('SELECT count(*) n FROM campaign_revision_validations').get().n, 0);
    assert.throws(() => inspectCompactScheduleWriteSetV2(a.db, plan.decision, proof(a)));
    assert.throws(() => applyScheduleMaterializationV2(a.db, plan.decision, proof(a)));
    a.db.exec('ROLLBACK'); b.db.exec('ROLLBACK');
    assert.equal(a.step().step, 'compact-start');
    assert.equal(a.db.prepare('SELECT count(*) n FROM campaign_revision_validations').get().n, 1);
    assert.equal(b.db.prepare('SELECT count(*) n FROM campaign_revision_validations').get().n, 0);
  } finally {
    for (const f of [a, b]) { if (f.db.isTransaction) f.db.exec('ROLLBACK'); f.close(); }
  }
});

test('QA real compact executor repeats physical readset queries after reserve and before confirmation', { skip: process.platform !== 'linux' }, async () => {
  const f = await createMainV3Fixture({ staging: true, compact: true, contacts: 1 });
  let context, session, diagnostics;
  const original = DatabaseSync.prototype.prepare, observed = [];
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true); diagnostics = createMainV3Diagnostics(context);
    DatabaseSync.prototype.prepare = function(sql) {
      if (sql.includes('FROM main."campaign_revision_compact" WHERE')) observed.push({ reserves: f.calls.filter(call => call === 'reserve').length, confirms: f.calls.filter(call => call === 'confirm').length });
      return original.call(this, sql);
    };
    assert.equal((await executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config)).value.step, 'compact-start');
    assert.ok(observed.some(value => value.reserves === 0 && value.confirms === 0));
    assert.ok(observed.some(value => value.reserves === 1 && value.confirms === 0));
    assert.equal(context.status().headPosition, '1');
    assert.equal(f.calls.filter(call => call === 'reserve').length, 1);
  } finally {
    DatabaseSync.prototype.prepare = original;
    if (diagnostics) closeProviderDiagnosticsChannel(diagnostics.channel);
    if (session) closeOperationalSupervisorSession(session);
    context?.close(); await f.close();
  }
});

for (const lostStep of ['compact-start', 'compact-page']) test(`QA ${lostStep} uncertain confirmation revokes old context and recovers one history`, { skip: process.platform !== 'linux' }, async () => {
  const f = await createMainV3Fixture({ staging: true, compact: true, contacts: 1 });
  let context, session, diagnostics, recovery;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true); diagnostics = createMainV3Diagnostics(context);
    if (lostStep === 'compact-page') assert.equal((await executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config)).value.step, 'compact-start');
    f.holdConfirm();
    await assert.rejects(executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config));
    const reserves = f.calls.filter(call => call === 'reserve').length;
    await assert.rejects(executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config));
    assert.equal(f.calls.filter(call => call === 'reserve').length, reserves);
    context = await f.load(); assert.equal(context.status().recoveryRequired, true);
    recovery = createMainV3Supervisor(context, 'recovery'); f.releaseConfirm();
    assert.equal((await runOperationalCoordinatorRecovery(context, recovery)).reconciled, true);
    assert.equal(f.calls.filter(call => call === 'reserve').length, reserves);
    context = await f.load(); assert.equal(context.status().recoveryRequired, false);
    closeOperationalSupervisorSession(session); closeProviderDiagnosticsChannel(diagnostics.channel);
    session = createMainV3Supervisor(context, 'normal', true); diagnostics = createMainV3Diagnostics(context);
    const next = await executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config);
    assert.equal(next.value.step, lostStep === 'compact-start' ? 'compact-page' : 'compact-activate');
    const db = new DatabaseSync(f.mainPath, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT count(*) n FROM campaign_revision_validations').get().n, 1);
      assert.equal(db.prepare('SELECT count(*) n FROM campaign_revision_validation_pages').get().n, 2);
      assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n, 0);
      assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n, reserves + 1);
    } finally { db.close(); }
  } finally {
    if (diagnostics) closeProviderDiagnosticsChannel(diagnostics.channel);
    if (session) closeOperationalSupervisorSession(session);
    if (recovery) closeOperationalSupervisorSession(recovery);
    context?.close(); await f.close();
  }
});
