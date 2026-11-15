import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createExperimentalAdministrativeWitnessHttp } from '../server/intake/experimental-administrative-witness-http.mjs';
import {
  administrativeWitnessSqliteSchema,
  administrativeWitnessSqliteTable,
  createExperimentalAdministrativeWitnessSqlite,
  serializeAdministrativeWitnessState,
} from '../server/intake/experimental-administrative-witness-sqlite.mjs';
import { createExperimentalCloudflareAccessJwtVerifier } from '../server/intake/experimental-cloudflare-access-jwt.mjs';
import { signedWitnessResponseBytes } from '../server/intake/experimental-signed-witness.mjs';
import { fixtureAdministrativeWitness, requestAdministrativeWitness } from './fixtures/administrative-witness.mjs';

const previousNodeEnv = process.env.NODE_ENV;
const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
const witnessKeys = generateKeyPairSync('ed25519');
const wrongWitnessKeys = generateKeyPairSync('ed25519');
const accessKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const origin = 'https://witness.example.test';
const issuer = 'https://fixture.cloudflareaccess.com';
const audience = 'fixture-application-audience';
const serviceTokenId = 'fixture-service-token.access';
const kid = 'fixture-current-key';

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

class FixtureStorage {
  constructor(state) {
    this.value = serializeAdministrativeWitnessState(state);
    this.commits = 0;
    this.schemaRows = [{ type: 'table', name: administrativeWitnessSqliteTable,
      tbl_name: administrativeWitnessSqliteTable, sql: administrativeWitnessSqliteSchema }];
    this.sql = { exec: (query, ...bindings) => this.exec(query, bindings) };
  }

  transactionSync(callback) {
    const previous = this.value;
    try {
      const result = callback();
      assert.equal(typeof result?.then, 'undefined');
      this.commits += 1;
      return result;
    } catch (error) {
      this.value = previous;
      throw error;
    }
  }

  exec(query, bindings) {
    if (query.startsWith('SELECT type, name')) return { toArray: () => this.schemaRows, rowsWritten: 0 };
    if (query.startsWith('SELECT state_json')) {
      const rows = JSON.parse(this.value).operationId === bindings[0] ? [{ state_json: this.value }] : [];
      return { toArray: () => rows, rowsWritten: 0 };
    }
    if (query.startsWith('UPDATE posta_administrative_witness_state')) {
      const [next, operationId, previous] = bindings;
      if (this.value !== previous || JSON.parse(previous).operationId !== operationId) {
        return { toArray: () => [], rowsWritten: 0 };
      }
      this.value = next;
      return { toArray: () => [], rowsWritten: 1 };
    }
    throw new Error('unexpected statement');
  }
}

