// Administrative candidate only. The client, table identity and signed pins
// require independent protection. No method proves host fencing or admission.
import { TransactGetItemsCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { buildDlqRootActivate, buildDlqRootAdvance, buildDlqRootAdvanceObservation, buildDlqRootInitialProvision, buildDlqRootRecoveryBarrier, buildDlqRootRecoveryBarrierObservation, buildDlqRootRetire, parseDlqRootAdvanceObservation, parseDlqRootRecoveryBarrierObservation } from './dlq-admin-root-protocol.mjs';
import { captureFreshnessTableAnchor, inspectFreshnessTable } from './freshness-table-inspection.mjs';
import { singleAttemptRetryStrategy } from './single-attempt-retry.mjs';

const unknown = () => Object.freeze({ transport: 'UNKNOWN', clean: false, admission: false, ack: false });
export function createExperimentalDlqRootAdministrator({ client, anchor, timeoutMs }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof client?.send !== 'function' || typeof client.config?.maxAttempts !== 'function' || typeof client.config?.retryStrategy !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('DLQ administration unavailable');
  const bound = captureFreshnessTableAnchor(anchor);
  let closed = false, uncertain = false, busy = false, active, activeController;
  const pending = new Set();
  const sameTable = value => value?.table && ['account', 'region', 'tableName', 'tableId'].every(key => value.table[key] === bound[key]);
  async function execute(command, decode, readonly) {
    if (closed || busy || (!readonly && uncertain) || pending.size || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('DLQ administration unavailable');
    busy = true;
    const controller = new AbortController(); activeController = controller;
    let finish;
    active = new Promise(resolve => { finish = resolve; });
    let timer;
    const guarded = { async send(request, options) {
      if (closed || controller.signal.aborted || await client.config.maxAttempts() !== 1 || await client.config.retryStrategy() !== singleAttemptRetryStrategy) throw new Error('DLQ administration unavailable');
      if (closed || controller.signal.aborted) throw new Error('DLQ administration unavailable');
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
          if (closed || controller.signal.aborted || !before.matches) throw new Error('table unavailable');
          const result = await guarded.send(command, { abortSignal: controller.signal });
          if (closed || controller.signal.aborted || result?.$metadata?.httpStatusCode !== 200) throw new Error('DLQ administration unavailable');
          const projected = decode(result);
          const after = await inspectFreshnessTable({ client: guarded, anchor: bound, timeoutMs });
          if (closed || controller.signal.aborted || !after.matches) throw new Error('table unavailable');
          return Object.freeze({ transport: 'RESPONSE_RECEIVED', ...projected });
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs); }),
      ]);
    } catch { if (!readonly) uncertain = true; controller.abort(); return unknown(); }
    finally { clearTimeout(timer); activeController = undefined; busy = false; active = undefined; finish(); }
  }
  const write = (value, transaction) => {
    if (!sameTable(value)) throw new Error('DLQ administration unavailable');
    return execute(new TransactWriteItemsCommand(transaction), () => ({ clean: false, admission: false, ack: false }), false);
  };
  return Object.freeze({
    provision: value => write(value, buildDlqRootInitialProvision(value)),
    advance: (previous, next) => write(previous, buildDlqRootAdvance(previous, next)),
    installRecoveryBarrier: (previous, pending, barrier) => write(previous, buildDlqRootRecoveryBarrier(previous, pending, barrier)),
    activate: value => write(value, buildDlqRootActivate(value)),
    retire: value => write(value, buildDlqRootRetire(value)),
    observeAdvance(previous, next) {
      const observation = buildDlqRootAdvanceObservation(previous, next);
      if (!sameTable(previous)) throw new Error('DLQ administration unavailable');
      return execute(new TransactGetItemsCommand(observation), result => parseDlqRootAdvanceObservation(previous, next, result), true);
    },
    observeRecoveryBarrier(previous, pending, barrier) {
      const observation = buildDlqRootRecoveryBarrierObservation(previous, pending, barrier);
      if (!sameTable(previous)) throw new Error('DLQ administration unavailable');
      return execute(new TransactGetItemsCommand(observation), result => parseDlqRootRecoveryBarrierObservation(previous, pending, barrier, result), true);
    },
    status() { return Object.freeze({ closed, uncertain, busy, pending: pending.size, clean: false, admission: false, ack: false }); },
    async closeAndWait() {
      closed = true;
      activeController?.abort();
      if (active) await active;
      while (pending.size) await Promise.allSettled([...pending]);
      return Object.freeze({ closed: true, uncertain, clean: false, admission: false, ack: false });
    },
  });
}
