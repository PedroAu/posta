// Experimental domain authority. Configuration and session ownership must be
// authenticated outside this module; this is not a Lambda entry point or a
// host fence. Never pass DynamoDB commands through the external interface.
import { TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { capturePlainData } from '../plain-data.mjs';
import { buildDlqReservationBegin, buildDlqReservationComplete, buildDlqReservationAcknowledge } from './dlq-reservation-protocol.mjs';
import { captureFreshnessTableAnchor, inspectFreshnessTable } from './freshness-table-inspection.mjs';
import { singleAttemptRetryStrategy } from './single-attempt-retry.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';
import { buildDlqSessionSnapshot, parseDlqSessionSnapshot } from './dlq-session-snapshot.mjs';

const idPattern = /^[A-Za-z0-9._-]{1,128}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const builders = Object.freeze({ begin: buildDlqReservationBegin, complete: buildDlqReservationComplete, acknowledge: buildDlqReservationAcknowledge });
const unknown = () => Object.freeze({ transport: 'UNKNOWN', clean: false, admission: false, ack: false });

const experimentalRuntime = () => process.env.NODE_ENV !== 'production' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
const operationalRuntime = () => process.env.NODE_ENV === 'production' && Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);

export function createExperimentalDlqMediatorAuthority(options) {
  return createDlqMediatorAuthority(options, experimentalRuntime);
}

export function createOperationalDlqMediatorAuthority(options) {
  return createDlqMediatorAuthority(options, operationalRuntime);
}

