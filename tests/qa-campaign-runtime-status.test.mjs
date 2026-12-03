import assert from 'node:assert/strict';
import test from 'node:test';
import { createScheduleV2Fixture } from './helpers/schedule-materialization-v2-fixture.mjs';
import { effectiveCampaign, effectiveCampaignStatusSQL, saveCampaignRuntimeStatus } from '../server/campaign-runtime-status.mjs';
import { auditCampaignQueueCounters } from '../server/campaign-queue-counters.mjs';
import { cancelPublishedJobs } from '../server/published-job-visibility.mjs';
import { computeMainCheckpointV2Gateway, captureMainCheckpointV2ReadRoots, beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation, verifyMainCheckpointV2GatewayReadSet } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { prepareScheduleMaterializationV2, inspectScopedScheduleWriteSetV2, applyScheduleMaterializationV2 } from '../server/intake/schedule-materialization-v2.mjs';
import { canonicalRowV2 } from '../server/intake/authenticated-row-multiset-v2.mjs';

const fixture = count => createScheduleV2Fixture(count, { compact: true, runtimeStatus: true });
const scalar = (f, sql) => Object.values(f.db.prepare(sql).get())[0];
const editorial = f => JSON.parse(f.db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data);
const current = f => effectiveCampaign(f.db, 'tenant', 'campaign', editorial(f));
function until(f, step) { for (let n = 0; n < 12; n++) { const result = f.step(); if (result.step === step) return result; } assert.fail(step); }
function invisible(f) {
  assert.equal(scalar(f, 'SELECT count(*) FROM posta_visible_jobs'), 0);
  assert.equal(scalar(f, 'SELECT count(*) FROM campaign_runtime_status'), 0);
  assert.equal(scalar(f, 'SELECT pending_ses FROM campaign_queue_quota'), 0);
}

test('QA 0016 preserves absent/null fields and terminal campaign controls without editorial writes', () => {
  const f = fixture(2);
  try {
    const original = f.db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data;
    const legacy = { status: 'paused', nullable: null };
    assert.equal(effectiveCampaign(f.db, 'tenant', 'absent-campaign', legacy), legacy);
    until(f, 'initial'); invisible(f);
    assert.equal(f.step().step, 'publish');
    const inherited = effectiveCampaign(f.db, 'tenant', 'campaign', { ...editorial(f), pauseReason: 'historical', nullable: null });
    assert.equal(inherited.pauseReason, 'historical'); assert.equal(inherited.nullable, null); assert.equal(Object.hasOwn(inherited, 'error'), false);
    const queued = current(f);
    f.mutate(() => saveCampaignRuntimeStatus(f.db, 'tenant', 'campaign', queued, { ...queued, status: 'paused', pauseReason: null }));
    assert.equal(current(f).pauseReason, null);
    const worker = `SELECT count(*) FROM posta_visible_jobs j JOIN entities c ON c.id=j.campaign AND c.tenant=j.tenant WHERE j.status='queued' AND (${effectiveCampaignStatusSQL(f.db)})='queued'`;
    assert.equal(scalar(f, worker), 0); assert.equal(scalar(f, 'SELECT pending_ses FROM campaign_queue_quota'), 2);
    const paused = current(f);
    f.mutate(() => saveCampaignRuntimeStatus(f.db, 'tenant', 'campaign', paused, { ...paused, status: 'queued', pauseReason: '' }));
    assert.equal(scalar(f, worker), 2);
    const resumed = current(f);
    f.mutate(() => {
      assert.equal(cancelPublishedJobs(f.db, 'tenant', 'campaign').changes, 2);
      saveCampaignRuntimeStatus(f.db, 'tenant', 'campaign', resumed, { ...resumed, status: 'cancelled' });
    });
    assert.equal(scalar(f, worker), 0); assert.equal(scalar(f, 'SELECT pending_ses FROM campaign_queue_quota'), 0);
    assert.equal(scalar(f, "SELECT count(*) FROM posta_visible_jobs WHERE status='cancelled'"), 2);
    f.db.exec('BEGIN'); assert.equal(auditCampaignQueueCounters(f.db), true); f.db.exec('ROLLBACK');
    assert.equal(f.db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data, original);
    assert.throws(() => f.mutate(() => saveCampaignRuntimeStatus(f.db, 'tenant', 'campaign', current(f), { ...current(f), status: 'queued' })), /imutável/);
    assert.equal(current(f).status, 'cancelled');
  } finally { if (f.db.isTransaction) f.db.exec('ROLLBACK'); f.close(); }
});

