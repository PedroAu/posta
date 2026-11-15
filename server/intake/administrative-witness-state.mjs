// Pure state transition core for the independent administrative witness in
// ADR-018. A separately authenticated administrative path must provision the
// initial record. This module exposes no HTTP route, storage, signing key or
// production admission and cannot create a record from an ordinary request.
import { capturePlainData } from '../plain-data.mjs';
import { captureSignedWitnessPlan } from './experimental-signed-witness.mjs';

const unavailable = () => new Error('administrative witness unavailable');
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hash = /^[0-9a-f]{64}$/;
const counter = /^(0|[1-9][0-9]{0,19})$/;
const max = (1n << 64n) - 1n;
const stateFields = ['format', 'witnessId', 'witnessVersion', 'authorizationDigest',
  'operationId', 'kind', 'plan', 'state', 'winner'];
const requestFields = ['format', 'request', 'challenge', 'operationId', 'kind', 'winner',
  'minimumWitnessVersion', 'expectedRootVersion', 'expectedBindingDigest'];

function safeCounter(value) {
  if (typeof value !== 'string' || !counter.test(value) || BigInt(value) > max) throw unavailable();
  return value;
}

function safeChallenge(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw unavailable();
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== value) throw unavailable();
  return value;
}

export function captureAdministrativeWitnessRequest(value) {
  let input;
  try { input = capturePlainData(value, requestFields); } catch { throw unavailable(); }
  if (Object.keys(input).length !== requestFields.length || input.format !== 1 ||
      !['reserve', 'observe', 'resolve'].includes(input.request) ||
      !hash.test(input.operationId ?? '') || !['main', 'dlq'].includes(input.kind) ||
      !hash.test(input.expectedBindingDigest ?? '')) throw unavailable();
  safeChallenge(input.challenge);
  safeCounter(input.minimumWitnessVersion);
  safeCounter(input.expectedRootVersion);
  if ((input.request === 'resolve' && !['PENDING', 'BARRIER'].includes(input.winner)) ||
      (input.request !== 'resolve' && input.winner !== null)) throw unavailable();
  return Object.freeze({ ...input });
}

export function captureProvisionedAdministrativeWitnessState(value) {
  let input;
  try { input = capturePlainData(value, stateFields); } catch { throw unavailable(); }
  if (Object.keys(input).length !== stateFields.length || input.format !== 1 ||
      !id.test(input.witnessId ?? '') || !hash.test(input.authorizationDigest ?? '') ||
      !hash.test(input.operationId ?? '') || !['main', 'dlq'].includes(input.kind) ||
      !['PROVISIONED', 'PREPARED', 'RESOLVED'].includes(input.state)) throw unavailable();
  const witnessVersion = safeCounter(input.witnessVersion);
  if (witnessVersion === '0') throw unavailable();
  let plan;
  try { plan = captureSignedWitnessPlan(input.plan); } catch { throw unavailable(); }
  if (plan.operationId !== input.operationId || plan.kind !== input.kind ||
      (input.state === 'RESOLVED' ? !['PENDING', 'BARRIER'].includes(input.winner) : input.winner !== null)) throw unavailable();
  return Object.freeze({ format: 1, witnessId: input.witnessId, witnessVersion,
    authorizationDigest: input.authorizationDigest, operationId: input.operationId,
    kind: input.kind, plan, state: input.state, winner: input.winner });
}

function responseFor(state, request) {
  const identity = state.state === 'PREPARED' || state.winner === 'PENDING'
    ? state.plan.pending : state.plan.barrier;
  return Object.freeze({ format: 1, witnessId: state.witnessId,
    witnessVersion: state.witnessVersion, challenge: request.challenge,
    request: request.request, operationId: state.operationId, kind: state.kind,
    state: state.state, winner: state.winner, installationId: identity.installationId,
    generationId: identity.generationId, epochId: identity.epochId,
    subjectId: identity.subjectId, account: identity.table.account,
    region: identity.table.region, tableName: identity.table.tableName,
    tableId: identity.table.tableId, rootVersion: identity.rootVersion,
    bindingDigest: identity.bindingDigest });
}

// The caller must execute this function and persist nextState in one local
// transaction. Signing and returning response happen only after that durable
// transaction commits. A missing record is always an error: ordinary traffic
// never provisions or recreates an installation.
export function applyAdministrativeWitnessRequest({ current, request: rawRequest }) {
  const state = captureProvisionedAdministrativeWitnessState(current);
  const request = captureAdministrativeWitnessRequest(rawRequest);
  if (request.operationId !== state.operationId || request.kind !== state.kind ||
      request.expectedRootVersion !== state.plan.pending.rootVersion ||
      request.expectedBindingDigest !== state.plan.pending.bindingDigest ||
      BigInt(request.minimumWitnessVersion) > BigInt(state.witnessVersion)) throw unavailable();

  let next = state;
  if (request.request === 'reserve') {
    if (state.state === 'PROVISIONED') {
      if (BigInt(state.witnessVersion) === max) throw unavailable();
      next = Object.freeze({ ...state, witnessVersion: (BigInt(state.witnessVersion) + 1n).toString(), state: 'PREPARED' });
    } else if (state.state !== 'PREPARED') throw unavailable();
  } else if (request.request === 'observe') {
    if (state.state === 'PROVISIONED') throw unavailable();
  } else if (state.state === 'PREPARED') {
    if (BigInt(state.witnessVersion) === max) throw unavailable();
    next = Object.freeze({ ...state, witnessVersion: (BigInt(state.witnessVersion) + 1n).toString(),
      state: 'RESOLVED', winner: request.winner });
  } else if (state.state !== 'RESOLVED' || state.winner !== request.winner) throw unavailable();

  return Object.freeze({ nextState: next, changed: next !== state,
    response: responseFor(next, request), clean: false, admission: false, ack: false, send: false });
}
