import test from 'node:test';
import assert from 'node:assert/strict';
import { createAsyncReplayControl } from '../server/intake/async-replay-control.mjs';

test('replay waits for abandoned identity-lock work before releasing resources', async () => {
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let uncertain = false;
  const control = createAsyncReplayControl({
    mainDb: {}, spoolDb: {}, spoolStore: { markUncertain() { uncertain = true; } },
    mainTransactionRunner: () => {}, spoolTransactionRunner: () => {},
    withAsyncIdentityLock(_id, callback) { callback({ assertHeld: () => true }); return undefined; },
  });
  let settled = false;
  const operation = control.lock('id', async () => { entered(); await gate; return { status: 'applied' }; });
  operation.then(() => { settled = true; }, () => { settled = true; });
  await started;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(uncertain, true);
  assert.equal(settled, false);
  await assert.rejects(control.lock('id', async () => ({})), /unavailable/);
  release();
  await assert.rejects(operation, /reconciliation/);
});

test('replay rejects a substituted result from an identity lock', async () => {
  let uncertain = false;
  const control = createAsyncReplayControl({
    mainDb: {}, spoolDb: {}, spoolStore: { markUncertain() { uncertain = true; } },
    mainTransactionRunner: () => {}, spoolTransactionRunner: () => {},
    async withAsyncIdentityLock(_id, callback) {
      await callback({ assertHeld: () => true });
      return { status: 'applied' };
    },
  });
  await assert.rejects(control.lock('id', async () => ({ status: 'quarantine' })), /reconciliation/);
  assert.equal(uncertain, true);
});
