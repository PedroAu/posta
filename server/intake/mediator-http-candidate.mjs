// Candidate Lambda HTTP boundary: API Gateway and Lambda invocation policy must
// be provisioned and audited before requestContext can be trusted. This module
// deliberately refuses production and does not implement host fencing.
import { constants, createHash, X509Certificate, timingSafeEqual, verify } from 'node:crypto';
import { parseStrictJson } from './strict-json.mjs';
import { isConsistentDlqSnapshotSummary } from './dlq-session-snapshot.mjs';

const fields = ['operationId', 'operationType', 'expectedVersion', 'previousCommitment', 'previousPosition'];
const routes = Object.freeze({ reserve: 'reserve', confirm: 'confirm', observe: 'observe', observeHead: 'observeHead', discoverPrepared: 'discoverPrepared', claimCancellation: 'claimCancellation', finalizeCancellation: 'finalizeCancellation', installRecoveryBarrier: 'installRecoveryBarrier' });
const dlqRoutes = Object.freeze({ dlqObserveSession: 'observeSession', dlqClaimSession: 'claimSession', dlqBegin: 'begin', dlqComplete: 'complete', dlqAcknowledge: 'acknowledge' });
const pathPattern = /^\/v1\/authority\/(reserve|confirm|observe|observeHead|discoverPrepared|claimCancellation|finalizeCancellation|installRecoveryBarrier|dlqObserveSession|dlqClaimSession|dlqBegin|dlqComplete|dlqAcknowledge)$/;
const response = (statusCode, body) => ({ statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(body) });

// Both parties sign the exact UTF-8 body, route and API identity. Operation
// IDs and the DynamoDB conditional version still handle replay and races.
export function mediatorRequestSigningBytes(apiId, path, body) {
  if (typeof apiId !== 'string' || !/^[a-z0-9]{5,20}$/.test(apiId) || typeof path !== 'string' || !pathPattern.test(path) || typeof body !== 'string' || Buffer.byteLength(body) > 8192 || Buffer.from(body, 'utf8').toString('utf8') !== body) throw new Error('mediator request unavailable');
  const digest = createHash('sha256').update(body, 'utf8').digest('hex');
  return Buffer.from(JSON.stringify(['posta/mediator-request/v1', apiId, 'POST', path, digest]));
}

export function createExperimentalMediatorHandler({ authority, dlqAuthority, certificateSha256, apiId }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('mediator unavailable');
  return createMediatorHandler({ authority, dlqAuthority, certificateSha256, apiId }, () => process.env.NODE_ENV !== 'production' && !process.env.AWS_LAMBDA_FUNCTION_NAME);
}

export function createOperationalMediatorHandler({ authority, dlqAuthority, certificateSha256, apiId }) {
  if (process.env.NODE_ENV !== 'production' || !process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('mediator unavailable');
  return createMediatorHandler({ authority, dlqAuthority, certificateSha256, apiId }, () => process.env.NODE_ENV === 'production' && Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME));
}

