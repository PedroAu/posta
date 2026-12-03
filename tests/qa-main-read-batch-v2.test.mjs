import assert from 'node:assert/strict';
import test from 'node:test';
import { createScheduleV2Fixture } from './helpers/schedule-materialization-v2-fixture.mjs';
import { withMainReadBatch, computeMainCheckpointV2Gateway, captureMainCheckpointV2ReadRoots,
  beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation, abortMainCheckpointV2Mutation } from '../server/intake/main-checkpoint-v2-gateway.mjs';

const text = value => ({ type: 'text', value: Buffer.from(value) });
function opened() {
  const f = createScheduleV2Fixture(2); f.db.exec('BEGIN');
  const root = computeMainCheckpointV2Gateway(f.gateway).commitment;
  const receipt = captureMainCheckpointV2ReadRoots(f.gateway, { expectedGlobalRoot: root });
  return { ...f, root, receipt, request: { kind: 'schedule-materialization', args: f.args },
    cleanup() { if (f.db.isTransaction) f.db.exec('ROLLBACK'); f.close(); } };
}

test('QA repeated batches preserve the same root and do not revive previously revoked readers', () => {
  const f = opened();
  try {
    const before = f.db.prepare('SELECT total_changes() n').get().n;
    const previous = withMainReadBatch(f.gateway, f.receipt, f.request);
    let checks = 0;
    const current = withMainReadBatch(f.gateway, f.receipt, { ...f.request, assertFence: () => {
      checks++;
      assert.throws(() => previous.read.one('read_intents_id_v1', [text(f.intent.id)]));
      return true;
    } });
    assert.ok(checks > 10);
    assert.equal(current.intent.id, previous.intent.id);
    assert.equal(current.roots, previous.roots);
    assert.equal(computeMainCheckpointV2Gateway(f.gateway).commitment, f.root);
    assert.equal(f.db.prepare('SELECT total_changes() n').get().n, before);
    assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n, 0);
    assert.throws(() => current.read.audit(f.intent.id));
    assert.throws(() => current.read.members(current.intent, undefined, 128));
  } finally { f.cleanup(); }
});

test('QA guard exceptions and invalid synchronous results clean up before a subsequent valid batch', () => {
  const f = opened();
  try {
    const guardError = new Error('qa operational fence unavailable');
    // biome-ignore lint/suspicious/noThenProperty: intentionally verify that an invalid thenable guard is rejected without invoking it.
    const thenable = { then() { throw new Error('must not be called'); } };
    for (const guard of [() => { throw guardError; }, () => false, () => 1, () => thenable, async () => true]) {
      assert.throws(() => withMainReadBatch(f.gateway, f.receipt, { ...f.request, assertFence: guard }));
      const current = withMainReadBatch(f.gateway, f.receipt, f.request);
      assert.equal(current.intent.id, f.intent.id);
      assert.equal(computeMainCheckpointV2Gateway(f.gateway).commitment, f.root);
      assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n, 0);
    }
    let entered = false;
    assert.throws(() => withMainReadBatch(f.gateway, f.receipt, { ...f.request, callback: () => { entered = true; } }));
    assert.equal(entered, false);
  } finally { f.cleanup(); }
});

test('QA nested dispatch cannot replace the active batch or finish or abort its surrounding empty mutation', () => {
  const f = opened();
  try {
    beginMainCheckpointV2Mutation(f.gateway, f.root);
    let checks = 0;
    const result = withMainReadBatch(f.gateway, f.receipt, { ...f.request, assertFence: () => {
      checks++;
      assert.throws(() => withMainReadBatch(f.gateway, f.receipt, f.request));
      assert.throws(() => beginMainCheckpointV2Mutation(f.gateway, f.root));
      assert.throws(() => finishMainCheckpointV2Mutation(f.gateway));
      assert.throws(() => abortMainCheckpointV2Mutation(f.gateway));
      return true;
    } });
    assert.ok(checks > 10); assert.equal(result.intent.id, f.intent.id);
    assert.equal(finishMainCheckpointV2Mutation(f.gateway).commitment, f.root);
    const next = withMainReadBatch(f.gateway, f.receipt, f.request);
    assert.equal(next.intent.id, f.intent.id);
  } finally { f.cleanup(); }
});
