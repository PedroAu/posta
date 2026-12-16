// Reconstruct one closed admission in a process with no HTTP listener, bearer
// or URL. Only the original cooperative lock can enter the private resolver.
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { frame } from '../../server/intake/envelope.mjs';
import { createExperimentalCooperativeGlobalLock } from '../../server/intake/cooperative-global-lock.mjs';
import {
  bindPrivateIntakeSendFence,
  createBoundPrivateAsyncRecovery,
} from '../../server/intake/private-async-spool.mjs';
import { recoverEvidence } from './ingress-503-evidence.mjs';
import { supervisorAllows } from './ingress-consent-supervisor.mjs';
import { createIngressMainExecutor } from './ingress-recovery-main-fixture.mjs';
import { privateIntakeFixture } from './private-intake-fixture.mjs';

assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.platform, 'linux');
const mode = process.argv[2];
assert.ok(['admit', 'apply', 'repeat', 'corrupt', 'foreign'].includes(mode));
const { root, evidencePin } = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(realpathSync(root.dir), root.dir);
assert.match(root.dir, /^\/tmp\/posta-503-[a-zA-Z0-9]+\/posta-async-coordinator-[a-zA-Z0-9]+$/);
assert.match(evidencePin, /^[a-f0-9]{64}$/);
const lock = createExperimentalCooperativeGlobalLock({ directory: root.dir });
let held, failed, deliveryId;
// This one-use local handle only selects the private lookup. Never treat a
// supplied token, pin or payload as an authenticated unsubscribe reference.
let handle = randomUUID();
const withGlobalLock = (fn) =>
  lock.withGlobalLock(async (capability) => {
    held = capability;
    try {
      return await fn(capability);
    } finally {
      held = undefined;
    }
  });
function resolveToken(candidate) {
  if (!handle || candidate !== handle) throw Error('foreign lookup');
  handle = undefined;
  held.assertHeld();
  assert.equal(supervisorAllows(root), false);
  try {
    const entry = recoverEvidence(root, evidencePin);
    deliveryId = entry.deliveryId;
    return entry;
  } catch (error) {
    failed = error;
    throw error;
  } finally {
    held.assertHeld();
  }
}
const f = privateIntakeFixture({ ordered: true, withGlobalLock, resolveToken }, root);
try {
  const result = f.coordinator.submitUnsubscribe(mode === 'foreign' ? randomUUID() : handle);
  if (mode === 'corrupt' || mode === 'foreign') {
    if (mode === 'corrupt') {
      await assert.rejects(result, (error) => error instanceof Error && error === failed);
      assert.equal(handle, undefined);
    } else {
      await assert.rejects(result, /foreign lookup/);
      assert.ok(handle);
    }
    assert.equal(f.spool.status().uncertain, true);
    assert.equal(f.external.prepare('SELECT count(*) n FROM log').get().n, 0);
  } else {
    assert.deepEqual(await result, {
      status: mode === 'admit' ? 'persisted' : 'duplicate',
      clean: false,
      httpAcknowledgementPermitted: false,
    });
    assert.equal(handle, undefined);
    // The private handle changes on restart. Only the authenticated delivery
    // identity is allowed into the existing spool's deduplication key.
    const { installationId, tenantId } = f.scope;
    const { key } = f.keyProvider.readById(installationId, 'dedup');
    const expected = createHmac('sha256', key)
      .update(frame(['posta/tenant-delivery/v2', installationId, tenantId, 'unsubscribe', deliveryId]))
      .digest();
    const read = new DatabaseSync(f.spoolPath, { readOnly: true });
    try {
      const row = read.prepare('SELECT delivery FROM intake_spool_intents').get();
      assert.ok(expected.equals(row.delivery));
    } finally {
      read.close();
    }
    if (mode === 'admit') process.kill(process.pid, 'SIGKILL');
    const db = new DatabaseSync(join(root.dir, 'main.sqlite'));
    const executor = createIngressMainExecutor(db, f, root.mainGenesis);
    try {
      const gate = bindPrivateIntakeSendFence(f.spool, f.scope, withGlobalLock);
      const recovery = createBoundPrivateAsyncRecovery({
        spool: f.spool,
        mainDb: db,
        getMainRunner: () => executor.run,
        policy: { allowCurrent: true, allowHistorical: false },
        verifySns: async () => assert.fail('unexpected SNS'),
        batchSize: 1,
      });
      const count = mode === 'apply' ? 1 : 0;
      assert.deepEqual(await recovery.drain(), {
        examined: count,
        applied: count,
        quarantined: 0,
        remaining: false,
        clean: false,
        httpAcknowledgementPermitted: false,
      });
      const allowed = await gate.withSendFence((capability) => {
        gate.assertActive(capability);
        return supervisorAllows(root);
      }, f.scope.tenantId);
      assert.equal(allowed, false);
      await recovery.close();
    } finally {
      executor.close();
      db.close();
    }
  }
} finally {
  await f.close();
  await lock.close();
}