function createDlqMediatorAuthority({ client, anchor, installationId, sessionId, rootVersion, bindingDigest, timeoutMs, assertDispatchAllowed = () => {} }, runtimeAllowed) {
  if (!runtimeAllowed() || !client || typeof client.send !== 'function' || typeof client.config?.maxAttempts !== 'function' || typeof client.config?.retryStrategy !== 'function' || typeof installationId !== 'string' || !idPattern.test(installationId) || typeof sessionId !== 'string' || !uuidPattern.test(sessionId) || typeof rootVersion !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(rootVersion) || BigInt(rootVersion) > (1n << 64n) - 1n || typeof bindingDigest !== 'string' || !/^[a-f0-9]{64}$/.test(bindingDigest) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('DLQ mediator unavailable');
  if (typeof assertDispatchAllowed !== 'function') throw new Error('DLQ mediator unavailable');
  const bound = captureFreshnessTableAnchor(anchor);
  let closed = false, busy = false, poisoned = false, active, activeController;
  const pending = new Set();

  async function perform(name, raw) {
    if (closed || busy || poisoned || !runtimeAllowed()) throw new Error('DLQ mediator unavailable');
    const isClaim = name === 'claimSession', isObserve = name === 'observeSession';
    const input = capturePlainData(raw, isClaim || isObserve ? [] : ['reservationId', 'kind']);
    if (Object.keys(input).length !== (isClaim || isObserve ? 0 : 2)) throw new Error('invalid DLQ mediator request');
    const partition = { S: `DLQ#${installationId}` };
    const sessionKey = { pk: partition, sk: { S: 'SESSION_OWNER' } };
    // This one-shot claim never overwrites a session. A missing head is not
    // first-use evidence; administrative provision and independent fencing
    // are prerequisites outside this composition.
    const transaction = isObserve ? buildDlqSessionSnapshot({ table: bound.tableName, installationId }) : isClaim ? { TransactItems: [
      { Put: { TableName: bound.tableName, Item: { ...sessionKey, installation_id: { S: installationId }, session_id: { S: sessionId }, protocol: { N: '1' } }, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' } },
      { ConditionCheck: { TableName: bound.tableName, Key: { pk: partition, sk: { S: 'LATEST_OPERATION' } }, ConditionExpression: 'installation_id = :installation AND protocol = :protocol AND #state = :ready', ExpressionAttributeNames: { '#state': 'state' }, ExpressionAttributeValues: { ':installation': { S: installationId }, ':protocol': { N: '4' }, ':ready': { S: 'READY' } } } },
      { ConditionCheck: { TableName: bound.tableName, Key: { pk: partition, sk: { S: 'READ_RESERVATION' } }, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' } },
    ] } : builders[name]({ table: bound.tableName, installationId, reservationId: input.reservationId, kind: input.kind });
    if (!isClaim && !isObserve) transaction.TransactItems.push({ ConditionCheck: {
      TableName: bound.tableName,
      Key: sessionKey,
      ConditionExpression: 'installation_id = :installation AND session_id = :session AND protocol = :protocol',
      ExpressionAttributeValues: { ':installation': { S: installationId }, ':session': { S: sessionId }, ':protocol': { N: '1' } },
    } });
    // The independently administered root is checked in the same transaction
    // as every mutation. Replacing it conflicts with delayed old mutations;
    // provisioning and rollback resistance are separate responsibilities.
    if (!isObserve) transaction.TransactItems.push({ ConditionCheck: {
      TableName: bound.tableName,
      Key: { pk: { S: `DLQROOT#${installationId}` }, sk: { S: 'BINDING' } },
      ConditionExpression: 'installation_id = :installation AND root_version = :version AND binding_digest = :digest AND protocol = :protocol AND #phase = :active',
      ExpressionAttributeNames: { '#phase': 'phase' },
      ExpressionAttributeValues: { ':installation': { S: installationId }, ':version': { N: rootVersion }, ':digest': { S: bindingDigest }, ':protocol': { N: '1' }, ':active': { S: 'ACTIVE' } },
    } });
    busy = true;
    let finish;
    active = new Promise(resolve => { finish = resolve; });
    const controller = new AbortController();
    activeController = controller;
    let timer;
    const guarded = { async send(command, options) {
      requireSynchronousGuard(assertDispatchAllowed(), 'DLQ mediator unavailable');
      if (!runtimeAllowed() || closed || poisoned || controller.signal.aborted || await client.config.maxAttempts() !== 1 || await client.config.retryStrategy() !== singleAttemptRetryStrategy) throw new Error('DLQ mediator unavailable');
      if (closed || poisoned || controller.signal.aborted) throw new Error('DLQ mediator unavailable');
      const signal = options?.abortSignal ? AbortSignal.any([controller.signal, options.abortSignal]) : controller.signal;
      const actual = Promise.resolve().then(() => {
        if (!runtimeAllowed() || closed || poisoned || signal.aborted) throw new Error('DLQ mediator unavailable');
        requireSynchronousGuard(assertDispatchAllowed(), 'DLQ mediator unavailable');
        return client.send(command, { abortSignal: signal });
      });
      pending.add(actual);
      actual.then(() => pending.delete(actual), () => pending.delete(actual));
      return actual;
    } };
    try {
      const outcome = await Promise.race([
        (async () => {
          const before = await inspectFreshnessTable({ client: guarded, anchor: bound, timeoutMs });
          if (!runtimeAllowed() || closed || poisoned || controller.signal.aborted || !before.matches) throw new Error('identity unavailable');
          const result = await guarded.send(isObserve ? transaction : new TransactWriteItemsCommand(transaction), { abortSignal: controller.signal });
          if (!runtimeAllowed() || closed || poisoned || controller.signal.aborted || result?.$metadata?.httpStatusCode !== 200) throw new Error('DLQ mediator unavailable');
          const after = await inspectFreshnessTable({ client: guarded, anchor: bound, timeoutMs });
          if (!runtimeAllowed() || closed || poisoned || controller.signal.aborted || !after.matches) throw new Error('identity unavailable');
          return isObserve ? Object.freeze({ transport: 'RESPONSE_RECEIVED', ...parseDlqSessionSnapshot({ response: result, installationId, sessionId, rootVersion, bindingDigest }) }) : Object.freeze({ transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false });
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { poisoned = true; controller.abort(); reject(new Error('timeout')); }, timeoutMs); }),
      ]);
      if (!runtimeAllowed() || closed || poisoned) throw new Error('DLQ mediator unavailable');
      return outcome;
    } catch { poisoned = true; controller.abort(); return unknown(); }
    finally { clearTimeout(timer); busy = false; activeController = undefined; active = undefined; finish(); }
  }
  function close() {
    if (busy || pending.size) poisoned = true;
    closed = true;
    activeController?.abort();
  }
  return Object.freeze({ observeSession: () => perform('observeSession', {}), claimSession: () => perform('claimSession', {}), begin: input => perform('begin', input), complete: input => perform('complete', input), acknowledge: input => perform('acknowledge', input), close,
    status() { return Object.freeze({ closed, uncertain: poisoned, busy, pending: pending.size, clean: false, admission: false, ack: false }); },
    async closeAndWait() {
      close();
      if (active) await active;
      while (pending.size) await Promise.allSettled([...pending]);
      return Object.freeze({ closed: true, uncertain: poisoned, clean: false, admission: false, ack: false });
    },
  });
}