test('QA 0016 quota is rechecked at publication and denial leaves prepared jobs private', () => {
  const f = fixture(2);
  try {
    until(f, 'initial'); invisible(f);
    f.args.remaining = 1;
    assert.throws(() => f.step(), error => error.reason === 'quota_unavailable'); invisible(f);
    assert.equal(scalar(f, 'SELECT count(*) FROM campaign_schedule_stage_scope'), 0);
    assert.equal(scalar(f, 'SELECT count(*) FROM campaign_schedule_publish_scope'), 0);
    f.args.remaining = 2;
    assert.equal(f.step().step, 'publish'); assert.equal(scalar(f, 'SELECT pending_ses FROM campaign_queue_quota'), 2);
    assert.equal(scalar(f, 'SELECT count(*) FROM campaign_schedule_materializations'), 1);
  } finally { f.close(); }
});

function checkCertificateStep(f, expectedStep) {
  f.db.exec('BEGIN');
  try {
    const root = computeMainCheckpointV2Gateway(f.gateway).commitment;
    const proof = { gateway: f.gateway, receipt: captureMainCheckpointV2ReadRoots(f.gateway, { expectedGlobalRoot: root }) };
    const plan = prepareScheduleMaterializationV2(f.db, f.args, proof);
    assert.equal(plan.step, expectedStep);
    const predicted = inspectScopedScheduleWriteSetV2(f.db, plan.decision, proof);
    beginMainCheckpointV2Mutation(f.gateway, root);
    assert.equal(applyScheduleMaterializationV2(f.db, plan.decision, proof).step, expectedStep);
    const row = f.db.prepare('SELECT * FROM campaign_schedule_validations').get();
    const columns = f.db.prepare('PRAGMA table_info(campaign_schedule_validations)').all();
    const actual = canonicalRowV2(columns.map(({ name }) => {
      const value = row[name];
      return value === null ? { type: 'null', value: null } : typeof value === 'string' ? { type: 'text', value: Buffer.from(value) } : { type: 'integer', value: Buffer.from(String(value)) };
    }));
    assert.deepEqual(predicted.changes.at(-1).row, actual);
    assert.equal(predicted.changes.length, 2);
    const next = finishMainCheckpointV2Mutation(f.gateway).commitment;
    assert.equal(verifyMainCheckpointV2GatewayReadSet(f.gateway).commitment, next);
    f.db.exec('COMMIT');
    return row;
  } catch (error) { if (f.db.isTransaction) f.db.exec('ROLLBACK'); throw error; }
}

test('QA 0016 certificate prediction agrees with committed row and full root after dependency refresh', () => {
  const f = fixture(2);
  try {
    until(f, 'initial'); invisible(f);
    f.mutate(() => f.db.exec("INSERT INTO tenants VALUES('other','Other',0,'{}')"));
    for (const step of ['compact-start', 'compact-page', 'compact-activate']) assert.equal(f.step().step, step);
    const recertified = checkCertificateStep(f, 'recertify');
    assert.equal(recertified.round, 1); assert.equal(recertified.validated_count, 0); assert.equal(recertified.cursor, null); invisible(f);
    const revalidated = checkCertificateStep(f, 'revalidate');
    assert.equal(revalidated.state, 'active'); assert.equal(revalidated.target_count, 2); assert.equal(revalidated.validated_count, 2); assert.equal(revalidated.cursor, null); invisible(f);
  } finally { if (f.db.isTransaction) f.db.exec('ROLLBACK'); f.close(); }
});
