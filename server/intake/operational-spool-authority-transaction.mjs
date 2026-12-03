// Pure request projection: this module performs no I/O and cannot authorize a
// dispatch. The operational backend must add atomic root/GENV2 guards and a
// verified physical-table binding before using a projected transaction.
import { capturePlainData } from '../plain-data.mjs';
import {
  buildFreshnessReservation,
  buildFreshnessConfirmation,
  buildFreshnessCancellationClaim,
  buildFreshnessCancellationFinalization,
  buildFreshnessRecoveryBarrier,
  buildFreshnessSnapshot,
  buildFreshnessHeadObservation,
  inspectFreshnessSnapshot,
  matchesConfirmedFreshnessHead,
} from './freshness-dynamo-protocol.mjs';
import { captureOperationalSpoolAuthorityRequest } from './operational-spool-authority-protocol.mjs';

const unavailable = () => new Error('spool authority transaction unavailable');
const builders = Object.freeze({
  reserve: buildFreshnessReservation,
  confirm: buildFreshnessConfirmation,
  observe: buildFreshnessSnapshot,
  observeHead: buildFreshnessHeadObservation,
  claimCancellation: buildFreshnessCancellationClaim,
  finalizeCancellation: buildFreshnessCancellationFinalization,
  installRecoveryBarrier: buildFreshnessRecoveryBarrier,
});
function captured(method, options) {
  const value = capturePlainData(options, ['table', 'request']);
  if (Object.keys(value).length !== 2 || typeof value.table !== 'string' ||
      !/^[A-Za-z0-9._-]{3,128}$/.test(value.table)) throw unavailable();
  const request = captureOperationalSpoolAuthorityRequest(method, value.request);
  const { installationId, generationId, epochId } = request.identity;
  // No table, identity or store override can enter through payload.
  return Object.freeze({ table: value.table, installationId, storeId: 'spool', generationId, epochId, ...request.payload });
}
export function buildOperationalSpoolAuthorityTransaction(method, options) {
  const input = captured(method, options);
  if (method === 'discoverPrepared') {
    return { TransactItems: [{ Get: { TableName: input.table, Key: {
      pk: { S: `INSTALL#${input.installationId}#STORE#spool` }, sk: { S: 'STATE' },
    } } }] };
  }
  const builder = Object.hasOwn(builders, method) ? builders[method] : undefined;
  if (!builder) throw unavailable();
  return builder(input);
}
export function inspectOperationalSpoolAuthoritySnapshot(method, options, response) {
  const input = captured(method, options);
  if (method !== 'observe' && method !== 'observeHead') throw unavailable();
  const remoteState = method === 'observe'
    ? inspectFreshnessSnapshot(input, response).remoteState
    : matchesConfirmedFreshnessHead(input, response) ? 'CONFIRMED' : 'UNCERTAIN';
  return Object.freeze({ remoteState, clean: false, admission: false, ack: false });
}
