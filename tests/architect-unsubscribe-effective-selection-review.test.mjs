import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createMainV3Fixture, createMainV3Supervisor } from './helpers/operational-main-v3-fixture.mjs';
import { executeOperationalPublicTokenLookup as lookup, inspectOperationalPublicTokenLookupRecoveryLatchFixture as latch } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';

const enabled = process.platform === 'linux';
const options = revisionIdentity => ({ staging: true, compact: true, runtimeStatus: true, reviewedBatchSchema: true, queueControls: true, revisionIdentity, contacts: 1 });
const request = () => ({ operation: 'intake.unsubscribe.inspect', operationId: randomUUID(), session: '', payload: { token: 'absent-private-token' } });
const observations = f => f.calls.filter(method => method === 'observeHead').length;
const refused = error => error.status === 503 && !String(error).includes('absent-private-token');

async function opened(f) {
  const context = await f.load(), session = createMainV3Supervisor(context, 'normal', true);
  return { context, session, async close() { closeOperationalSupervisorSession(session); context.close(); await f.close(); } };
}

test('selected lookup refuses copied contexts and an FD6 session of another genuine context before observation', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options(true)), other = await createMainV3Fixture(options(true));
  const a = await opened(f), b = await opened(other);
  try {
    const before = observations(f);
    await assert.rejects(lookup({ ...a.context }, a.session, request()), refused);
    await assert.rejects(lookup(a.context, b.session, request()), refused);
    assert.equal(observations(f), before);
    assert.deepEqual(await lookup(a.context, a.session, request()), { found: false });
  } finally { await a.close(); await b.close(); }
});

test('selected source0017 audits unrelated bytes before contacting authority', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options(false)), a = await opened(f);
  try {
    const db = new DatabaseSync(f.mainPath);
    try {
      const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='entities'").all();
      for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
      db.exec("UPDATE entities SET data=data||' ' WHERE id='campaign'");
      for (const trigger of triggers) db.exec(trigger.sql);
    } finally { db.close(); }
    const before = observations(f);
    await assert.rejects(lookup(a.context, a.session, request()), refused);
    assert.equal(observations(f), before);
    assert.equal(f.calls.filter(method => method === 'reserve').length, 0);
  } finally { await a.close(); }
});

test('selected transport exception with simultaneous FD6 revocation latches recovery before fence', { skip: !enabled }, async () => {
  let session, armed = false;
  const f = await createMainV3Fixture({ ...options(true), beforeObserveHead() {
    if (!armed) return;
    closeOperationalSupervisorSession(session);
    throw new Error('private provider diagnostic must not escape');
  } });
  const a = await opened(f); session = a.session; armed = true;
  try {
    await assert.rejects(lookup(a.context, session, request()), error => refused(error) && !String(error).includes('private provider'));
    assert.equal(latch(a.context), true);
    const before = observations(f);
    await assert.rejects(lookup(a.context, session, request()), refused);
    assert.equal(observations(f), before);
  } finally { await a.close(); }
});

test('selected lookup holds domain exclusion but no SQLite transaction across authority await', { skip: !enabled }, async () => {
  let signalEntered, release;
  const entered = new Promise(resolve => { signalEntered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  let f, armed = false, hookError;
  f = await createMainV3Fixture({ ...options(true), async beforeObserveHead() {
    if (!armed) return;
    const db = new DatabaseSync(f.mainPath);
    try {
      assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
      // In this DELETE-journal fixture EXCLUSIVE cannot coexist with a read
      // transaction. BEGIN IMMEDIATE alone would not establish that property.
      db.exec('PRAGMA busy_timeout=0');
      db.exec('BEGIN EXCLUSIVE'); db.exec('ROLLBACK');
    } catch (error) { hookError = error; signalEntered(); throw error; } finally { db.close(); }
    signalEntered(); await held;
  } });
  const a = await opened(f); armed = true; let first;
  try {
    first = lookup(a.context, a.session, request());
    await entered;
    const before = observations(f);
    await assert.rejects(lookup(a.context, a.session, request()), refused);
    assert.equal(observations(f), before);
    release();
    let result;
    try { result = await first; } catch (error) { throw hookError ?? error; }
    assert.deepEqual(result, { found: false });
    assert.equal(latch(a.context), false);
    assert.equal(f.calls.filter(method => method === 'reserve').length, 0);
  } finally { release(); if (first) await first.catch(() => {}); await a.close(); }
});
