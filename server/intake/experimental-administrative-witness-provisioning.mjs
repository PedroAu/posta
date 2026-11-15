// Separate laboratory-only provisioning ceremony for the administrative
// witness evaluated by ADR-018. It is intentionally not reachable through the
// ordinary exchange adapter and refuses production and Lambda. The trusted
// domain/object identity and administrative public key must come from outside
// the signed request; this module does not establish their custody.
import { createHash, KeyObject, verify } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';
import { captureProvisionedAdministrativeWitnessState } from './administrative-witness-state.mjs';
import {
  administrativeWitnessSqliteSchema,
  administrativeWitnessSqliteTable,
  serializeAdministrativeWitnessState,
  verifyAdministrativeWitnessSqliteSchema,
} from './experimental-administrative-witness-sqlite.mjs';
import { captureSignedWitnessPlan } from './experimental-signed-witness.mjs';

const unavailable = () => new Error('administrative witness provisioning unavailable');
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hash = /^[0-9a-f]{64}$/;
const authorizationFields = ['format', 'authorityDomainId', 'objectId', 'witnessId',
  'witnessPublicKeySha256', 'plan'];
const receiptFields = ['format', 'authorityDomainId', 'objectId', 'witnessId', 'operationId',
  'kind', 'witnessPublicKeySha256', 'schemaSha256', 'authorizationDigest', 'stateSha256'];
const inspectObjects = "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name";
const insertState = `INSERT INTO ${administrativeWitnessSqliteTable}(singleton, operation_id, state_json) VALUES (1, ?, ?)`;
const selectState = `SELECT operation_id, state_json FROM ${administrativeWitnessSqliteTable} WHERE singleton = 1`;
const schemaSha256 = createHash('sha256').update(administrativeWitnessSqliteSchema).digest('hex');

function activeLaboratory() {
  return process.env.NODE_ENV === 'test' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
}

function canonicalSignature(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(value)) throw unavailable();
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== 64 || bytes.toString('base64url') !== value) throw unavailable();
  return bytes;
}

function captureAuthorization(value) {
  let input;
  try { input = capturePlainData(value, authorizationFields); } catch { throw unavailable(); }
  if (Object.keys(input).length !== authorizationFields.length || input.format !== 1 ||
      !id.test(input.authorityDomainId ?? '') || !id.test(input.objectId ?? '') ||
      !id.test(input.witnessId ?? '') || !hash.test(input.witnessPublicKeySha256 ?? '')) throw unavailable();
  let plan;
  try { plan = captureSignedWitnessPlan(input.plan); } catch { throw unavailable(); }
  return Object.freeze({ format: 1, authorityDomainId: input.authorityDomainId,
    objectId: input.objectId, witnessId: input.witnessId,
    witnessPublicKeySha256: input.witnessPublicKeySha256, plan });
}

export function administrativeWitnessProvisioningBytes(value) {
  const authorization = captureAuthorization(value);
  return Buffer.from(JSON.stringify(['posta/administrative-witness-provisioning/ed25519/v1',
    schemaSha256, authorization.authorityDomainId, authorization.objectId,
    authorization.witnessId, authorization.witnessPublicKeySha256, authorization.plan]), 'utf8');
}

function captureReceipt(value) {
  let receipt;
  try { receipt = capturePlainData(value, receiptFields); } catch { throw unavailable(); }
  if (Object.keys(receipt).length !== receiptFields.length || receipt.format !== 1 ||
      !id.test(receipt.authorityDomainId ?? '') || !id.test(receipt.objectId ?? '') ||
      !id.test(receipt.witnessId ?? '') || !hash.test(receipt.operationId ?? '') ||
      !['main', 'dlq'].includes(receipt.kind) || !hash.test(receipt.schemaSha256 ?? '') ||
      !hash.test(receipt.witnessPublicKeySha256 ?? '') || !hash.test(receipt.authorizationDigest ?? '') ||
      !hash.test(receipt.stateSha256 ?? '')) throw unavailable();
  return Object.freeze({ ...receipt });
}

export function administrativeWitnessProvisioningReceiptBytes(value) {
  const receipt = captureReceipt(value);
  return Buffer.from(JSON.stringify(['posta/administrative-witness-provisioning-receipt/ed25519/v1',
    ...receiptFields.map(field => receipt[field])]), 'utf8');
}

function exactRows(cursor) {
  if (!cursor || typeof cursor.toArray !== 'function') throw unavailable();
  const rows = cursor.toArray();
  if (!Array.isArray(rows)) throw unavailable();
  return rows;
}

function verifyOnlyWitnessObject(rows) {
  if (rows.length !== 1) throw unavailable();
  const row = rows[0];
  if (!row || Object.getPrototypeOf(row) !== Object.prototype || Reflect.ownKeys(row).length !== 4 ||
      row.type !== 'table' || row.name !== administrativeWitnessSqliteTable ||
      row.tbl_name !== administrativeWitnessSqliteTable || row.sql !== administrativeWitnessSqliteSchema) throw unavailable();
}

