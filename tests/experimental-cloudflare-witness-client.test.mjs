import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import {
  createExperimentalCloudflareWitnessClient,
  isExperimentalCloudflareWitnessClient,
} from '../server/intake/experimental-cloudflare-witness-client.mjs';
import { createExperimentalSignedWitness, signedWitnessResponseBytes } from '../server/intake/experimental-signed-witness.mjs';
import { fixtureAdministrativeWitness, requestAdministrativeWitness } from './fixtures/administrative-witness.mjs';

const previousNodeEnv = process.env.NODE_ENV;
const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
const witnessKeys = generateKeyPairSync('ed25519');
const endpoint = 'https://witness.example.test/v1/witness/exchange';
const serviceTokenClientId = `${'a'.repeat(32)}.access`;
const serviceTokenClientSecret = `cfast_${'B'.repeat(48)}`;

before(() => {
  process.env.NODE_ENV = 'test';
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
});
after(() => {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
});

function client(overrides = {}) {
  return createExperimentalCloudflareWitnessClient({ endpoint, serviceTokenClientId,
    serviceTokenClientSecret, timeoutMs: 1000, maxResponseBytes: 8192, ...overrides });
}

function signedEnvelope(plan, request, overrides = {}) {
  const state = overrides.state ?? 'PREPARED';
  const winner = overrides.winner ?? null;
  const identity = state === 'PREPARED' || winner === 'PENDING' ? plan.pending : plan.barrier;
  const response = { format: 1, witnessId: 'witness-fixture',
    witnessVersion: overrides.witnessVersion ?? '2', challenge: request.challenge,
    request: request.request, operationId: plan.operationId, kind: plan.kind, state, winner,
    installationId: identity.installationId, generationId: identity.generationId,
    epochId: identity.epochId, subjectId: identity.storeId ?? identity.sessionId,
    account: identity.table.account, region: identity.table.region,
    tableName: identity.table.tableName, tableId: identity.table.tableId,
    rootVersion: identity.rootVersion, bindingDigest: identity.digest };
  return { response, signature: sign(null, signedWitnessResponseBytes(response),
    witnessKeys.privateKey).toString('base64url') };
}

function response(value, headers = {}) {
  return new Response(JSON.stringify(value), { status: 200,
    headers: { 'content-type': 'application/json', ...headers } });
}

test('service-token transport composes with the signed witness without exposing credentials', async t => {
  const { plan } = fixtureAdministrativeWitness();
  let calls = 0;
  const fetchMock = mock.method(globalThis, 'fetch', async (url, options) => {
    calls += 1;
    assert.equal(url, endpoint);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.headers['cf-access-client-id'], serviceTokenClientId);
    assert.equal(options.headers['cf-access-client-secret'], serviceTokenClientSecret);
    assert.equal(options.headers['content-type'], 'application/json');
    assert.equal(options.signal instanceof AbortSignal, true);
    const request = JSON.parse(options.body);
    return response(signedEnvelope(plan, request));
  });
  t.after(() => fetchMock.mock.restore());
  const transport = client();
  assert.equal(isExperimentalCloudflareWitnessClient(transport), true);
  assert.equal(isExperimentalCloudflareWitnessClient({ exchange() {} }), false);
  const witness = createExperimentalSignedWitness({ plan, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange: (value, context) => transport.exchange(value, context) });
  assert.deepEqual(await witness.reserve(plan), { operationId: plan.operationId,
    state: 'PREPARED', winner: null, clean: false, admission: false, ack: false, send: false });
  assert.equal(calls, 1);
  assert.deepEqual(transport.status(), { closed: false, busy: false, uncertain: false,
    production: false, admission: false, ack: false, send: false });
  assert.equal(JSON.stringify(transport.status()).includes(serviceTokenClientSecret), false);
  await witness.closeAndWait();
  await transport.closeAndWait();
});

test('a lost mutation response blocks another mutation but permits signed observation recovery', async t => {
  const { plan } = fixtureAdministrativeWitness();
  let calls = 0;
  const fetchMock = mock.method(globalThis, 'fetch', async (_url, options) => {
    calls += 1;
    const request = JSON.parse(options.body);
    if (calls === 1) return new Response('{"error":"unavailable"}', { status: 503,
      headers: { 'content-type': 'application/json' } });
    return response(signedEnvelope(plan, request));
  });
  t.after(() => fetchMock.mock.restore());
  const transport = client();
  const witness = createExperimentalSignedWitness({ plan, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange: (value, context) => transport.exchange(value, context) });
  await assert.rejects(witness.reserve(plan), /signed witness unavailable/);
  assert.equal(transport.status().uncertain, true);
  await assert.rejects(witness.reserve(plan), /signed witness unavailable/);
  assert.equal(calls, 1);
  assert.equal((await witness.observe(plan.operationId)).state, 'PREPARED');
  assert.equal(calls, 2);
  assert.equal(transport.status().uncertain, false);
  await witness.closeAndWait();
  await transport.closeAndWait();
});

