import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createMainV3Fixture, createMainV3Supervisor, createMainV3Diagnostics } from './helpers/operational-main-v3-fixture.mjs';
import { executeOperationalScheduleTick, executeOperationalMainOperation } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { runOperationalCoordinatorRecovery } from '../server/intake/operational-coordinator-recovery.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';
import { closeProviderDiagnosticsChannel } from '../server/intake/operational-provider-diagnostics-channel.mjs';
import { createScheduleV2Fixture } from './helpers/schedule-materialization-v2-fixture.mjs';
import { stageScheduleBatch } from '../server/campaign-schedule-staging.mjs';
import { computeMainCheckpointV2Gateway, captureMainCheckpointV2ReadRoots, beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { prepareScheduleMaterializationV2, inspectScopedScheduleWriteSetV2, applyScheduleMaterializationV2 } from '../server/intake/schedule-materialization-v2.mjs';
const saved = Object.fromEntries(['NODE_ENV', 'POSTA_TEST_SLICE', 'AWS_LAMBDA_FUNCTION_NAME'].map(name => [name, process.env[name]]));
test.after(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
const count = (f, method) => f.calls.filter(value => value === method).length;
async function prepared() {
  const f = await createMainV3Fixture({ staging: true, compact: true, runtimeStatus: true, contacts: 1 });
  const state = { f, context: await f.load(), session: null, diagnostics: null, recovery: null };
  state.session = createMainV3Supervisor(state.context, 'normal', true);
  state.diagnostics = createMainV3Diagnostics(state.context);
  state.tick = () => executeOperationalScheduleTick(state.context, state.session, state.diagnostics.channel, state.diagnostics.config);
  state.close = async () => { closeProviderDiagnosticsChannel(state.diagnostics.channel); closeOperationalSupervisorSession(state.session); if (state.recovery) closeOperationalSupervisorSession(state.recovery); state.context?.close(); await f.close(); };
  try {
    for (const step of ['compact-start', 'compact-page', 'compact-activate', 'initial']) assert.equal((await state.tick()).value.step, step);
    closeOperationalSupervisorSession(state.session);
    state.session = createMainV3Supervisor(state.context, 'normal', false);
    await executeOperationalMainOperation(state.context, state.session, 'consent-grant', { contact: 'c', purpose: 'unrelated-purpose', actor: 'actor', evidence: 'synthetic ordinary dependency refresh' });
    closeOperationalSupervisorSession(state.session); state.session = createMainV3Supervisor(state.context, 'normal', true);
    for (const step of ['compact-start', 'compact-page', 'compact-activate']) assert.equal((await state.tick()).value.step, step);
    return state;
  } catch (error) { await state.close(); throw error; }
}

for (const lostStep of ['recertify', 'revalidate']) test(`QA certificate ${lostStep} is reproved after reserve and recovers uncertain confirmation once`, { skip: process.platform !== 'linux' }, async () => {
  const s = await prepared(), { f } = s;
  const original = DatabaseSync.prototype.prepare; const reads = []; let audits = 0;
  try {
    if (lostStep === 'revalidate') assert.equal((await s.tick()).value.step, 'recertify');
    const before = count(f, 'reserve'), confirmations = count(f, 'confirm');
    DatabaseSync.prototype.prepare = function(sql) {
      if (sql.includes('FROM main."campaign_schedule_validations" WHERE')) reads.push([count(f, 'reserve'), count(f, 'confirm')]);
      if (sql === 'PRAGMA main.integrity_check(1)') audits++;
      return original.call(this, sql);
    };
    f.holdConfirm(); await assert.rejects(s.tick());
    DatabaseSync.prototype.prepare = original;
    assert.ok(reads.some(([reserve, confirm]) => reserve === before && confirm === confirmations));
    assert.ok(reads.some(([reserve, confirm]) => reserve === before + 1 && confirm === confirmations));
    assert.equal(audits, 0);
    await assert.rejects(s.tick()); assert.equal(count(f, 'reserve'), before + 1);
    s.context = await f.load(); assert.equal(s.context.status().recoveryRequired, true);
    s.recovery = createMainV3Supervisor(s.context, 'recovery'); f.releaseConfirm();
    assert.equal((await runOperationalCoordinatorRecovery(s.context, s.recovery)).reconciled, true);
    assert.equal(count(f, 'reserve'), before + 1);
    s.context = await f.load(); assert.equal(s.context.status().recoveryRequired, false);
    closeOperationalSupervisorSession(s.session); closeProviderDiagnosticsChannel(s.diagnostics.channel);
    s.session = createMainV3Supervisor(s.context, 'normal', true); s.diagnostics = createMainV3Diagnostics(s.context);
    if (lostStep === 'recertify') assert.equal((await s.tick()).value.step, 'revalidate');
    DatabaseSync.prototype.prepare = function(sql) { if (sql === 'PRAGMA main.integrity_check(1)') audits++; return original.call(this, sql); };
    assert.equal((await s.tick()).value.step, 'publish'); DatabaseSync.prototype.prepare = original;
    assert.ok(audits >= 4, 'publication must retain full audit');
    const db = new DatabaseSync(f.mainPath, { readOnly: true });
    try {
      const cert = db.prepare('SELECT * FROM campaign_schedule_validations').get();
      assert.equal(cert.round, 1); assert.equal(cert.validated_count, 1); assert.equal(cert.state, 'active');
      assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_validations').get().n, 1);
      assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n, 1);
      assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n, 1);
      assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n, 11);
      assert.equal(count(f, 'reserve'), 11);
    } finally { db.close(); }
  } finally { DatabaseSync.prototype.prepare = original; await s.close(); }
});