function accessJwk() {
  return { ...accessKeys.publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
}

function accessToken(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ type: 'app', aud: [audience], exp: now + 300,
    iss: issuer, common_name: serviceTokenId, iat: now - 1, sub: '', ...overrides })).toString('base64url');
  const unsigned = `${header}.${payload}`;
  return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), accessKeys.privateKey).toString('base64url')}`;
}

function witnessSignature(bytes, privateKey = witnessKeys.privateKey) {
  return sign(null, bytes, privateKey).toString('base64url');
}

function fixture(options = {}) {
  const { plan, state } = fixtureAdministrativeWitness();
  const storage = new FixtureStorage(state);
  const witness = createExperimentalAdministrativeWitnessSqlite({ storage,
    signResponse: options.signResponse ?? (bytes => witnessSignature(bytes)),
    expectedWitnessId: 'witness-fixture' });
  const accessVerifier = createExperimentalCloudflareAccessJwtVerifier({ issuer, audience,
    serviceTokenId, jwks: [accessJwk()], clockSkewSeconds: 30 });
  const handler = createExperimentalAdministrativeWitnessHttp({ witness, accessVerifier,
    expectedOrigin: origin, witnessPublicKey: options.witnessPublicKey ?? witnessKeys.publicKey,
    maxBodyBytes: options.maxBodyBytes ?? 8192, bodyTimeoutMs: options.bodyTimeoutMs ?? 1000 });
  return { handler, witness, storage, plan, state };
}

function request(body, options = {}) {
  return new Request(options.url ?? `${origin}/v1/witness/exchange`, {
    method: options.method ?? 'POST',
    headers: { 'content-type': options.contentType ?? 'application/json',
      'cf-access-jwt-assertion': options.token ?? accessToken(), ...options.headers },
    body: options.method === 'GET' ? undefined : body,
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  });
}

async function unavailableSnapshot(response) {
  return { status: response.status, body: await response.text(),
    cache: response.headers.get('cache-control'), contentType: response.headers.get('content-type'),
    referrer: response.headers.get('referrer-policy'), nosniff: response.headers.get('x-content-type-options') };
}

test('authenticated exchange commits, verifies the witness signature and returns a closed response', async () => {
  const { handler, storage, plan } = fixture();
  const response = await handler.fetch(request(JSON.stringify(requestAdministrativeWitness(plan, 'reserve'))));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const envelope = await response.json();
  assert.equal(envelope.response.state, 'PREPARED');
  assert.equal(envelope.response.witnessVersion, '2');
  assert.equal(verify(null, signedWitnessResponseBytes(envelope.response), witnessKeys.publicKey,
    Buffer.from(envelope.signature, 'base64url')), true);
  assert.equal(JSON.parse(storage.value).state, 'PREPARED');
  assert.deepEqual(handler.status(), { closed: false, busy: false, uncertain: false,
    administrativeRoute: false, production: false, admission: false, ack: false, send: false });
});

test('rejects unauthenticated and malformed traffic before touching the witness', async () => {
  const { handler, storage, plan, state } = fixture();
  const body = JSON.stringify(requestAdministrativeWitness(plan, 'reserve'));
  const baseline = serializeAdministrativeWitnessState(state);
  const invalidRequests = [
    request(body, { token: 'invalid' }),
    request(body, { token: accessToken({ aud: ['wrong'] }) }),
    request(body, { url: 'https://other.example.test/v1/witness/exchange' }),
    request(body, { url: `${origin}/v1/witness/exchange?mode=admin` }),
    request(body, { method: 'GET' }),
    request(body, { contentType: 'text/plain' }),
    request(body, { headers: { 'content-encoding': 'gzip' } }),
    request(body, { headers: { 'content-length': '1' } }),
    request('{"format":1,"format":2}', {}),
    request('x'.repeat(9000)),
  ];
  const snapshots = [];
  for (const invalid of invalidRequests) snapshots.push(await unavailableSnapshot(await handler.fetch(invalid)));
  assert.equal(new Set(snapshots.map(value => JSON.stringify(value))).size, 1);
  assert.deepEqual(snapshots[0], { status: 503, body: '{"error":"unavailable"}', cache: 'no-store',
    contentType: 'application/json; charset=utf-8', referrer: 'no-referrer', nosniff: 'nosniff' });
  assert.equal(storage.value, baseline);
  assert.equal(storage.commits, 0);
  assert.equal(handler.status().uncertain, false);
});

test('does not expose provisioning or any other administrative route', async () => {
  const { handler, storage, plan, state } = fixture();
  const response = await handler.fetch(request(JSON.stringify(requestAdministrativeWitness(plan, 'reserve')), {
    url: `${origin}/v1/witness/provision`,
  }));
  assert.equal(response.status, 503);
  assert.equal(storage.value, serializeAdministrativeWitnessState(state));
  assert.equal(storage.commits, 0);
  assert.equal(handler.status().administrativeRoute, false);
  assert.equal(handler.status().uncertain, false);
});

test('a signature mismatch after commit returns generic failure and preserves uncertainty', async () => {
  const { handler, witness, storage, plan } = fixture({
    signResponse: bytes => witnessSignature(bytes, wrongWitnessKeys.privateKey),
  });
  const response = await handler.fetch(request(JSON.stringify(requestAdministrativeWitness(plan, 'reserve'))));
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '{"error":"unavailable"}');
  assert.equal(JSON.parse(storage.value).state, 'PREPARED');
  assert.equal(storage.commits, 1);
  assert.equal(witness.status().uncertain, false);
  assert.equal(handler.status().uncertain, true);
});

test('body timeout fails closed without touching storage', async () => {
  const { handler, storage } = fixture({ bodyTimeoutMs: 10 });
  const stream = new ReadableStream({ start() {} });
  const response = await handler.fetch(request(stream));
  assert.equal(response.status, 503);
  assert.equal(storage.commits, 0);
  assert.equal(handler.status().uncertain, false);
});

test('closure and non-laboratory execution keep all operational gates closed', async () => {
  const { handler, witness, plan } = fixture();
  assert.deepEqual(handler.close(), { closed: true, uncertain: false, production: false,
    admission: false, ack: false, send: false });
  assert.equal(witness.status().closed, true);
  assert.equal((await handler.fetch(request(JSON.stringify(requestAdministrativeWitness(plan, 'reserve'))))).status, 503);

  const current = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try { assert.throws(() => fixture(), /unavailable/); }
  finally { process.env.NODE_ENV = current; }
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'fixture';
  try { assert.throws(() => fixture(), /unavailable/); }
  finally { delete process.env.AWS_LAMBDA_FUNCTION_NAME; }
});
