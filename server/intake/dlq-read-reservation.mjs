// Experimental persistent receive reservation in the candidate authority
// table. The caller must supply an authenticated, privately owned client and
// table. No TTL, forced unlock, DeleteMessage or production entry point exists.
// A stale or ambiguous reservation requires independently fenced recovery.
import { randomUUID } from 'node:crypto';
import { GetItemCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { singleAttemptRetryStrategy } from './single-attempt-retry.mjs';
import { buildDlqReservationBegin, buildDlqReservationComplete, buildDlqReservationAcknowledge } from './dlq-reservation-protocol.mjs';

export function createExperimentalReservedDlqPoller({ client, table, installationId, poller, timeoutMs }) {
  if (typeof poller?.pollOnce !== 'function') throw new Error('DLQ reservation unavailable');
  const section = createReservationSection({ client, table, installationId, timeoutMs, kind: 'read', operation: () => poller.pollOnce(), valid: result => result && ['empty', 'persisted', 'duplicate'].includes(result.status) && result.clean === false && result.deletePermitted === false, output: result => ({ status: result.status, clean: false, deletePermitted: false }) });
  return Object.freeze({
    pollOnce: section.run,
    close: section.close,
    async closeAndWait() {
      // A poller without a drainable shutdown cannot establish quiescence.
      // Close both admissions before waiting: otherwise a pending receive may
      // hand a body to ingress after shutdown has already been requested.
      const reservationWait = section.closeAndWait();
      if (typeof poller.closeAndWait !== 'function') {
        await reservationWait;
        throw new Error('DLQ shutdown requires reconciliation');
      }
      const [reservationResult, innerResult] = await Promise.allSettled([
        reservationWait, (async () => poller.closeAndWait())(),
      ]);
      if (reservationResult.status !== 'fulfilled' || innerResult.status !== 'fulfilled') throw new Error('DLQ shutdown requires reconciliation');
      const reservation = reservationResult.value, inner = innerResult.value;
      if (inner?.closed !== true || typeof inner.uncertain !== 'boolean' || inner.clean !== false || inner.deletePermitted !== false) throw new Error('DLQ shutdown requires reconciliation');
      return Object.freeze({ closed: true, uncertain: reservation.uncertain || inner.uncertain, clean: false, deletePermitted: false });
    },
  });
}

// A recovery attempt contends for the same reservation before it starts. It
// does not clear an existing reservation or prove that non-cooperating readers
// and old writers are fenced. Quarantine/defer/error leaves it reserved.
export function createExperimentalReservedDlqRecovery({ client, table, installationId, recovery, timeoutMs }) {
  if (typeof recovery?.drain !== 'function') throw new Error('DLQ reservation unavailable');
  const section = createReservationSection({ client, table, installationId, timeoutMs, kind: 'recovery', operation: () => recovery.drain(), valid: result => result && Number.isSafeInteger(result.examined) && result.examined >= 0 && Number.isSafeInteger(result.applied) && result.applied === result.examined && result.quarantined === 0 && !Object.hasOwn(result, 'deferred') && (!Object.hasOwn(result, 'remaining') || (typeof result.remaining === 'boolean' && !(result.examined === 0 && result.remaining))) && result.clean === false && result.httpAcknowledgementPermitted === false, output: result => ({ examined: result.examined, applied: result.applied, quarantined: 0, ...(Object.hasOwn(result, 'remaining') ? { remaining: result.remaining } : {}), clean: false, httpAcknowledgementPermitted: false }) });
  return Object.freeze({ drain: section.run, close: section.close, closeAndWait: section.closeAndWait });
}

// This only serializes cooperating laboratory send flows with DLQ reads and
// recovery. A free reservation is not evidence that the queue is empty, that
// suppressions were replayed, or that the legacy sender is fenced.
export function createExperimentalReservedDlqSend({ client, table, installationId, sendFlow, timeoutMs }) {
  if (typeof sendFlow?.worker !== 'function' || typeof sendFlow?.sesTest !== 'function') throw new Error('DLQ reservation unavailable');
  let pending = null;
  const section = createReservationSection({ client, table, installationId, timeoutMs, kind: 'send', operation: () => sendFlow[pending.method](...pending.args), valid: result => result && result.status === 'accepted', output: () => ({ status: 'accepted' }) });
  const run = async (method, args) => {
    if (pending) throw new Error('DLQ reservation unavailable');
    pending = { method, args };
    try { return await section.run(); } finally { pending = null; }
  };
  return Object.freeze({ worker: (...args) => run('worker', args), sesTest: (...args) => run('sesTest', args), close: section.close });
}

// Point-in-time inspection only. A missing item does not exclude delayed puts,
// prove a drained queue or permit a send, replay, or deletion.
export function createExperimentalDlqReservationInspector({ client, table, installationId, timeoutMs }) {
  const section = createReservationSection({ client, table, installationId, timeoutMs });
  return Object.freeze({ inspect: section.inspect, inspectOperation: section.inspectOperation, inspectLatest: section.inspectLatest, close: section.close });
}

const reservationIdValid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

function createReservationSection({ client, table, installationId, timeoutMs, kind, operation, valid, output }) {
  if (process.env.NODE_ENV === 'production' || !client || typeof client.send !== 'function' || typeof client.config?.maxAttempts !== 'function' || typeof client.config?.retryStrategy !== 'function' || typeof table !== 'string' || !/^[A-Za-z0-9_.-]{3,255}$/.test(table) || typeof installationId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(installationId) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('DLQ reservation unavailable');
  const key = { pk: { S: `DLQ#${installationId}` }, sk: { S: 'READ_RESERVATION' } };
  const headKey = { pk: key.pk, sk: { S: 'LATEST_OPERATION' } };
  let busy = false, poisoned = false, closed = false, activeRun = null;
  const pendingRequests = new Set();
  const check = () => { if (closed || poisoned || process.env.NODE_ENV === 'production') throw new Error('DLQ reservation unavailable'); };
  async function request(command) {
    const controller = new AbortController();
    let timer;
    try {
      const requestWork = Promise.resolve().then(async () => {
        if (await client.config.maxAttempts() !== 1 || await client.config.retryStrategy() !== singleAttemptRetryStrategy || controller.signal.aborted) throw new Error('DLQ reservation unavailable');
        check();
        return client.send(command, { abortSignal: controller.signal });
      });
      pendingRequests.add(requestWork);
      requestWork.then(() => pendingRequests.delete(requestWork), () => pendingRequests.delete(requestWork));
      const result = await Promise.race([
        requestWork,
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs); }),
      ]);
      check();
      if (result?.$metadata?.httpStatusCode !== 200) throw new Error('DLQ reservation unavailable');
      return result;
    } finally { clearTimeout(timer); }
  }
  return Object.freeze({
    async run() {
      check();
      if (busy) throw new Error('DLQ reservation unavailable');
      busy = true;
      let finish;
      activeRun = new Promise(resolve => { finish = resolve; });
      let id;
      try {
        id = randomUUID();
        const transition = { table, installationId, reservationId: id, kind };
        await request(new TransactWriteItemsCommand(buildDlqReservationBegin(transition)));
        check();
        const result = await operation();
        check();
        if (!valid(result)) throw new Error('DLQ reservation unavailable');
        const projected = Object.freeze(output(result));
        await request(new TransactWriteItemsCommand(buildDlqReservationComplete(transition)));
        check();
        // Only the process which received completion confirmation may attempt
        // this second transition. A crash before it leaves COMPLETED blocked.
        await request(new TransactWriteItemsCommand(buildDlqReservationAcknowledge(transition)));
        // A close can occur after request validation but before this outer
        // continuation; the confirmed remote transition is not local success.
        check();
        return projected;
      } catch {
        poisoned = true;
        const error = new Error('DLQ reservation requires reconciliation');
        if (id) error.reservationId = id;
        throw error;
      } finally { busy = false; activeRun = null; finish(); }
    },
    async inspect() {
      check();
      if (busy) throw new Error('DLQ reservation unavailable');
      busy = true;
      try {
        const result = await request(new GetItemCommand({ TableName: table, Key: key, ConsistentRead: true }));
        if (result.Item === undefined) return Object.freeze({ status: 'absent', clean: false, admission: false });
        const item = result.Item;
        if (!item || Object.keys(item).sort().join(',') !== 'installation_id,operation_kind,pk,protocol,reservation_id,sk' || item.pk?.S !== key.pk.S || item.sk?.S !== key.sk.S || item.installation_id?.S !== installationId || item.protocol?.N !== '4' || !['read', 'recovery', 'send'].includes(item.operation_kind?.S) || !reservationIdValid(item.reservation_id?.S)) throw new Error('DLQ reservation unavailable');
        return Object.freeze({ status: 'occupied', kind: item.operation_kind.S, reservationId: item.reservation_id.S, clean: false, admission: false });
      } catch { poisoned = true; throw new Error('DLQ reservation inspection unavailable'); }
      finally { busy = false; }
    },
    async inspectOperation(id) {
      check();
      if (busy || !reservationIdValid(id)) throw new Error('DLQ reservation unavailable');
      busy = true;
      try {
        const operationKey = { pk: key.pk, sk: { S: `OP#${id}` } };
        const result = await request(new GetItemCommand({ TableName: table, Key: operationKey, ConsistentRead: true }));
        if (result.Item === undefined) return Object.freeze({ status: 'absent', clean: false, admission: false });
        const item = result.Item;
        if (!item || Object.keys(item).sort().join(',') !== 'installation_id,operation_kind,pk,protocol,reservation_id,sk,state' || item.pk?.S !== operationKey.pk.S || item.sk?.S !== operationKey.sk.S || item.installation_id?.S !== installationId || item.reservation_id?.S !== id || item.protocol?.N !== '4' || !['read', 'recovery', 'send'].includes(item.operation_kind?.S) || !['PREPARED', 'COMPLETED', 'ACKNOWLEDGED'].includes(item.state?.S)) throw new Error('DLQ reservation unavailable');
        return Object.freeze({ status: item.state.S, kind: item.operation_kind.S, reservationId: id, clean: false, admission: false });
      } catch { poisoned = true; throw new Error('DLQ reservation inspection unavailable'); }
      finally { busy = false; }
    },
    async inspectLatest() {
      check();
      if (busy) throw new Error('DLQ reservation unavailable');
      busy = true;
      try {
        const result = await request(new GetItemCommand({ TableName: table, Key: headKey, ConsistentRead: true }));
        if (result.Item === undefined) return Object.freeze({ status: 'absent', clean: false, admission: false });
        const item = result.Item;
        if (item && Object.keys(item).sort().join(',') === 'installation_id,pk,protocol,sk,state' && item.pk?.S === headKey.pk.S && item.sk?.S === headKey.sk.S && item.installation_id?.S === installationId && item.protocol?.N === '4' && item.state?.S === 'READY') return Object.freeze({ status: 'READY', clean: false, admission: false });
        if (!item || Object.keys(item).sort().join(',') !== 'installation_id,operation_kind,pk,protocol,reservation_id,sk,state' || item.pk?.S !== headKey.pk.S || item.sk?.S !== headKey.sk.S || item.installation_id?.S !== installationId || !reservationIdValid(item.reservation_id?.S) || item.protocol?.N !== '4' || !['read', 'recovery', 'send'].includes(item.operation_kind?.S) || !['READY', 'PREPARED', 'COMPLETED'].includes(item.state?.S)) throw new Error('DLQ reservation unavailable');
        return Object.freeze({ status: item.state.S, kind: item.operation_kind.S, reservationId: item.reservation_id.S, clean: false, admission: false });
      } catch { poisoned = true; throw new Error('DLQ reservation inspection unavailable'); }
      finally { busy = false; }
    },
    close() { closed = true; },
    async closeAndWait() {
      const interrupted = busy || pendingRequests.size > 0;
      closed = true;
      if (activeRun) await activeRun;
      // Timeout/abort is not cancellation. Retain ownership while the SDK or
      // its async configuration is still settling, including late responses.
      while (pendingRequests.size) await Promise.allSettled([...pendingRequests]);
      return Object.freeze({ closed: true, uncertain: poisoned || interrupted, clean: false, deletePermitted: false });
    },
  });
}
