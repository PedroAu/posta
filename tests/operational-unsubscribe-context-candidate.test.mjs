import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createMainV3Fixture, createMainV3Supervisor, createMainV3Diagnostics } from './helpers/operational-main-v3-fixture.mjs';
import { executeOperationalPublicTokenLookupCandidateFixture, inspectOperationalPublicTokenLookupRecoveryLatchFixture, executeOperationalScheduleTick } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';
import { closeProviderDiagnosticsChannel } from '../server/intake/operational-provider-diagnostics-channel.mjs';
import { runOperationalDomainRequestLoop } from '../server/intake/operational-domain-channel.mjs';
import { createOperationalApplication } from '../server/operational-application.mjs';
import { domainChannelPair } from './helpers/domain-channel-pair.mjs';

const enabled = process.platform === 'linux';
const request = token => ({ operation: 'intake.unsubscribe.inspect', operationId: randomUUID(), session: '', payload: { token } });
const options = revisionIdentity => ({ staging: true, compact: true, runtimeStatus: true,
  reviewedBatchSchema: true, queueControls: true, revisionIdentity, contacts: 1 });

test('candidate uses target0018 context and keeps the public executor on its historical path', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options(true)); let context, session;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    const before = f.calls.filter(method => method === 'observeHead').length;
    assert.deepEqual(await executeOperationalPublicTokenLookupCandidateFixture(context, session, request('absent-token')), { found: false });
    assert.equal(f.calls.filter(method => method === 'observeHead').length, before + 1);
    assert.equal(context.status().recoveryRequired, false);
    await assert.rejects(executeOperationalPublicTokenLookupCandidateFixture(context, session,
      { ...request('absent-token'), session: 'unexpected' }), error => error.status === 400);
  } finally { if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('UNKNOWN observeHead makes the candidate unavailable and blocks another lookup', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options(true)); let context, session;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    f.forceUnknownObserveHead();
    await assert.rejects(executeOperationalPublicTokenLookupCandidateFixture(context, session, request('absent-token')), error => error.status === 503);
    assert.equal(inspectOperationalPublicTokenLookupRecoveryLatchFixture(context), true);
    const observations = f.calls.filter(method => method === 'observeHead').length;
    await assert.rejects(executeOperationalPublicTokenLookupCandidateFixture(context, session, request('absent-token')), error => error.status === 503);
    assert.equal(f.calls.filter(method => method === 'observeHead').length, observations);
  } finally { if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('transport failure marks recovery latch before a broken-client fence can throw', { skip: !enabled }, async () => {
  let breakTransport = false;
  const f = await createMainV3Fixture({ ...options(true), beforeObserveHead() {
    if (breakTransport) throw new Error('synthetic transport interruption');
  } });
  let context, session;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    assert.equal(inspectOperationalPublicTokenLookupRecoveryLatchFixture(context), false);
    breakTransport = true;
    await assert.rejects(executeOperationalPublicTokenLookupCandidateFixture(context, session, request('absent-token')), error => error.status === 503);
    assert.equal(inspectOperationalPublicTokenLookupRecoveryLatchFixture(context), true);
    const observations = f.calls.filter(method => method === 'observeHead').length;
    await assert.rejects(executeOperationalPublicTokenLookupCandidateFixture(context, session, request('absent-token')), error => error.status === 503);
    assert.equal(f.calls.filter(method => method === 'observeHead').length, observations);
  } finally { if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('candidate preserves source0017 fallback and rejects a revoked FD6 session', { skip: !enabled }, async () => {
  let revoke = false, session;
  const f = await createMainV3Fixture({ ...options(false), beforeObserveHead() { if (revoke) closeOperationalSupervisorSession(session); } });
  let context;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    assert.deepEqual(await executeOperationalPublicTokenLookupCandidateFixture(context, session, request('absent-token')), { found: false });
    revoke = true;
    await assert.rejects(executeOperationalPublicTokenLookupCandidateFixture(context, session, request('absent-token')), error => error.status === 503);
  } finally { if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('source0017 fallback repeats its full audit after observeHead', { skip: !enabled }, async () => {
  let tamper = false, f;
  f = await createMainV3Fixture({ ...options(false), beforeObserveHead() {
    if (!tamper) return;
    const db = new DatabaseSync(f.mainPath);
    try {
      const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='entities'").all();
      for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
      db.exec("UPDATE entities SET data=data||' ' WHERE id='campaign'");
      for (const trigger of triggers) db.exec(trigger.sql);
    } finally { db.close(); }
  } });
  let context, session;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    assert.deepEqual(await executeOperationalPublicTokenLookupCandidateFixture(context, session, request('absent-token')), { found: false });
    tamper = true;
    await assert.rejects(executeOperationalPublicTokenLookupCandidateFixture(context, session, request('absent-token')), error => error.status === 503);
  } finally { if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('target0018 candidate fails closed on schema drift without source fallback', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options(true)); let context, session;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    const db = new DatabaseSync(f.mainPath);
    try { db.exec('CREATE INDEX unexpected_token_index ON jobs(token)'); } finally { db.close(); }
    await assert.rejects(executeOperationalPublicTokenLookupCandidateFixture(context, session, request('absent-token')), error => error.status === 503);
  } finally { if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('target0018 reproof rejects a changed token row after observeHead', { skip: !enabled }, async () => {
  let tamper = false, f;
  f = await createMainV3Fixture({ ...options(true), beforeObserveHead() {
    if (!tamper) return;
    const db = new DatabaseSync(f.mainPath);
    try {
      const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='jobs'").all();
      for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
      db.exec("UPDATE jobs SET html='<p>changed after proof</p>' WHERE id=(SELECT id FROM jobs LIMIT 1)");
      for (const trigger of triggers) db.exec(trigger.sql);
    } finally { db.close(); }
  } });
  let context, session, diagnostics;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    diagnostics = createMainV3Diagnostics(context);
    for (const step of ['compact-start', 'compact-page', 'compact-activate', 'initial', 'publish'])
      assert.equal((await executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config)).value.step, step);
    const db = new DatabaseSync(f.mainPath, { readOnly: true });
    let token;
    try { token = db.prepare('SELECT token FROM jobs').get().token; } finally { db.close(); }
    tamper = true;
    await assert.rejects(executeOperationalPublicTokenLookupCandidateFixture(context, session, request(token)), error => error.status === 503);
  } finally {
    if (diagnostics) closeProviderDiagnosticsChannel(diagnostics.channel);
    if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close();
  }
});

test('domainBusy refuses a concurrent candidate while observeHead is pending', { skip: !enabled }, async () => {
  let pause = false, entered, release;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  const releasePromise = new Promise(resolve => { release = resolve; });
  const f = await createMainV3Fixture({ ...options(true), beforeObserveHead() { if (pause) { entered(); return releasePromise; } } });
  let context, session;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    pause = true;
    const first = executeOperationalPublicTokenLookupCandidateFixture(context, session, request('absent-token'));
    await enteredPromise;
    await assert.rejects(executeOperationalPublicTokenLookupCandidateFixture(context, session, request('absent-token')), error => error.status === 503);
    release();
    assert.deepEqual(await first, { found: false });
  } finally { release(); if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('candidate crosses FD7 as found only and maps revoked lookup to HTTP 503', { skip: !enabled }, async () => {
  let revoke = false, session;
  const f = await createMainV3Fixture({ ...options(true), beforeObserveHead() { if (revoke) closeOperationalSupervisorSession(session); } });
  let context, diagnostics, pair, server, loop;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    diagnostics = createMainV3Diagnostics(context);
    for (const step of ['compact-start', 'compact-page', 'compact-activate', 'initial', 'publish'])
      assert.equal((await executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config)).value.step, step);
    pair = domainChannelPair();
    loop = runOperationalDomainRequestLoop(pair.coordinator, input => executeOperationalPublicTokenLookupCandidateFixture(context, session, input)).catch(() => {});
    server = createOperationalApplication({ channel: pair.application, appUrl: 'https://posta.example.invalid' }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/u/`;
    const db = new DatabaseSync(f.mainPath, { readOnly: true });
    let token;
    try { token = db.prepare('SELECT token FROM jobs').get().token; } finally { db.close(); }
    const visible = await fetch(base + encodeURIComponent(token), { headers: { Connection: 'close' } });
    assert.equal(visible.status, 200);
    assert.doesNotMatch(await visible.text(), new RegExp(token + '|person@'));
    const absent = await fetch(base + 'absent-token', { headers: { Connection: 'close' } });
    assert.equal(absent.status, 404);
    assert.doesNotMatch(await absent.text(), /absent-token|person@/);
    revoke = true;
    const unavailable = await fetch(base + 'absent-token', { headers: { Connection: 'close' } });
    assert.equal(unavailable.status, 503);
    assert.doesNotMatch(await unavailable.text(), /absent-token|person@/);
  } finally {
    pair?.close(); await loop; server?.closeAllConnections(); if (server) await new Promise(resolve => server.close(resolve));
    if (diagnostics) closeProviderDiagnosticsChannel(diagnostics.channel);
    if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close();
  }
});
