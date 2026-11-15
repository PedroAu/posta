// HTTPS transport for the coordinator. A response never proves host fencing,
// fresh authority or permission to acknowledge intake. Reconciliation and a
// protected configuration remain the responsibility of the composition.
import { request } from 'node:https';
import { KeyObject } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';
import { createMediatorRequestSigner } from './mediator-request-signer.mjs';
import { parseStrictJson } from './strict-json.mjs';
import { isConsistentDlqSnapshotSummary } from './dlq-session-snapshot.mjs';

const fields = ['operationId', 'operationType', 'expectedVersion', 'previousCommitment', 'previousPosition'];
const dlqMethods = new Set(['dlqObserveSession', 'dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge']);
const methods = ['reserve', 'confirm', 'observe', 'observeHead', 'discoverPrepared', 'claimCancellation', 'finalizeCancellation', 'installRecoveryBarrier', ...dlqMethods];
const states = new Set(['UNCERTAIN', 'PREPARED', 'CANCELLING', 'REJECTED', 'CONFIRMED', 'CANCELLED']);
const unknown = () => Object.freeze({ transport: 'UNKNOWN', remoteState: 'UNCERTAIN', clean: false, admission: false, ack: false });

export function createMediatorClient({ origin, apiId, privateKey, certificatePem, serverCaPem, timeoutMs }) {
  let target;
  try { target = new URL(origin); } catch { throw new Error('mediator client unavailable'); }
  if (target.protocol !== 'https:' || target.username || target.password || target.pathname !== '/' || target.search || target.hash || !(privateKey instanceof KeyObject) || typeof serverCaPem !== 'string' || !serverCaPem || Buffer.byteLength(serverCaPem) > 65536 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('mediator client unavailable');
  const signer = createMediatorRequestSigner({ privateKey, certificatePem, apiId });
  const tlsPrivateKey = privateKey.export({ type: 'pkcs8', format: 'pem' });
  let closed = false, busy = false, uncertain = false, active, activeDone;
  async function call(method, value) {
    const readonly = method === 'observe' || method === 'observeHead' || method === 'discoverPrepared' || method === 'dlqObserveSession';
    if (closed || busy || (uncertain && !readonly)) throw new Error('mediator client unavailable');
    const isDlq = dlqMethods.has(method);
    const noInput = ['discoverPrepared', 'dlqClaimSession', 'dlqObserveSession'].includes(method);
    const captured = capturePlainData(value ?? (noInput ? {} : value), isDlq ? ['reservationId', 'kind'] : [...fields, 'position', 'nextCommitment']);
    const includesConfirmation = method === 'confirm' || method === 'finalizeCancellation' || (method === 'observe' && (Object.hasOwn(captured, 'position') || Object.hasOwn(captured, 'nextCommitment')));
    const names = noInput ? [] : isDlq ? ['reservationId', 'kind'] : method === 'observeHead' ? ['expectedVersion', 'previousPosition', 'previousCommitment'] : includesConfirmation ? [...fields, 'position', 'nextCommitment'] : fields;
    if (Object.keys(captured).length !== names.length || names.some(name => typeof captured[name] !== 'string')) throw new Error('mediator client unavailable');
    if (isDlq && !noInput && (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(captured.reservationId) || !['read', 'recovery', 'send'].includes(captured.kind))) throw new Error('mediator client unavailable');
    const path = `/v1/authority/${method}`;
    const body = JSON.stringify(captured);
    const signature = signer.sign(path, body);
    busy = true;
    let finish;
    activeDone = new Promise(resolve => { finish = resolve; });
    let transportClosed = Promise.resolve();
    try {
      const output = await new Promise((resolve, reject) => {
        let bytes = 0, timer;
        const chunks = [];
        const req = request({ protocol: 'https:', hostname: target.hostname, port: target.port || 443, path, method: 'POST', key: tlsPrivateKey, cert: certificatePem, ca: serverCaPem, rejectUnauthorized: true, minVersion: 'TLSv1.2', agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...signature } }, res => {
          if (res.statusCode !== 200) { res.resume(); reject(new Error('mediator response unavailable')); return; }
          res.on('data', chunk => { bytes += chunk.length; if (bytes > 4096) req.destroy(new Error('response too large')); else chunks.push(chunk); });
          res.on('aborted', () => reject(new Error('response aborted')));
          res.on('error', reject);
          res.on('end', () => resolve(Buffer.concat(chunks)));
        });
        active = req;
        transportClosed = new Promise(resolve => req.once('close', resolve));
        timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
        req.on('error', reject);
        req.on('close', () => clearTimeout(timer));
        if (closed) req.destroy(new Error('closed')); else req.end(body);
      });
      if (closed) throw new Error('mediator client unavailable');
      const value = parseStrictJson(output, { maxBytes: 4096 });
      if (isDlq) {
        if (method === 'dlqObserveSession') {
          const hasOperation = value && Object.hasOwn(value, 'reservationId');
          const expected = hasOperation ? 'ack,admission,clean,head,kind,owner,reservation,reservationId,transport' : 'ack,admission,clean,head,owner,reservation,transport';
          if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== expected || value.transport !== 'RESPONSE_RECEIVED' || value.clean !== false || value.admission !== false || value.ack !== false || !['ABSENT', 'MATCHING', 'OTHER'].includes(value.owner) || !['ABSENT', 'READY', 'PREPARED', 'COMPLETED'].includes(value.head) || !['ABSENT', 'OCCUPIED'].includes(value.reservation) || (hasOperation && (typeof value.reservationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.reservationId) || !['read', 'recovery', 'send'].includes(value.kind)))) throw new Error('mediator response unavailable');
          if (!isConsistentDlqSnapshotSummary(value.head, value.reservation, hasOperation, value.owner)) throw new Error('mediator response unavailable');
          return Object.freeze({ transport: value.transport, owner: value.owner, head: value.head, reservation: value.reservation, ...(hasOperation ? { reservationId: value.reservationId, kind: value.kind } : {}), clean: false, admission: false, ack: false });
        }
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'ack,admission,clean,transport' || value.transport !== 'RESPONSE_RECEIVED' || value.clean !== false || value.admission !== false || value.ack !== false) throw new Error('mediator response unavailable');
        return Object.freeze({ transport: value.transport, clean: false, admission: false, ack: false });
      }
      const hasOperation = value && Object.hasOwn(value, 'operation');
      const expectedKeys = hasOperation ? 'ack,admission,clean,operation,remoteState,transport' : 'ack,admission,clean,remoteState,transport';
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== expectedKeys || value.transport !== 'RESPONSE_RECEIVED' || !states.has(value.remoteState) || value.clean !== false || value.admission !== false || value.ack !== false) throw new Error('mediator response unavailable');
      if (method === 'discoverPrepared' && ['PREPARED', 'CANCELLING'].includes(value.remoteState) && !hasOperation) throw new Error('mediator response unavailable');
      if (hasOperation && (method !== 'discoverPrepared' || !['PREPARED', 'CANCELLING'].includes(value.remoteState) || !value.operation || Object.keys(value.operation).length !== fields.length || fields.some(name => typeof value.operation[name] !== 'string'))) throw new Error('mediator response unavailable');
      const operation = hasOperation ? Object.freeze(Object.fromEntries(fields.map(name => [name, value.operation[name]]))) : undefined;
      return Object.freeze({ transport: value.transport, remoteState: value.remoteState, clean: false, admission: false, ack: false, ...(operation ? { operation } : {}) });
    } catch {
      if (!readonly) uncertain = true;
      return unknown();
    } finally {
      // The response can settle before the local request emits close. This
      // does not attest remote cancellation or ownership of a socket.
      await transportClosed;
      busy = false; active = undefined;
      finish(); activeDone = undefined;
    }
  }
  function close() { closed = true; active?.destroy(new Error('closed')); }
  return Object.freeze({
    ...Object.fromEntries(methods.map(method => [method, value => call(method, value)])),
    close,
    async closeAndWait() {
      close();
      const pending = activeDone;
      if (pending) await pending;
      // A drained local request is not evidence that the remote side stopped.
      return Object.freeze({ closed: true, uncertain, clean: false, admission: false, ack: false });
    },
    status() { return Object.freeze({ closed, busy, uncertain, clean: false, admission: false, ack: false }); },
  });
}
