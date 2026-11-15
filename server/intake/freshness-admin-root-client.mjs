// Experimental client: no method grants admission or establishes containment.
import { TransactGetItemsCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { buildFreshnessRootInitialProvision, buildFreshnessRootInitialBarrier, buildFreshnessRootInitialBarrierObservation, parseFreshnessRootInitialBarrierObservation, buildFreshnessRootRetire, buildFreshnessRootAdvance, buildFreshnessRootAdvanceObservation, parseFreshnessRootAdvanceObservation, buildFreshnessRootRecoveryBarrier, buildFreshnessRootObservation, parseFreshnessRootObservation, buildFreshnessRootRecoveryObservation, parseFreshnessRootRecoveryObservation } from './freshness-admin-root-protocol.mjs';
import { captureFreshnessTableAnchor, inspectFreshnessTable } from './freshness-table-inspection.mjs';
import { singleAttemptRetryStrategy } from './single-attempt-retry.mjs';

const unavailable = () => new Error('freshness administration unavailable');
const unknown = () => Object.freeze({ transport: 'UNKNOWN', clean: false, admission: false, ack: false });
export function createExperimentalFreshnessRootAdministrator({ client, anchor, timeoutMs }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof client?.send !== 'function' || typeof client.config?.maxAttempts !== 'function' || typeof client.config?.retryStrategy !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw unavailable();
  const bound = captureFreshnessTableAnchor(anchor);
  let closed = false, uncertain = false, busy = false, active, activeController;
  const pending = new Set();
  const sameTable = value => value?.table && ['account', 'region', 'tableName', 'tableId'].every(key => value.table[key] === bound[key]);
  async function execute(command, decode, readonly) {
    if (closed || busy || (!readonly && uncertain) || pending.size || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw unavailable();
    busy = true;
    const controller = new AbortController(); activeController = controller;
    let finish, timer;
    active = new Promise(resolve => { finish = resolve; });
    const guarded = { async send(request, options) {
      if (closed || controller.signal.aborted || await client.config.maxAttempts() !== 1 || await client.config.retryStrategy() !== singleAttemptRetryStrategy) throw unavailable();
      if (closed || controller.signal.aborted) throw unavailable();
      const signal = options?.abortSignal ? AbortSignal.any([controller.signal, options.abortSignal]) : controller.signal;
      const actual = Promise.resolve().then(() => client.send(request, { abortSignal: signal }));
      pending.add(actual);
      actual.then(() => pending.delete(actual), () => pending.delete(actual));
      return actual;
    } };
    try {
      return await Promise.race([
        (async () => {
          const before = await inspectFreshnessTable({ client: guarded, anchor: bound, timeoutMs });
          if (closed || controller.signal.aborted || !before.matches) throw unavailable();
          const response = await guarded.send(command, { abortSignal: controller.signal });
          if (closed || controller.signal.aborted || response?.$metadata?.httpStatusCode !== 200) throw unavailable();
          const result = decode(response);
          const after = await inspectFreshnessTable({ client: guarded, anchor: bound, timeoutMs });
          if (closed || controller.signal.aborted || !after.matches) throw unavailable();
          return Object.freeze({ transport: 'RESPONSE_RECEIVED', ...result });
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, timeoutMs); }),
      ]);
    } catch { if (!readonly) uncertain = true; controller.abort(); return unknown(); }
    finally { clearTimeout(timer); activeController = undefined; busy = false; active = undefined; finish(); }
  }
  const write = (value, transaction) => {
    if (!sameTable(value)) throw unavailable();
    return execute(new TransactWriteItemsCommand(transaction), () => ({ clean: false, admission: false, ack: false }), false);
  };
  return Object.freeze({
    provision: value => write(value, buildFreshnessRootInitialProvision(value)),
    installInitialBarrier: (pendingBinding, barrier) => write(pendingBinding, buildFreshnessRootInitialBarrier(pendingBinding, barrier)),
    retire: value => write(value, buildFreshnessRootRetire(value)),
    advance: (previous, next) => write(previous, buildFreshnessRootAdvance(previous, next)),
    installRecoveryBarrier: (previous, pendingBinding, barrier) => write(previous, buildFreshnessRootRecoveryBarrier(previous, pendingBinding, barrier)),
    observe(value) {
      const operation = buildFreshnessRootObservation(value);
      if (!sameTable(value)) throw unavailable();
      return execute(new TransactGetItemsCommand(operation), response => parseFreshnessRootObservation(value, response), true);
    },
    observeAdvance(previous, next) {
      const operation = buildFreshnessRootAdvanceObservation(previous, next);
      if (!sameTable(previous)) throw unavailable();
      return execute(new TransactGetItemsCommand(operation), response => parseFreshnessRootAdvanceObservation(previous, next, response), true);
    },
    observeInitialBarrier(pendingBinding, barrier) {
      const operation = buildFreshnessRootInitialBarrierObservation(pendingBinding, barrier);
      if (!sameTable(pendingBinding)) throw unavailable();
      return execute(new TransactGetItemsCommand(operation), response => parseFreshnessRootInitialBarrierObservation(pendingBinding, barrier, response), true);
    },
    observeRecovery(previous, pendingBinding, barrier) {
      const operation = buildFreshnessRootRecoveryObservation(previous, pendingBinding, barrier);
      if (!sameTable(previous)) throw unavailable();
      return execute(new TransactGetItemsCommand(operation), response => parseFreshnessRootRecoveryObservation(previous, pendingBinding, barrier, response), true);
    },
    status() { return Object.freeze({ closed, uncertain, busy, pending: pending.size, clean: false, admission: false, ack: false }); },
    async closeAndWait() {
      closed = true; activeController?.abort();
      if (active) await active;
      while (pending.size) await Promise.allSettled([...pending]);
      return Object.freeze({ closed: true, uncertain, clean: false, admission: false, ack: false });
    },
  });
}