test('QA supervisor revocation during certificate reproof aborts before local certificate mutation', { skip: process.platform !== 'linux' }, async () => {
  const s = await prepared(), { f } = s, original = DatabaseSync.prototype.prepare;
  let revoked = false;
  try {
    const before = count(f, 'reserve');
    DatabaseSync.prototype.prepare = function(sql) {
      if (!revoked && count(f, 'reserve') === before + 1 && sql.includes('FROM main."campaign_schedule_validations" WHERE')) {
        revoked = true; closeOperationalSupervisorSession(s.session);
      }
      return original.call(this, sql);
    };
    await assert.rejects(s.tick()); DatabaseSync.prototype.prepare = original;
    assert.equal(revoked, true); assert.equal(count(f, 'reserve'), before + 1);
    await assert.rejects(s.tick()); assert.equal(count(f, 'reserve'), before + 1);
    const db = new DatabaseSync(f.mainPath, { readOnly: true });
    try {
      const cert = db.prepare('SELECT round,state FROM campaign_schedule_validations').get();
      assert.equal(cert.round, 0); assert.equal(cert.state, 'active');
      assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n, 8);
      assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n, 0);
    } finally { db.close(); }
  } finally { DatabaseSync.prototype.prepare = original; await s.close(); }
});

test('QA original certify decision remains consumed after normal transaction rollback', () => {
  const f = createScheduleV2Fixture(1, { compact: true });
  const proof = () => ({ gateway: f.gateway, receipt: captureMainCheckpointV2ReadRoots(f.gateway, { expectedGlobalRoot: computeMainCheckpointV2Gateway(f.gateway).commitment }) });
  try {
    for (const step of ['compact-start', 'compact-page', 'compact-activate']) assert.equal(f.step().step, step);
    f.mutate(() => stageScheduleBatch(f.db, { ...f.args, expectedCursor: null, expectedCount: 0 }));
    f.db.exec('BEGIN'); const p = proof(), plan = prepareScheduleMaterializationV2(f.db, f.args, p);
    assert.equal(plan.step, 'certify'); assert.equal(inspectScopedScheduleWriteSetV2(f.db, plan.decision, p).step, 'certify');
    beginMainCheckpointV2Mutation(f.gateway, computeMainCheckpointV2Gateway(f.gateway).commitment);
    assert.equal(applyScheduleMaterializationV2(f.db, plan.decision, p).step, 'certify'); finishMainCheckpointV2Mutation(f.gateway);
    f.db.exec('ROLLBACK'); assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_validations').get().n, 0);
    f.db.exec('BEGIN'); assert.throws(() => inspectScopedScheduleWriteSetV2(f.db, plan.decision, proof())); assert.throws(() => applyScheduleMaterializationV2(f.db, plan.decision, proof())); f.db.exec('ROLLBACK');
    assert.equal(f.step().step, 'certify'); assert.equal(f.step().step, 'revalidate'); assert.equal(f.step().step, 'publish');
    assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_validations').get().n, 1);
  } finally { if (f.db.isTransaction) f.db.exec('ROLLBACK'); f.close(); }
});
