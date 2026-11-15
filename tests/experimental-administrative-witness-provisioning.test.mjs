import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { after, before, test } from 'node:test';
import {
  administrativeWitnessProvisioningBytes,
  administrativeWitnessProvisioningReceiptBytes,
  provisionExperimentalAdministrativeWitnessSqlite,
} from '../server/intake/experimental-administrative-witness-provisioning.mjs';
import {
  administrativeWitnessSqliteSchema,
  administrativeWitnessSqliteTable,
} from '../server/intake/experimental-administrative-witness-sqlite.mjs';
import { fixtureAdministrativeWitness } from './fixtures/administrative-witness.mjs';

const previousNodeEnv = process.env.NODE_ENV;
const adminKeys = generateKeyPairSync('ed25519');
const witnessKeys = generateKeyPairSync('ed25519');
const witnessPublicKeySha256 = createHash('sha256').update(witnessKeys.publicKey.export({
  type: 'spki', format: 'der' })).digest('hex');
before(() => { process.env.NODE_ENV = 'test'; });
after(() => { if (previousNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousNodeEnv; });

class ProvisioningStorage {
  constructor() {
    this.schema = false;
    this.row = null;
    this.extraObjects = [];
    this.commits = 0;
    this.inserts = 0;
    this.failCommit = false;
    this.queries = [];
    this.sql = { exec: (query, ...bindings) => this.exec(query, bindings) };
  }

  transactionSync(callback) {
    const snapshot = { schema: this.schema, row: this.row && { ...this.row }, inserts: this.inserts };
    try {
      const result = callback();
      assert.equal(typeof result?.then, 'undefined');
      if (this.failCommit) throw new Error('synthetic commit failure');
      this.commits += 1;
      return result;
    } catch (error) {
      this.schema = snapshot.schema;
      this.row = snapshot.row;
      this.inserts = snapshot.inserts;
      throw error;
    }
  }

  objectRows() {
    return [...(this.schema ? [{ type: 'table', name: administrativeWitnessSqliteTable,
      tbl_name: administrativeWitnessSqliteTable, sql: administrativeWitnessSqliteSchema }] : []),
    ...this.extraObjects];
  }

  exec(query, bindings) {
    this.queries.push({ query, bindings });
    if (query.includes("name NOT LIKE 'sqlite_%'")) return { toArray: () => this.objectRows(), rowsWritten: 0 };
    if (query.startsWith('SELECT type, name')) {
      return { toArray: () => this.objectRows().filter(row =>
        row.tbl_name === administrativeWitnessSqliteTable || row.name === administrativeWitnessSqliteTable), rowsWritten: 0 };
    }
    if (query === administrativeWitnessSqliteSchema) {
      if (this.schema) throw new Error('schema already exists');
      this.schema = true;
      return { toArray: () => [], rowsWritten: 0 };
    }
    if (query.startsWith('INSERT INTO posta_administrative_witness_state')) {
      if (!this.schema || this.row) return { toArray: () => [], rowsWritten: 0 };
      this.row = { operation_id: bindings[0], state_json: bindings[1] };
      this.inserts += 1;
      return { toArray: () => [], rowsWritten: 1 };
    }
    if (query.startsWith('SELECT operation_id, state_json')) {
      return { toArray: () => this.row ? [{ ...this.row }] : [], rowsWritten: 0 };
    }
    throw new Error('unexpected statement');
  }
}

function authorization(overrides = {}) {
  const { plan } = fixtureAdministrativeWitness();
  return { format: 1, authorityDomainId: 'cloudflare-rhcursos',
    objectId: 'posta-install-main', witnessId: 'witness-fixture',
    witnessPublicKeySha256, plan, ...overrides };
}

function envelope(value = authorization(), key = adminKeys.privateKey) {
  return { authorization: value,
    signature: sign(null, administrativeWitnessProvisioningBytes(value), key).toString('base64url') };
}

function options(storage, inputEnvelope = envelope(), signReceipt = bytes =>
  sign(null, bytes, witnessKeys.privateKey).toString('base64url')) {
  return { storage, envelope: inputEnvelope, adminPublicKey: adminKeys.publicKey,
    witnessPublicKey: witnessKeys.publicKey,
    expectedAuthorityDomainId: 'cloudflare-rhcursos', expectedObjectId: 'posta-install-main',
    expectedWitnessId: 'witness-fixture', signReceipt };
}

test('signed administrative ceremony creates exact schema and state before signing a receipt', async () => {
  const storage = new ProvisioningStorage();
  let signedAfterCommit = false;
  const result = await provisionExperimentalAdministrativeWitnessSqlite(options(storage, envelope(), (bytes, receipt) => {
    signedAfterCommit = storage.commits === 1 && storage.schema && storage.row !== null;
    assert.deepEqual(bytes, administrativeWitnessProvisioningReceiptBytes(receipt));
    return sign(null, bytes, witnessKeys.privateKey).toString('base64url');
  }));
  assert.equal(signedAfterCommit, true);
  assert.equal(storage.inserts, 1);
  assert.equal(JSON.parse(storage.row.state_json).state, 'PROVISIONED');
  assert.equal(JSON.parse(storage.row.state_json).witnessVersion, '1');
  assert.equal(result.receipt.witnessPublicKeySha256, witnessPublicKeySha256);
  assert.equal(verify(null, administrativeWitnessProvisioningReceiptBytes(result.receipt),
    witnessKeys.publicKey, Buffer.from(result.signature, 'base64url')), true);
  assert.deepEqual({ production: result.production, admission: result.admission,
    ack: result.ack, send: result.send }, { production: false, admission: false, ack: false, send: false });
});

test('the same signed ceremony is idempotent and does not insert twice', async () => {
  const storage = new ProvisioningStorage();
  const signed = envelope();
  const first = await provisionExperimentalAdministrativeWitnessSqlite(options(storage, signed));
  const second = await provisionExperimentalAdministrativeWitnessSqlite(options(storage, signed));
  assert.deepEqual(second, first);
  assert.equal(storage.commits, 2);
  assert.equal(storage.inserts, 1);
});

test('a lost receipt leaves exact state recoverable only with the same authorization', async () => {
  const storage = new ProvisioningStorage();
  const signed = envelope();
  await assert.rejects(provisionExperimentalAdministrativeWitnessSqlite(options(storage, signed, () => {
    throw new Error('synthetic receipt loss');
  })), /unavailable/);
  assert.equal(storage.commits, 1);
  assert.equal(storage.inserts, 1);
  const recovered = await provisionExperimentalAdministrativeWitnessSqlite(options(storage, signed));
  assert.equal(recovered.receipt.operationId, storage.row.operation_id);
  assert.equal(storage.inserts, 1);

  const changed = authorization({ objectId: 'other-object' });
  await assert.rejects(provisionExperimentalAdministrativeWitnessSqlite(options(storage,
    envelope(changed))), /unavailable/);
  assert.equal(storage.inserts, 1);
});

test('identity, signature and exact authorization are checked before storage', async () => {
  const another = generateKeyPairSync('ed25519');
  for (const [signed, changes] of [
    [envelope(authorization({ authorityDomainId: 'other-domain' })), {}],
    [envelope(authorization({ objectId: 'other-object' })), {}],
    [envelope(authorization({ witnessId: 'other-witness' })), {}],
    [envelope(authorization({ witnessPublicKeySha256: '0'.repeat(64) })), {}],
    [envelope(authorization(), another.privateKey), {}],
    [{ ...envelope(), unexpected: true }, {}],
    [envelope(), { expectedObjectId: 'different-pin' }],
  ]) {
    const storage = new ProvisioningStorage();
    await assert.rejects(provisionExperimentalAdministrativeWitnessSqlite({
      ...options(storage, signed), ...changes,
    }), /unavailable/);
    assert.equal(storage.queries.length, 0);
    assert.equal(storage.schema, false);
  }
});

test('preexisting objects, changed state and commit failure never produce a receipt', async () => {
  const extraStorage = new ProvisioningStorage();
  extraStorage.extraObjects = [{ type: 'table', name: 'unexpected', tbl_name: 'unexpected',
    sql: 'CREATE TABLE unexpected(value TEXT)' }];
  let signed = false;
  await assert.rejects(provisionExperimentalAdministrativeWitnessSqlite(options(extraStorage, envelope(), () => {
    signed = true; return 'x';
  })), /unavailable/);
  assert.equal(signed, false);
  assert.equal(extraStorage.schema, false);

  const changedStorage = new ProvisioningStorage();
  await provisionExperimentalAdministrativeWitnessSqlite(options(changedStorage));
  changedStorage.row.state_json = `${changedStorage.row.state_json} `;
  await assert.rejects(provisionExperimentalAdministrativeWitnessSqlite(options(changedStorage)), /unavailable/);
  assert.equal(changedStorage.inserts, 1);

  const failingStorage = new ProvisioningStorage();
  failingStorage.failCommit = true;
  await assert.rejects(provisionExperimentalAdministrativeWitnessSqlite(options(failingStorage)), /unavailable/);
  assert.equal(failingStorage.schema, false);
  assert.equal(failingStorage.row, null);
  assert.equal(failingStorage.inserts, 0);
});

test('a receipt signed by a key other than the authorized witness is never returned', async () => {
  const storage = new ProvisioningStorage();
  const other = generateKeyPairSync('ed25519');
  await assert.rejects(provisionExperimentalAdministrativeWitnessSqlite(options(storage, envelope(), bytes =>
    sign(null, bytes, other.privateKey).toString('base64url'))), /unavailable/);
  assert.equal(storage.commits, 1);
  assert.equal(storage.inserts, 1);
  const recovered = await provisionExperimentalAdministrativeWitnessSqlite(options(storage));
  assert.equal(recovered.receipt.witnessPublicKeySha256, witnessPublicKeySha256);
  assert.equal(storage.inserts, 1);
});

test('production and Lambda contexts refuse provisioning before storage', async () => {
  const storage = new ProvisioningStorage();
  const prepared = options(storage);
  const current = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try { await assert.rejects(provisionExperimentalAdministrativeWitnessSqlite(prepared), /unavailable/); }
  finally { process.env.NODE_ENV = current; }
  assert.equal(storage.queries.length, 0);

  process.env.AWS_LAMBDA_FUNCTION_NAME = 'fixture';
  try { await assert.rejects(provisionExperimentalAdministrativeWitnessSqlite(prepared), /unavailable/); }
  finally { delete process.env.AWS_LAMBDA_FUNCTION_NAME; }
  assert.equal(storage.queries.length, 0);
});
