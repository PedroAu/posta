import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createMainV3Fixture, createMainV3Supervisor, createMainV3Diagnostics } from './helpers/operational-main-v3-fixture.mjs';
import { executeOperationalPublicTokenLookupCandidateFixture, executeOperationalScheduleTick } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';
import { closeProviderDiagnosticsChannel } from '../server/intake/operational-provider-diagnostics-channel.mjs';
import { runOperationalDomainRequests, runOperationalDomainRequestsCandidateFixture } from '../server/intake/operational-domain-coordinator.mjs';
import { requestOperationalDomainOperation } from '../server/intake/operational-domain-channel.mjs';
import { createOperationalApplication } from '../server/operational-application.mjs';
import { domainChannelPair } from './helpers/domain-channel-pair.mjs';

const enabled = process.platform === 'linux';
const request = token => ({ operation: 'intake.unsubscribe.inspect', operationId: randomUUID(), session: '', payload: { token } });
const options = { staging: true, compact: true, runtimeStatus: true, reviewedBatchSchema: true, queueControls: true, revisionIdentity: true, contacts: 1 };

test('selector refuses non-test and Lambda environments synchronously', { skip: !enabled }, () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE, AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME };
  try {
    process.env.NODE_ENV = 'production';
    assert.throws(() => runOperationalDomainRequestsCandidateFixture(), /fixture selector unavailable/);
    process.env.NODE_ENV = 'test';
    delete process.env.POSTA_TEST_SLICE;
    assert.throws(() => runOperationalDomainRequestsCandidateFixture(), /fixture selector unavailable/);
    process.env.POSTA_TEST_SLICE = '1';
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'qa-lambda';
    assert.throws(() => runOperationalDomainRequestsCandidateFixture(), /fixture selector unavailable/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('fixture selector refuses a cloned context through the real FD7 loop', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options);
  let context, session, pair, loop;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    const observations = f.calls.filter(method => method === 'observeHead').length;
    pair = domainChannelPair();
    loop = runOperationalDomainRequestsCandidateFixture(pair.coordinator, Object.freeze({ ...context }), session).catch(() => {});
    const response = await requestOperationalDomainOperation(pair.application, request('absent-token'));
    assert.equal(response.status, 503);
    assert.deepEqual(response.result, { error: 'Operação indisponível.' });
    assert.equal(f.calls.filter(method => method === 'observeHead').length, observations, 'no authority observation');
  } finally {
    pair?.close(); if (loop) await loop;
    if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close();
  }
});

test('operational FD7 entrypoint retains full audit while candidate guard refuses a disabled test slice', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options);
  const savedSlice = process.env.POSTA_TEST_SLICE;
  let context, session, diagnostics, pair, server, loop;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    diagnostics = createMainV3Diagnostics(context);
    for (const step of ['compact-start', 'compact-page', 'compact-activate', 'initial', 'publish'])
      assert.equal((await executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config)).value.step, step);
    closeProviderDiagnosticsChannel(diagnostics.channel); diagnostics = undefined;
    const db = new DatabaseSync(f.mainPath, { readOnly: true });
    const token = db.prepare('SELECT token FROM jobs').get().token;
    db.close();
    pair = domainChannelPair();
    loop = runOperationalDomainRequests(pair.coordinator, context, session).catch(() => {});
    server = createOperationalApplication({ channel: pair.application, appUrl: 'https://posta.example.invalid' }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    process.env.POSTA_TEST_SLICE = '0';
    const response = await fetch(`http://127.0.0.1:${server.address().port}/u/${encodeURIComponent(token)}`, { headers: { Connection: 'close' } });
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), new RegExp(token));
    await assert.rejects(executeOperationalPublicTokenLookupCandidateFixture(context, session, request(token)), error => error.status === 503);
  } finally {
    pair?.close(); if (loop) await loop;
    server?.closeAllConnections(); if (server) await new Promise(resolve => server.close(resolve));
    if (diagnostics) closeProviderDiagnosticsChannel(diagnostics.channel);
    if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close();
    if (savedSlice === undefined) delete process.env.POSTA_TEST_SLICE; else process.env.POSTA_TEST_SLICE = savedSlice;
  }
});