function createMediatorHandler({ authority, dlqAuthority, certificateSha256, apiId }, runtimeAllowed) {
  if (!runtimeAllowed() || !authority || typeof certificateSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(certificateSha256) || typeof apiId !== 'string' || !/^[a-z0-9]{5,20}$/.test(apiId)) throw new Error('mediator unavailable');
  const expected = Buffer.from(certificateSha256, 'hex');
  return async event => {
    if (!runtimeAllowed()) return response(503, { error: 'unavailable' });
    try {
      const context = event?.requestContext;
      if (event?.version !== '2.0' || context?.apiId !== apiId || context?.http?.method !== 'POST' || event?.isBase64Encoded !== false) return response(403, { error: 'unavailable' });
      const certificate = context?.authentication?.clientCert?.clientCertPem;
      if (typeof certificate !== 'string' || Buffer.byteLength(certificate) > 16384) return response(403, { error: 'unavailable' });
      const parsedCertificate = new X509Certificate(certificate);
      const now = Date.now();
      const starts = Date.parse(parsedCertificate.validFrom);
      const expires = Date.parse(parsedCertificate.validTo);
      if (!Number.isFinite(now) || !Number.isFinite(starts) || !Number.isFinite(expires) || now < starts || now >= expires) return response(403, { error: 'unavailable' });
      const actual = Buffer.from(parsedCertificate.fingerprint256.replaceAll(':', ''), 'hex');
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return response(403, { error: 'unavailable' });
      const route = event.rawPath?.match(pathPattern)?.[1];
      const isDlq = Object.hasOwn(dlqRoutes, route ?? '');
      const target = isDlq ? dlqAuthority : authority;
      const method = isDlq ? dlqRoutes[route] : routes[route];
      if (!route || typeof target?.[method] !== 'function' || typeof event.body !== 'string') return response(404, { error: 'unavailable' });
      const encoded = event.headers?.['x-posta-signature'];
      const key = parsedCertificate.publicKey;
      if (key.asymmetricKeyType !== 'rsa' || !Number.isSafeInteger(key.asymmetricKeyDetails?.modulusLength) || key.asymmetricKeyDetails.modulusLength < 2048 || key.asymmetricKeyDetails.modulusLength > 4096 || typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{342,683}$/.test(encoded)) return response(403, { error: 'unavailable' });
      const signature = Buffer.from(encoded, 'base64url');
      if (signature.toString('base64url') !== encoded || !verify('sha256', mediatorRequestSigningBytes(apiId, event.rawPath, event.body), { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, signature)) return response(403, { error: 'unavailable' });
      const input = parseStrictJson(Buffer.from(event.body), { maxBytes: 8192 });
      if (isDlq) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) return response(400, { error: 'invalid request' });
        if (['dlqClaimSession', 'dlqObserveSession'].includes(route) ? Object.keys(input).length !== 0 : Object.keys(input).sort().join(',') !== 'kind,reservationId' || typeof input.reservationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.reservationId) || !['read', 'recovery', 'send'].includes(input.kind)) return response(400, { error: 'invalid request' });
        const result = await target[method](input);
        if (!result || result.clean !== false || result.admission !== false || result.ack !== false || !['UNKNOWN', 'RESPONSE_RECEIVED'].includes(result.transport)) throw new Error('authority unavailable');
        if (route === 'dlqObserveSession' && result.transport === 'RESPONSE_RECEIVED') {
          if (!['ABSENT', 'MATCHING', 'OTHER'].includes(result.owner) || !['ABSENT', 'READY', 'PREPARED', 'COMPLETED'].includes(result.head) || !['ABSENT', 'OCCUPIED'].includes(result.reservation) || (result.reservationId !== undefined && (typeof result.reservationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(result.reservationId) || !['read', 'recovery', 'send'].includes(result.kind))) || (result.reservationId === undefined && result.kind !== undefined)) throw new Error('authority unavailable');
          if (!isConsistentDlqSnapshotSummary(result.head, result.reservation, result.reservationId !== undefined, result.owner)) throw new Error('authority unavailable');
          return response(200, { transport: result.transport, owner: result.owner, head: result.head, reservation: result.reservation, ...(result.reservationId ? { reservationId: result.reservationId, kind: result.kind } : {}), clean: false, admission: false, ack: false });
        }
        return response(result.transport === 'UNKNOWN' ? 503 : 200, { transport: result.transport, clean: false, admission: false, ack: false });
      }
      const includesConfirmation = route === 'confirm' || route === 'finalizeCancellation' || (route === 'observe' && (Object.hasOwn(input ?? {}, 'position') || Object.hasOwn(input ?? {}, 'nextCommitment')));
      const names = route === 'observeHead' ? ['expectedVersion', 'previousPosition', 'previousCommitment'] : route === 'discoverPrepared' ? [] : includesConfirmation ? [...fields, 'position', 'nextCommitment'] : fields;
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== names.length || names.some(name => !Object.hasOwn(input, name))) return response(400, { error: 'invalid request' });
      const result = await target[method](input);
      if (!result || result.clean !== false || result.admission !== false || result.ack !== false || !['UNKNOWN', 'RESPONSE_RECEIVED'].includes(result.transport)) throw new Error('authority unavailable');
      let operation;
      if (route === 'discoverPrepared' && ['PREPARED', 'CANCELLING'].includes(result.remoteState) && !Object.hasOwn(result, 'operation')) throw new Error('authority unavailable');
      if (Object.hasOwn(result, 'operation')) {
        if (route !== 'discoverPrepared' || !['PREPARED', 'CANCELLING'].includes(result.remoteState) || !result.operation || Object.keys(result.operation).length !== fields.length || fields.some(name => typeof result.operation[name] !== 'string')) throw new Error('authority unavailable');
        operation = Object.fromEntries(fields.map(name => [name, result.operation[name]]));
      }
      return response(result.transport === 'UNKNOWN' ? 503 : 200, { transport: result.transport, remoteState: result.remoteState, clean: false, admission: false, ack: false, ...(operation ? { operation } : {}) });
    } catch { return response(503, { error: 'unavailable' }); }
  };
}