function existingState(storage) {
  const rows = exactRows(storage.sql.exec(selectState));
  if (rows.length !== 1) throw unavailable();
  const row = rows[0];
  if (!row || Object.getPrototypeOf(row) !== Object.prototype || Reflect.ownKeys(row).length !== 2 ||
      typeof row.operation_id !== 'string' || typeof row.state_json !== 'string') throw unavailable();
  return row;
}

export async function provisionExperimentalAdministrativeWitnessSqlite(options) {
  let input;
  try { input = capturePlainData(options, ['storage', 'envelope', 'adminPublicKey', 'witnessPublicKey',
    'expectedAuthorityDomainId', 'expectedObjectId', 'expectedWitnessId', 'signReceipt']); } catch { throw unavailable(); }
  if (!activeLaboratory() || Object.keys(input).length !== 8 || !input.storage ||
      typeof input.storage !== 'object' || typeof input.storage.transactionSync !== 'function' ||
      !input.storage.sql || typeof input.storage.sql.exec !== 'function' ||
      !(input.adminPublicKey instanceof KeyObject) || input.adminPublicKey.type !== 'public' ||
      input.adminPublicKey.asymmetricKeyType !== 'ed25519' ||
      !(input.witnessPublicKey instanceof KeyObject) || input.witnessPublicKey.type !== 'public' ||
      input.witnessPublicKey.asymmetricKeyType !== 'ed25519' ||
      !id.test(input.expectedAuthorityDomainId ?? '') || !id.test(input.expectedObjectId ?? '') ||
      !id.test(input.expectedWitnessId ?? '') || typeof input.signReceipt !== 'function') throw unavailable();
  let envelope;
  try { envelope = capturePlainData(input.envelope, ['authorization', 'signature']); } catch { throw unavailable(); }
  if (Object.keys(envelope).length !== 2) throw unavailable();
  const authorization = captureAuthorization(envelope.authorization);
  const witnessPublicKeySha256 = createHash('sha256').update(input.witnessPublicKey.export({
    type: 'spki', format: 'der' })).digest('hex');
  if (authorization.authorityDomainId !== input.expectedAuthorityDomainId ||
      authorization.objectId !== input.expectedObjectId || authorization.witnessId !== input.expectedWitnessId ||
      authorization.witnessPublicKeySha256 !== witnessPublicKeySha256) throw unavailable();
  const authorizationBytes = administrativeWitnessProvisioningBytes(authorization);
  const adminSignature = canonicalSignature(envelope.signature);
  if (!verify(null, authorizationBytes, input.adminPublicKey, adminSignature)) throw unavailable();
  const authorizationDigest = createHash('sha256').update(authorizationBytes).digest('hex');
  const state = captureProvisionedAdministrativeWitnessState({ format: 1,
    witnessId: authorization.witnessId, witnessVersion: '1', authorizationDigest,
    operationId: authorization.plan.operationId, kind: authorization.plan.kind,
    plan: authorization.plan, state: 'PROVISIONED', winner: null });
  const stateBytes = serializeAdministrativeWitnessState(state);
  const stateSha256 = createHash('sha256').update(stateBytes).digest('hex');
  const receipt = captureReceipt({ format: 1, authorityDomainId: authorization.authorityDomainId,
    objectId: authorization.objectId, witnessId: authorization.witnessId,
    operationId: authorization.plan.operationId, kind: authorization.plan.kind,
    witnessPublicKeySha256, schemaSha256, authorizationDigest, stateSha256 });
  try {
    const committed = input.storage.transactionSync(() => {
      const objects = exactRows(input.storage.sql.exec(inspectObjects));
      if (objects.length === 0) {
        input.storage.sql.exec(administrativeWitnessSqliteSchema);
        const inserted = input.storage.sql.exec(insertState, state.operationId, stateBytes);
        if (!inserted || inserted.rowsWritten !== 1) throw unavailable();
      } else {
        verifyOnlyWitnessObject(objects);
        verifyAdministrativeWitnessSqliteSchema(input.storage);
        const existing = existingState(input.storage);
        if (existing.operation_id !== state.operationId || existing.state_json !== stateBytes) throw unavailable();
      }
      verifyOnlyWitnessObject(exactRows(input.storage.sql.exec(inspectObjects)));
      verifyAdministrativeWitnessSqliteSchema(input.storage);
      const persisted = existingState(input.storage);
      if (persisted.operation_id !== state.operationId || persisted.state_json !== stateBytes) throw unavailable();
      return receipt;
    });
    if (!committed || typeof committed !== 'object' || typeof committed.then === 'function' ||
        Reflect.ownKeys(committed).length !== receiptFields.length) throw unavailable();
    const receiptBytes = administrativeWitnessProvisioningReceiptBytes(committed);
    const signatureBytes = canonicalSignature(await input.signReceipt(receiptBytes, committed));
    if (!verify(null, receiptBytes, input.witnessPublicKey, signatureBytes)) throw unavailable();
    const signature = signatureBytes.toString('base64url');
    if (!activeLaboratory()) throw unavailable();
    return Object.freeze({ receipt: committed, signature, production: false,
      admission: false, ack: false, send: false });
  } catch {
    throw unavailable();
  }
}
