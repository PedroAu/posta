import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createMainV3Fixture, createMainV3Supervisor } from './helpers/operational-main-v3-fixture.mjs';
import { domainChannelPair } from './helpers/domain-channel-pair.mjs';
import { runOperationalDomainRequests, runOperationalDomainRequestsCandidateFixture } from '../server/intake/operational-domain-coordinator.mjs';
import { requestOperationalDomainOperation, createOperationalDomainChannelFixture } from '../server/intake/operational-domain-channel.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';

const enabled = process.platform === 'linux';
const options = { staging: true, compact: true, runtimeStatus: true, reviewedBatchSchema: true, queueControls: true, revisionIdentity: true, contacts: 1 };
const request = payload => ({ operation: 'intake.unsubscribe.inspect', operationId: randomUUID(), session: '', payload: payload ?? { token: 'absent' } });

test('FD7 operational selector uses the 0018 readset and ignores caller handler injection', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options); let context, session, pair, loop;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    const db = new DatabaseSync(f.mainPath);
    try {
      // Authenticated roots/capture remain unchanged; alter only a table that
      // unsubscribe.inspect does not read. Full audit MUST detect this drift.
      const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='entities'").all();
      for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
      db.exec("UPDATE entities SET data=data||' ' WHERE id='campaign'");
      for (const trigger of triggers) db.exec(trigger.sql);
    } finally { db.close(); }
    let injected = 0;
    const fakeHandler = () => { injected++; return { found: true }; };
    pair = domainChannelPair();
    loop = runOperationalDomainRequestsCandidateFixture(pair.coordinator, context, session, undefined, fakeHandler).catch(error => error);
    const candidate = await requestOperationalDomainOperation(pair.application, request());
    assert.deepEqual(candidate, { status: 200, result: { found: false } });
    pair.close(); await loop; pair = undefined; loop = undefined;
    const observations = f.calls.length;
    pair = domainChannelPair();
    loop = runOperationalDomainRequests(pair.coordinator, context, session, undefined, fakeHandler).catch(error => error);
    const operational = await requestOperationalDomainOperation(pair.application, request());
    assert.deepEqual(operational, { status: 200, result: { found: false } });
    assert.equal(f.calls.filter(method => method === 'observeHead').length,
      f.calls.slice(0, observations).filter(method => method === 'observeHead').length + 1,
      '0018 readset continues through authenticated observation');
    assert.equal(injected, 0, 'no exported wrapper accepts a handler supplied by its caller');
    assert.deepEqual(await requestOperationalDomainOperation(pair.application, request()), { status: 200, result: { found: false } });
  } finally { pair?.close(); await loop; if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('FD7 request cannot select a handler and a 400 does not break the next sequenced lookup', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options); let context, session, pair, loop;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true); pair = domainChannelPair();
    loop = runOperationalDomainRequestsCandidateFixture(pair.coordinator, context, session).catch(error => error);
    const invalid = await requestOperationalDomainOperation(pair.application, request({ token: 'absent', handler: 'readset' }));
    assert.equal(invalid.status, 400);
    const valid = await requestOperationalDomainOperation(pair.application, request());
    assert.deepEqual(valid, { status: 200, result: { found: false } });
    context.close();
    const closed = await requestOperationalDomainOperation(pair.application, request());
    assert.equal(closed.status, 503);
    await assert.rejects(requestOperationalDomainOperation(pair.application, request()));
    assert.equal(f.calls.filter(method => method === 'reserve').length, 0);
  } finally { pair?.close(); await loop; if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('FD7 candidate selector refuses production and Lambda before touching a channel', { skip: !enabled }, () => {
  const saved = Object.fromEntries(['NODE_ENV', 'POSTA_TEST_SLICE', 'AWS_LAMBDA_FUNCTION_NAME'].map(key => [key, process.env[key]]));
  try {
    process.env.NODE_ENV = 'test'; process.env.POSTA_TEST_SLICE = '1'; delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    for (const [name, value] of [['NODE_ENV', 'production'], ['POSTA_TEST_SLICE', '0'], ['AWS_LAMBDA_FUNCTION_NAME', '']]) {
      const previous = process.env[name];
      try { process.env[name] = value; assert.throws(() => runOperationalDomainRequestsCandidateFixture({}, {}, {}), /fixture selector unavailable/); }
      finally { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; }
    }
  } finally { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } }
});

test('FD7 candidate retains sequence validation and closes before dispatch on a forged first sequence', { skip: !enabled }, async () => {
  process.env.NODE_ENV = 'test'; process.env.POSTA_TEST_SLICE = '1'; delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  let reads = 0, writes = 0, closed = 0;
  const channel = createOperationalDomainChannelFixture({ role: 'coordinator', async read() {
    reads++; return { protocol: 'POSTA_DOMAIN_OPERATION_V1', sequence: 2, ...request() };
  }, async write() { writes++; }, close() { closed++; } });
  await assert.rejects(runOperationalDomainRequestsCandidateFixture(channel, {}, {}), /operational domain channel unavailable/);
  assert.equal(reads, 1); assert.equal(writes, 0); assert.equal(closed, 1);
});
