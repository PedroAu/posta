// Reconstruct closed admissions in a process with no HTTP listener, bearer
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
import { registerFixtureIngressGap, supervisorAllows } from './ingress-consent-supervisor.mjs';
import { createIngressMainExecutor } from './ingress-recovery-main-fixture.mjs';
import { privateIntakeFixture } from './private-intake-fixture.mjs';

assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.platform, 'linux');
const mode = process.argv[2];
assert.ok(['admit', 'apply', 'repeat', 'corrupt', 'foreign', 'read-prefix', 'restore-veto'].includes(mode));
const { root, evidencePin, noticePin, modes, failedNotice } = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(realpathSync(root.dir), root.dir);
assert.match(root.dir, /^\/tmp\/posta-503-[a-zA-Z0-9]+\/posta-async-coordinator-[a-zA-Z0-9]+$/);
assert.match(evidencePin, /^[a-f0-9]{64}$/);
assert.match(noticePin, /^[a-f0-9]{64}$/);
assert.ok(Array.isArray(modes) && modes.length > 0 && modes.length <= 2);
assert.ok(modes.every((mode) => mode === 'manual' || mode === 'one-click'));
const lock = createExperimentalCooperativeGlobalLock({ directory: root.dir });
let held, lookup, failed, deliveryId;
// This one-use local handle only selects the private lookup. Never treat a
// supplied token, pin or payload as an authenticated unsubscribe reference.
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
  if (!lookup || candidate !== lookup.handle) throw Error('foreign lookup');
  const { sequence } = lookup;
  lookup = undefined;
  held.assertHeld();
  assert.equal(supervisorAllows(root), false);
  try {
    const entry = recoverEvidence(root, evidencePin, noticePin, sequence, modes[sequence - 1]);
    if (deliveryId !== undefined) assert.equal(entry.deliveryId, deliveryId);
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
  if (mode === 'read-prefix') {
    // Control: the old proofs authenticate the local prefix, but this read-only
    // probe has no evidence that all ingress reached the ledger.
    await withGlobalLock(() => {
      held.assertHeld();
      assert.equal(supervisorAllows(root), false);
      const entry = recoverEvidence(root, evidencePin, noticePin, 1, modes[0]);
      assert.match(entry.deliveryId, /^[a-f0-9]{64}$/);
      assert.ok(entry.reference.length);
    });
    assert.equal(f.external.prepare('SELECT count(*) n FROM log').get().n, 0);
  } else if (mode === 'corrupt' || mode === 'foreign' || mode === 'restore-veto') {
    if (mode === 'restore-veto') {
      // The disposable parent observed the failed write independently of the
      // restored files. Record that known gap before attempting recovery.
      assert.deepEqual(failedNotice, {
        sequence: 2, mode: 'one-click', noticeError: 'ERR_SQLITE_ERROR', markerError: 'EACCES',
      });
      await withGlobalLock(() => {
        held.assertHeld();
        registerFixtureIngressGap(root);
        assert.equal(supervisorAllows(root), false);
      });
    }
    lookup = { handle: randomUUID(), sequence: 1 };
    const result = f.coordinator.submitUnsubscribe(mode === 'foreign' ? randomUUID() : lookup.handle);
    if (mode !== 'foreign') {
      await assert.rejects(result, (error) => error instanceof Error && error === failed);
      assert.equal(lookup, undefined);
    } else {
      await assert.rejects(result, /foreign lookup/);
      assert.ok(lookup);
    }
    assert.equal(f.spool.status().uncertain, true);
    assert.equal(f.external.prepare('SELECT count(*) n FROM log').get().n, 0);
  } else {
    // The first process admits only the first occurrence and dies before MAIN.
    // A fresh process reconciles both occurrences in their original order.
    const count = mode === 'admit' ? 1 : modes.length;
    for (let sequence = 1; sequence <= count; sequence++) {
      lookup = { handle: randomUUID(), sequence };
      assert.deepEqual(await f.coordinator.submitUnsubscribe(lookup.handle), {
        status: mode === 'admit' ? 'persisted' : 'duplicate',
        clean: false,
        httpAcknowledgementPermitted: false,
      });
      assert.equal(lookup, undefined);
    }
    // The private handle changes on restart. Only the authenticated delivery
    // identity is allowed into the existing spool's deduplication key.
    const { installationId, tenantId } = f.scope;
    const { key } = f.keyProvider.readById(installationId, 'dedup');
    const expected = createHmac('sha256', key)
      .update(frame(['posta/tenant-delivery/v2', installationId, tenantId, 'unsubscribe', deliveryId]))
      .digest();
    const read = new DatabaseSync(f.spoolPath, { readOnly: true });
    try {
      const [row, extra] = read.prepare('SELECT delivery FROM intake_spool_intents LIMIT 2').all();
      assert.ok(expected.equals(row.delivery));
      assert.equal(extra, undefined);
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
