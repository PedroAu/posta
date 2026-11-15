// Isolated candidate for the SQLite-backed Durable Object evaluated by
// ADR-018. It deliberately has no schema creation or provisioning path: an
// independently authenticated administrative ceremony must create the table
// and canonical record before ordinary traffic can use it. Production and
// Lambda remain refused until that boundary and anti-rollback controls exist.
import {
  applyAdministrativeWitnessRequest,
  captureAdministrativeWitnessRequest,
  captureProvisionedAdministrativeWitnessState,
} from './administrative-witness-state.mjs';
import { signedWitnessResponseBytes } from './experimental-signed-witness.mjs';
import {
  isOperationalAdministrativeWitnessMode,
} from './operational-administrative-witness-mode.mjs';

const unavailable = () => new Error('administrative witness sqlite unavailable');
const branded = new WeakSet();
const operationalBranded = new WeakSet();
const witnessIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const administrativeWitnessSqliteTable = 'posta_administrative_witness_state';
export const administrativeWitnessSqliteSchema = `CREATE TABLE ${administrativeWitnessSqliteTable}(
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  operation_id TEXT NOT NULL,
  state_json TEXT NOT NULL
) STRICT`;
const selectSchema = 'SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE tbl_name = ? OR name = ? ORDER BY type, name';
const selectState = 'SELECT state_json FROM posta_administrative_witness_state WHERE operation_id = ? LIMIT 2';
const updateState = 'UPDATE posta_administrative_witness_state SET state_json = ? WHERE operation_id = ? AND state_json = ?';

function activeLaboratory() {
  return process.env.NODE_ENV === 'test' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
}

function activeMode(mode) {
  return mode === undefined ? activeLaboratory() :
    isOperationalAdministrativeWitnessMode(mode);
}

export function serializeAdministrativeWitnessState(value) {
  const state = captureProvisionedAdministrativeWitnessState(value);
  return JSON.stringify(state);
}

function exactRow(row, fields) {
  return row && Object.getPrototypeOf(row) === Object.prototype &&
    Reflect.ownKeys(row).length === fields.length && fields.every(field => Object.hasOwn(row, field));
}

export function verifyAdministrativeWitnessSqliteSchema(storage) {
  const cursor = storage.sql.exec(selectSchema, administrativeWitnessSqliteTable, administrativeWitnessSqliteTable);
  if (!cursor || typeof cursor.toArray !== 'function') throw unavailable();
  const rows = cursor.toArray();
  if (!Array.isArray(rows) || rows.length !== 1 || !exactRow(rows[0], ['type', 'name', 'tbl_name', 'sql'])) throw unavailable();
  const row = rows[0];
  if (row.type !== 'table' || row.name !== administrativeWitnessSqliteTable ||
      row.tbl_name !== administrativeWitnessSqliteTable || row.sql !== administrativeWitnessSqliteSchema) throw unavailable();
}

function readCanonicalState(storage, operationId, expectedWitnessId) {
  const cursor = storage.sql.exec(selectState, operationId);
  if (!cursor || typeof cursor.toArray !== 'function') throw unavailable();
  const rows = cursor.toArray();
  if (!Array.isArray(rows) || rows.length !== 1) throw unavailable();
  const row = rows[0];
  if (!exactRow(row, ['state_json']) || typeof row.state_json !== 'string') throw unavailable();
  let parsed;
  try { parsed = JSON.parse(row.state_json); } catch { throw unavailable(); }
  const state = captureProvisionedAdministrativeWitnessState(parsed);
  if (serializeAdministrativeWitnessState(state) !== row.state_json || state.operationId !== operationId ||
      state.witnessId !== expectedWitnessId) throw unavailable();
  return Object.freeze({ state, bytes: row.state_json });
}

function canonicalSignature(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(value)) throw unavailable();
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== 64 || bytes.toString('base64url') !== value) throw unavailable();
  return value;
}

function createAdministrativeWitnessSqlite({ storage, signResponse, expectedWitnessId }, mode) {
  if (!activeMode(mode) || !storage || typeof storage !== 'object' ||
      typeof storage.transactionSync !== 'function' || !storage.sql ||
      typeof storage.sql.exec !== 'function' || typeof signResponse !== 'function' ||
      !witnessIdPattern.test(expectedWitnessId ?? '')) throw unavailable();
  let closed = false;
  let busy = false;
  let uncertain = false;

  const adapter = Object.freeze({
    async exchange(rawRequest) {
      if (!activeMode(mode) || closed || busy) throw unavailable();
      busy = true;
      try {
        const request = captureAdministrativeWitnessRequest(rawRequest);
        const committed = storage.transactionSync(() => {
          verifyAdministrativeWitnessSqliteSchema(storage);
          const current = readCanonicalState(storage, request.operationId, expectedWitnessId);
          const applied = applyAdministrativeWitnessRequest({ current: current.state, request });
          if (applied.changed) {
            const nextBytes = serializeAdministrativeWitnessState(applied.nextState);
            const cursor = storage.sql.exec(updateState, nextBytes, request.operationId, current.bytes);
            if (!cursor || cursor.rowsWritten !== 1) throw unavailable();
          }
          return Object.freeze({ response: applied.response });
        });
        if (!committed || typeof committed !== 'object' || typeof committed.then === 'function' ||
            Reflect.ownKeys(committed).length !== 1) throw unavailable();
        const response = committed.response;
        const signature = canonicalSignature(await signResponse(signedWitnessResponseBytes(response), response));
        if (!activeMode(mode) || closed) throw unavailable();
        uncertain = false;
        return Object.freeze({ response, signature });
      } catch {
        uncertain = true;
        throw unavailable();
      } finally {
        busy = false;
      }
    },
    status() {
      return Object.freeze({ closed, busy, uncertain, provision: false, clean: false,
        admission: false, ack: false, send: false });
    },
    close() {
      closed = true;
      return Object.freeze({ closed: true, uncertain, clean: false, admission: false, ack: false, send: false });
    },
  });
  (mode === undefined ? branded : operationalBranded).add(adapter);
  return adapter;
}

export function createExperimentalAdministrativeWitnessSqlite(options) {
  return createAdministrativeWitnessSqlite(options, undefined);
}

export function createOperationalAdministrativeWitnessSqlite(mode, options) {
  if (!isOperationalAdministrativeWitnessMode(mode)) throw unavailable();
  return createAdministrativeWitnessSqlite(options, mode);
}

export function isExperimentalAdministrativeWitnessSqlite(value) {
  return branded.has(value);
}

export function isOperationalAdministrativeWitnessSqlite(value) {
  return operationalBranded.has(value);
}
