import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createMainV3Fixture, createMainV3Supervisor } from './helpers/operational-main-v3-fixture.mjs';
import { executeOperationalPublicTokenLookupCandidateFixture as lookup, inspectOperationalPublicTokenLookupRecoveryLatchFixture as latch } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';

const enabled = process.platform === 'linux';
const options = { staging: true, compact: true, runtimeStatus: true, reviewedBatchSchema: true, queueControls: true, revisionIdentity: true, contacts: 1 };
const request = () => ({ operation: 'intake.unsubscribe.inspect', operationId: randomUUID(), session: '', payload: { token: 'absent' } });

test('A1 direct observeHead rejection latches even while the branded client remains valid', { skip: !enabled }, async () => {
  let hold = false, entered, release, context, session, pending;
  const reached = new Promise(resolve => { entered = resolve; });
  const proceed = new Promise(resolve => { release = resolve; });
  const f = await createMainV3Fixture({ ...options, beforeObserveHead() { if (hold) { entered(); return proceed; } } });
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    const db = new DatabaseSync(f.mainPath, { readOnly: true });
    let head;
    try { head = db.prepare('SELECT version,position,commitment FROM posta_freshness_head').get(); } finally { db.close(); }
    hold = true;
    // Deliberate fixture-only contention on the original branded client. Its
    // busy check rejects before the transport catch, exercising the candidate's
    // own catch branch without returning UNKNOWN or invalidating bindings.
    pending = f.client.observeHead({ expectedVersion: head.version, previousPosition: head.position, previousCommitment: head.commitment });
    await reached;
    const calls = f.calls.length;
    await assert.rejects(lookup(context, session, request()), error => error.status === 503);
    assert.equal(latch(context), true);
    assert.equal(f.calls.length, calls);
    release();
    const remote = await pending;
    assert.equal(remote.remoteState, 'CONFIRMED');
    assert.equal(context.status().mainDatabaseAvailable, true, 'original client remains valid');
    await assert.rejects(lookup(context, session, request()), error => error.status === 503);
    assert.equal(f.calls.length, calls, 'latched context never observes again');
  } finally {
    release(); if (pending) await pending;
    if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close();
  }
});

test('A1 confirmed response still requires live FD6 before any target0018 result', { skip: !enabled }, async () => {
  let revoke = false, context, session;
  const f = await createMainV3Fixture({ ...options, beforeObserveHead() { if (revoke) closeOperationalSupervisorSession(session); } });
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    assert.equal(latch(context), false);
    revoke = true;
    await assert.rejects(lookup(context, session, request()), error => error.status === 503);
    assert.equal(latch(context), false, 'FD6 revocation is not a fabricated uncertain authority result');
    assert.equal(f.calls.filter(method => method === 'reserve').length, 0);
  } finally { if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('A1 latch observer is boolean-only and refuses cloned, closed and non-test contexts', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options); let context;
  try {
    context = await f.load();
    assert.equal(latch(context), false); assert.throws(() => latch({ ...context }));
    for (const [name, value] of [['NODE_ENV', 'production'], ['POSTA_TEST_SLICE', '0'], ['AWS_LAMBDA_FUNCTION_NAME', 'unavailable']]) {
      const previous = process.env[name];
      try { process.env[name] = value; assert.throws(() => latch(context)); }
      finally { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; }
    }
    context.close(); assert.throws(() => latch(context)); context = undefined;
  } finally { context?.close(); await f.close(); }
});
