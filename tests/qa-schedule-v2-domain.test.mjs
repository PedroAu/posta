import assert from 'node:assert/strict';
import test from 'node:test';
import { createScheduleV2Fixture } from './helpers/schedule-materialization-v2-fixture.mjs';
import { auditCampaignQueueCounters } from '../server/campaign-queue-counters.mjs';
import { computeMainCheckpointV2Gateway, captureMainCheckpointV2ReadRoots } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { prepareScheduleMaterializationV2, applyScheduleMaterializationV2 } from '../server/intake/schedule-materialization-v2.mjs';
import { stageScheduleBatch, publishScheduleStage } from '../server/campaign-schedule-staging.mjs';

function visible(f) { return f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n; }
function quota(f) { return f.db.prepare("SELECT pending_ses FROM campaign_queue_quota WHERE scope='global'").get().pending_ses; }
function audit(f) { f.db.exec('BEGIN'); try { assert.equal(auditCampaignQueueCounters(f.db), true); } finally { f.db.exec('ROLLBACK'); } }

test('QA certified stage refuses foreign tenant, generation, owner, exhausted quota and premature publication', () => {
  const f = createScheduleV2Fixture(3);
  try {
    assert.equal(f.step().step, 'initial');
    const cases = [ ['tenant', 'other'], ['generationId', 'other'], ['installationId', 'other'], ['ownerEmail', 'other@example.invalid'], ['remaining', 2], ['ready', false], ['sendEnabled', false] ];
    for (const [field, value] of cases) {
      const old = f.args[field]; f.args[field] = value;
      assert.throws(() => f.step(), undefined, field);
      f.args[field] = old;
      assert.equal(visible(f), 0); assert.equal(quota(f), 0);
    }
    assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n, 0);
    assert.equal(f.step().step, 'publish');
    assert.equal(visible(f), 3); assert.equal(quota(f), 3); audit(f);
  } finally { f.close(); }
});

test('QA owner/demo changes after preparation cannot publish cached validation', () => {
  for (const change of ["UPDATE users SET email='other@example.invalid' WHERE id='actor'", "UPDATE tenants SET demo=1 WHERE id='tenant'"]) {
    const f = createScheduleV2Fixture(2);
    try {
      f.step(); f.mutate(() => f.db.exec(change));
      assert.throws(() => f.step(), error => error.reason === 'actor_unavailable');
      assert.equal(visible(f), 0); assert.equal(quota(f), 0); audit(f);
    } finally { f.close(); }
  }
});

test('QA staged status drift refuses publication and published status changes keep quota exact', () => {
  const blocked = createScheduleV2Fixture(2);
  try {
    blocked.step();
    blocked.mutate(() => blocked.db.exec("UPDATE jobs SET status='paused' WHERE id=(SELECT id FROM jobs LIMIT 1)"));
    assert.throws(() => blocked.step(), error => error.reason === 'stage_inconsistent');
    assert.equal(visible(blocked), 0); assert.equal(quota(blocked), 0); audit(blocked);
  } finally { blocked.close(); }
  const f = createScheduleV2Fixture(2);
  try {
    f.step(); f.step(); assert.equal(quota(f), 2);
    f.mutate(() => f.db.exec("UPDATE jobs SET status='processing' WHERE id=(SELECT id FROM jobs ORDER BY id LIMIT 1)"));
    assert.equal(quota(f), 2); audit(f);
    f.mutate(() => f.db.exec("UPDATE jobs SET status='accepted' WHERE status='processing'"));
    assert.equal(quota(f), 1); audit(f);
    f.mutate(() => f.db.exec("UPDATE jobs SET status='paused' WHERE status='staged'"));
    assert.equal(quota(f), 0); audit(f);
    f.mutate(() => f.db.exec("UPDATE jobs SET status='queued' WHERE status='paused'"));
    assert.equal(quota(f), 1); audit(f);
    assert.throws(() => f.step(), error => ['campaign_changed', 'already_materialized'].includes(error.reason));
    assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n, 1);
  } finally { f.close(); }
});

