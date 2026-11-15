import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { after, before, test } from 'node:test';
import {
  administrativeWitnessSqliteSchema,
  administrativeWitnessSqliteTable,
  createExperimentalAdministrativeWitnessSqlite,
  serializeAdministrativeWitnessState,
} from '../server/intake/experimental-administrative-witness-sqlite.mjs';
import { signedWitnessResponseBytes } from '../server/intake/experimental-signed-witness.mjs';
import { fixtureAdministrativeWitness, requestAdministrativeWitness } from './fixtures/administrative-witness.mjs';

const previousNodeEnv = process.env.NODE_ENV;
const keys = generateKeyPairSync('ed25519');
before(() => { process.env.NODE_ENV = 'test'; });
after(() => { if (previousNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousNodeEnv; });

class FixtureStorage {
  constructor(state) {
    this.value = state ? serializeAdministrativeWitnessState(state) : null;
    this.commits = 0;
    this.failCommit = false;
    this.failCas = false;
    this.schemaRows = [{ type: 'table', name: administrativeWitnessSqliteTable,
      tbl_name: administrativeWitnessSqliteTable, sql: administrativeWitnessSqliteSchema }];
    this.queries = [];
    this.sql = { exec: (query, ...bindings) => this.exec(query, bindings) };
  }

  transactionSync(callback) {
    const beforeValue = this.value;
    try {
      const result = callback();
      assert.equal(typeof result?.then, 'undefined');
      if (this.failCommit) throw new Error('synthetic commit failure');
      this.commits += 1;
      return result;
    } catch (error) {
      this.value = beforeValue;
      throw error;
    }
  }

  exec(query, bindings) {
    this.queries.push({ query, bindings });
    if (query.startsWith('SELECT type, name')) {
      return { toArray: () => this.schemaRows, rowsWritten: 0 };
    }
    if (query.startsWith('SELECT state_json')) {
      const rows = this.value && JSON.parse(this.value).operationId === bindings[0]
        ? [{ state_json: this.value }] : [];
      return { toArray: () => rows, rowsWritten: 0 };
    }
    if (query.startsWith('UPDATE posta_administrative_witness_state')) {
      const [next, operationId, previous] = bindings;
      if (this.failCas || this.value !== previous || JSON.parse(previous).operationId !== operationId) {
        return { toArray: () => [], rowsWritten: 0 };
      }
      this.value = next;
      return { toArray: () => [], rowsWritten: 1 };
    }
    throw new Error('unexpected statement');
  }
}

function signature(bytes) {
  return sign(null, bytes, keys.privateKey).toString('base64url');
}

test('SQLite candidate commits the transition before producing its signature', async () => {
  const { plan, state } = fixtureAdministrativeWitness();
  const storage = new FixtureStorage(state);
  let signedAfterCommit = false;
  const adapter = createExperimentalAdministrativeWitnessSqlite({ storage,
    signResponse(bytes, response) {
      signedAfterCommit = storage.commits === 1 && JSON.parse(storage.value).witnessVersion === '2';
      assert.deepEqual(bytes, signedWitnessResponseBytes(response));
      return signature(bytes);
    }, expectedWitnessId: 'witness-fixture' });
  const envelope = await adapter.exchange(requestAdministrativeWitness(plan, 'reserve'));
  assert.equal(signedAfterCommit, true);
  assert.equal(envelope.response.state, 'PREPARED');
  assert.equal(envelope.response.witnessVersion, '2');
  assert.equal(storage.queries.some(item => /CREATE|INSERT|DELETE/i.test(item.query)), false);
  assert.deepEqual(adapter.status(), { closed: false, busy: false, uncertain: false, provision: false,
    clean: false, admission: false, ack: false, send: false });
});

test('ordinary traffic cannot create a missing witness record', async () => {
  const { plan } = fixtureAdministrativeWitness();
  const storage = new FixtureStorage(null);
  let signed = false;
  const adapter = createExperimentalAdministrativeWitnessSqlite({ storage,
    signResponse() { signed = true; return 'x'; }, expectedWitnessId: 'witness-fixture' });
  await assert.rejects(adapter.exchange(requestAdministrativeWitness(plan, 'reserve')), /unavailable/);
  assert.equal(storage.value, null);
  assert.equal(storage.commits, 0);
  assert.equal(signed, false);
  assert.equal(storage.queries.length, 2);
  assert.match(storage.queries[0].query, /^SELECT type, name/);
  assert.match(storage.queries[1].query, /^SELECT state_json/);
  assert.equal(adapter.status().uncertain, true);
});

test('missing, changed or extended SQLite schema is refused before reading state', async () => {
  const { plan, state } = fixtureAdministrativeWitness();
  for (const rows of [
    [],
    [{ type: 'table', name: administrativeWitnessSqliteTable,
      tbl_name: administrativeWitnessSqliteTable, sql: `${administrativeWitnessSqliteSchema} ` }],
    [{ type: 'table', name: administrativeWitnessSqliteTable,
      tbl_name: administrativeWitnessSqliteTable, sql: administrativeWitnessSqliteSchema },
    { type: 'trigger', name: 'unexpected', tbl_name: administrativeWitnessSqliteTable,
      sql: 'CREATE TRIGGER unexpected AFTER UPDATE ON posta_administrative_witness_state BEGIN SELECT 1; END' }],
  ]) {
    const storage = new FixtureStorage(state);
    storage.schemaRows = rows;
    let signed = false;
    const adapter = createExperimentalAdministrativeWitnessSqlite({ storage,
      signResponse() { signed = true; return 'x'; }, expectedWitnessId: 'witness-fixture' });
    await assert.rejects(adapter.exchange(requestAdministrativeWitness(plan, 'reserve')), /unavailable/);
    assert.equal(storage.queries.length, 1);
    assert.equal(storage.value, serializeAdministrativeWitnessState(state));
    assert.equal(storage.commits, 0);
    assert.equal(signed, false);
  }
});

test('a state provisioned for another witness is refused before mutation or signing', async () => {
  const { plan, state } = fixtureAdministrativeWitness();
  const storage = new FixtureStorage({ ...state, witnessId: 'other-witness' });
  let signed = false;
  const adapter = createExperimentalAdministrativeWitnessSqlite({ storage,
    signResponse() { signed = true; return 'x'; }, expectedWitnessId: 'witness-fixture' });
  await assert.rejects(adapter.exchange(requestAdministrativeWitness(plan, 'reserve')), /unavailable/);
  assert.equal(JSON.parse(storage.value).witnessId, 'other-witness');
  assert.equal(storage.commits, 0);
  assert.equal(signed, false);
  assert.equal(storage.queries.some(item => /^UPDATE /.test(item.query)), false);
});

test('commit failure or compare-and-swap failure rolls back and never signs', async () => {
  for (const mode of ['failCommit', 'failCas']) {
    const { plan, state } = fixtureAdministrativeWitness();
    const storage = new FixtureStorage(state);
    storage[mode] = true;
    const original = storage.value;
    let signed = false;
    const adapter = createExperimentalAdministrativeWitnessSqlite({ storage,
      signResponse() { signed = true; return signature(Buffer.alloc(1)); },
      expectedWitnessId: 'witness-fixture' });
    await assert.rejects(adapter.exchange(requestAdministrativeWitness(plan, 'reserve')), /unavailable/);
    assert.equal(storage.value, original);
    assert.equal(storage.commits, 0);
    assert.equal(signed, false);
    assert.equal(adapter.status().uncertain, true);
  }
});

test('a lost signing result leaves a committed idempotent transition for reconciliation', async () => {
  const { plan, state } = fixtureAdministrativeWitness();
  const storage = new FixtureStorage(state);
  let attempts = 0;
  const adapter = createExperimentalAdministrativeWitnessSqlite({ storage,
    signResponse(bytes) {
      attempts += 1;
      if (attempts === 1) throw new Error('synthetic signing loss');
      return signature(bytes);
    }, expectedWitnessId: 'witness-fixture' });
  const reserve = requestAdministrativeWitness(plan, 'reserve');
  await assert.rejects(adapter.exchange(reserve), /unavailable/);
  assert.equal(JSON.parse(storage.value).witnessVersion, '2');
  assert.equal(adapter.status().uncertain, true);
  const replay = await adapter.exchange({ ...reserve, minimumWitnessVersion: '2' });
  assert.equal(replay.response.witnessVersion, '2');
  assert.equal(storage.commits, 2);
  assert.equal(attempts, 2);
  assert.equal(adapter.status().uncertain, false);
});

test('noncanonical state, concurrent use, closure and non-test execution fail closed', async () => {
  const { plan, state } = fixtureAdministrativeWitness();
  const storage = new FixtureStorage(state);
  storage.value = `${storage.value} `;
  const adapter = createExperimentalAdministrativeWitnessSqlite({ storage, signResponse: signature,
    expectedWitnessId: 'witness-fixture' });
  await assert.rejects(adapter.exchange(requestAdministrativeWitness(plan, 'reserve')), /unavailable/);
  storage.value = serializeAdministrativeWitnessState(state);
  let release;
  const waiting = createExperimentalAdministrativeWitnessSqlite({ storage,
    signResponse: bytes => new Promise(resolve => { release = () => resolve(signature(bytes)); }),
    expectedWitnessId: 'witness-fixture' });
  const first = waiting.exchange(requestAdministrativeWitness(plan, 'reserve'));
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(waiting.exchange(requestAdministrativeWitness(plan, 'reserve')), /unavailable/);
  release();
  await first;
  waiting.close();
  await assert.rejects(waiting.exchange(requestAdministrativeWitness(plan, 'observe', {
    minimumWitnessVersion: '2' })), /unavailable/);

  const current = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(() => createExperimentalAdministrativeWitnessSqlite({ storage, signResponse: signature,
      expectedWitnessId: 'witness-fixture' }), /unavailable/);
  } finally { process.env.NODE_ENV = current; }
});