test('status, framing, compression, size and strict JSON failures remain generic and uncertain', async t => {
  const { plan } = fixtureAdministrativeWitness();
  const signature = 'A'.repeat(86);
  let mode = 'status';
  const fetchMock = mock.method(globalThis, 'fetch', async () => {
    if (mode === 'status') return new Response('', { status: 503 });
    if (mode === 'duplicate') return new Response(`{"response":{},"signature":"${signature}","signature":"${signature}"}`,
      { status: 200, headers: { 'content-type': 'application/json' } });
    if (mode === 'compressed') return new Response(JSON.stringify({ response: {}, signature }),
      { status: 200, headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } });
    if (mode === 'length') return new Response(JSON.stringify({ response: {}, signature }),
      { status: 200, headers: { 'content-type': 'application/json', 'content-length': '1' } });
    return new Response('x'.repeat(9000), { status: 200,
      headers: { 'content-type': 'application/json' } });
  });
  t.after(() => fetchMock.mock.restore());
  for (const scenario of ['status', 'duplicate', 'compressed', 'length', 'oversized']) {
    mode = scenario;
    const transport = client();
    const controller = new AbortController();
    await assert.rejects(transport.exchange(requestAdministrativeWitness(plan, 'reserve'),
      { signal: controller.signal }), error => {
      assert.equal(error.message, 'cloudflare witness client unavailable');
      assert.equal(error.message.includes(serviceTokenClientSecret), false);
      return true;
    });
    assert.equal(transport.status().uncertain, true);
    await transport.closeAndWait();
  }
});

test('deadline, caller abort and close drain local fetch without claiming remote cancellation', async t => {
  const { plan } = fixtureAdministrativeWitness();
  let calls = 0;
  const fetchMock = mock.method(globalThis, 'fetch', (_url, options) => {
    calls += 1;
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort',
      () => reject(new DOMException('aborted', 'AbortError')), { once: true }));
  });
  t.after(() => fetchMock.mock.restore());
  const timed = client({ timeoutMs: 10 });
  await assert.rejects(timed.exchange(requestAdministrativeWitness(plan, 'reserve'),
    { signal: new AbortController().signal }), /unavailable/);
  assert.equal(timed.status().uncertain, true);
  await timed.closeAndWait();

  const aborted = client();
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(aborted.exchange(requestAdministrativeWitness(plan, 'reserve'),
    { signal: preAborted.signal }), /unavailable/);
  assert.equal(aborted.status().uncertain, false);
  assert.equal(calls, 1);
  await aborted.closeAndWait();

  const closing = client();
  const pending = closing.exchange(requestAdministrativeWitness(plan, 'reserve'),
    { signal: new AbortController().signal });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closing.status().busy, true);
  const drained = closing.closeAndWait();
  await assert.rejects(pending, /unavailable/);
  assert.deepEqual(await drained, { closed: true, uncertain: true, production: false,
    admission: false, ack: false, send: false });
  assert.equal(closing.status().busy, false);
  assert.equal(calls, 2);
});

test('factory accepts only the fixed HTTPS route and documented service-token formats', () => {
  assert.doesNotThrow(() => client({ serviceTokenClientSecret: '1'.repeat(64) }));
  assert.throws(() => client({ endpoint: 'http://witness.example.test/v1/witness/exchange' }), /unavailable/);
  assert.throws(() => client({ endpoint: 'https://witness.example.test/v1/witness/provision' }), /unavailable/);
  assert.throws(() => client({ endpoint: `${endpoint}?admin=1` }), /unavailable/);
  assert.throws(() => client({ serviceTokenClientId: 'fixture.access' }), /unavailable/);
  assert.throws(() => client({ serviceTokenClientSecret: 'short' }), /unavailable/);
  assert.throws(() => createExperimentalCloudflareWitnessClient({ endpoint, serviceTokenClientId,
    serviceTokenClientSecret, timeoutMs: 1000, maxResponseBytes: 8192, fetch() {} }), /unavailable/);
  const current = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try { assert.throws(() => client(), /unavailable/); }
  finally { process.env.NODE_ENV = current; }
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'fixture';
  try { assert.throws(() => client(), /unavailable/); }
  finally { delete process.env.AWS_LAMBDA_FUNCTION_NAME; }
});