test('QA cancellation after preparation leaves jobs private and does not consume queue quota', () => {
  const f = createScheduleV2Fixture(2);
  try {
    f.step();
    const campaign = f.db.prepare('SELECT campaign FROM campaign_schedule_intents WHERE id=?').get(f.intent.id).campaign;
    f.mutate(() => f.db.prepare('INSERT INTO campaign_schedule_audit VALUES(?,?,?,?,?,?,?)').run(
      'qa-cancel', f.intent.id, 'tenant', campaign, 'actor', 'cancel', new Date(f.args.now).toISOString()));
    assert.throws(() => f.step(), error => error.reason === 'cancelled');
    assert.equal(visible(f), 0); assert.equal(quota(f), 0); audit(f);
    assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n, 0);
  } finally { f.close(); }
});

test('QA a decision prepared before dependency change cannot reuse a fresh receipt to commit', () => {
  const f = createScheduleV2Fixture(1);
  try {
    f.db.exec('BEGIN');
    const receipt = captureMainCheckpointV2ReadRoots(f.gateway, { expectedGlobalRoot: computeMainCheckpointV2Gateway(f.gateway).commitment });
    const plan = prepareScheduleMaterializationV2(f.db, f.args, { gateway: f.gateway, receipt });
    f.db.exec('ROLLBACK');
    f.mutate(() => f.db.exec("INSERT INTO tenants VALUES('concurrent','Concurrent',0,'{}')"));
    f.db.exec('BEGIN');
    const current = captureMainCheckpointV2ReadRoots(f.gateway, { expectedGlobalRoot: computeMainCheckpointV2Gateway(f.gateway).commitment });
    assert.throws(() => applyScheduleMaterializationV2(f.db, plan.decision, { gateway: f.gateway, receipt: current }), error => error.reason === 'decision_changed');
    f.db.exec('ROLLBACK');
    assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n, 0);
    assert.equal(f.step().step, 'initial');
    assert.equal(visible(f), 0);
  } finally { if (f.db.isTransaction) f.db.exec('ROLLBACK'); f.close(); }
});

test('QA historical staging gets a certificate and complete revalidation; existing publication stays visible', () => {
  for (const published of [false, true]) {
    const f = createScheduleV2Fixture(2);
    try {
      f.mutate(() => {
        stageScheduleBatch(f.db, { ...f.args, expectedCount: 0, expectedCursor: null });
        if (published) publishScheduleStage(f.db, f.args);
      });
      assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_validations').get().n, 0);
      if (published) {
        assert.throws(() => f.step(), error => ['campaign_changed', 'already_materialized'].includes(error.reason));
      } else {
        assert.equal(visible(f), 0);
        assert.equal(f.step().step, 'certify'); assert.equal(visible(f), 0);
        assert.equal(f.step().step, 'revalidate'); assert.equal(visible(f), 0);
        assert.equal(f.step().step, 'publish');
      }
      assert.equal(visible(f), 2); assert.equal(quota(f), 2); audit(f);
      assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n, 1);
    } finally { f.close(); }
  }
});

test('QA 129 recipients remain private through complete revalidation across a short final page', () => {
  const f = createScheduleV2Fixture(129);
  try {
    assert.equal(f.step().step, 'initial');
    assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n, 128);
    assert.equal(visible(f), 0);
    assert.equal(f.step().step, 'batch');
    assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n, 129);
    f.mutate(() => f.db.exec("INSERT INTO tenants VALUES('unrelated-tenant','Other',0,'{}')"));
    assert.equal(f.step().step, 'recertify');
    const first = f.step();
    assert.equal(first.step, 'revalidate'); assert.equal(first.validated, 128);
    assert.equal(first.validationState, 'validating'); assert.equal(visible(f), 0);
    const final = f.step();
    assert.equal(final.step, 'revalidate'); assert.equal(final.validated, 129);
    assert.equal(final.validationState, 'active'); assert.equal(visible(f), 0);
    assert.equal(f.step().step, 'publish'); assert.equal(visible(f), 129); assert.equal(quota(f), 129); audit(f);
  } finally { f.close(); }
});
