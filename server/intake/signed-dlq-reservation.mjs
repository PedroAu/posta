// Experimental composition only: the signature inputs, SDK client and root
// version require independent protection. Observations cannot fence a host or
// prove that a table or credentials did not change between checks.
import { randomUUID } from 'node:crypto';
import { GetItemCommand, PutItemCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { verifySignedAuthorityAnchor } from './signed-authority-anchor.mjs';
import { inspectFreshnessTable } from './freshness-table-inspection.mjs';
import { singleAttemptRetryStrategy } from './single-attempt-retry.mjs';
import { createExperimentalReservedDlqPoller, createExperimentalReservedDlqRecovery, createExperimentalReservedDlqSend, createExperimentalDlqReservationInspector } from './dlq-read-reservation.mjs';

// A table pin alone is insufficient: requests must stay in the DLQ partition.
// This is defense in depth for the experimental composition, not IAM fencing.
export function isExperimentalDlqRequestScoped(command, table, installationId) {
  const pk = `DLQ#${installationId}`;
  const scopedKey = key => key && Object.keys(key).length === 2 && key.pk?.S === pk && typeof key.sk?.S === 'string' && key.sk.S.length > 0;
  if (command instanceof GetItemCommand) return command.input.TableName === table && scopedKey(command.input.Key);
  if (!(command instanceof TransactWriteItemsCommand) || !Array.isArray(command.input.TransactItems) || command.input.TransactItems.length === 0) return false;
  return command.input.TransactItems.every(item => {
    if (!item || Object.keys(item).length !== 1) return false;
    const [kind] = Object.keys(item);
    if (!['Put', 'Update', 'Delete'].includes(kind)) return false;
    const operation = item[kind];
    if (!operation || operation.TableName !== table) return false;
    if (kind === 'Put') return operation.Item?.pk?.S === pk && typeof operation.Item?.sk?.S === 'string' && operation.Item.sk.S.length > 0;
    return scopedKey(operation.Key);
  });
}

export function createExperimentalSignedDlqReservation({ client, installationId, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, timeoutMs }) {
  if (process.env.NODE_ENV === 'production' || !client || typeof client.send !== 'function' || typeof client.config?.maxAttempts !== 'function' || typeof client.config?.retryStrategy !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('signed DLQ authority unavailable');
  const { table: anchor } = verifySignedAuthorityAnchor({ envelope, publicKey, expectedInstallationId: installationId, expectedStoreId: 'dlq', expectedRootVersion, expectedAnchorDigest });
  let closed = false, poisoned = false, busy = false, claimed = false, closing = false, active = 0;
  const sessionId = randomUUID();
  const check = signal => { if (closed || poisoned || process.env.NODE_ENV === 'production' || signal?.aborted) throw new Error('signed DLQ authority unavailable'); };
  const direct = Object.freeze({ async send(command, options) {
    check(options?.abortSignal);
    if (await client.config.maxAttempts() !== 1 || await client.config.retryStrategy() !== singleAttemptRetryStrategy) throw new Error('signed DLQ authority unavailable');
    check(options?.abortSignal);
    return client.send(command, options);
  } });
  const guarded = Object.freeze({ config: client.config, async send(command, options) {
    check(options?.abortSignal);
    if (busy || !isExperimentalDlqRequestScoped(command, anchor.tableName, installationId)) throw new Error('signed DLQ authority unavailable');
    busy = true;
    try {
      const before = await inspectFreshnessTable({ client: direct, anchor, timeoutMs });
      check(options?.abortSignal);
      if (before.matches !== true) throw new Error('signed DLQ authority unavailable');
      if (command instanceof TransactWriteItemsCommand && !claimed) {
        // Never release this session automatically: a lost response or a live
        // predecessor requires an independently fenced recovery procedure.
        const session = await direct.send(new PutItemCommand({ TableName: anchor.tableName, Item: { pk: { S: `DLQ#${installationId}` }, sk: { S: 'SESSION_OWNER' }, installation_id: { S: installationId }, session_id: { S: sessionId }, protocol: { N: '1' } }, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' }), options);
        check(options?.abortSignal);
        if (session?.$metadata?.httpStatusCode !== 200) throw new Error('signed DLQ authority unavailable');
        const afterClaim = await inspectFreshnessTable({ client: direct, anchor, timeoutMs });
        check(options?.abortSignal);
        if (afterClaim.matches !== true) throw new Error('signed DLQ authority unavailable');
        claimed = true;
      }
      // A stale cooperative session may not mutate reservation state if its
      // owner row was removed or replaced. This does not stop external calls
      // or commits which started before the owner changed.
      const checked = command instanceof TransactWriteItemsCommand
        ? new TransactWriteItemsCommand({ ...command.input, TransactItems: [...command.input.TransactItems, { ConditionCheck: { TableName: anchor.tableName, Key: { pk: { S: `DLQ#${installationId}` }, sk: { S: 'SESSION_OWNER' } }, ConditionExpression: 'installation_id = :installation AND session_id = :session AND protocol = :protocol', ExpressionAttributeValues: { ':installation': { S: installationId }, ':session': { S: sessionId }, ':protocol': { N: '1' } } } }] })
        : command;
      const result = await direct.send(checked, options);
      check(options?.abortSignal);
      const after = await inspectFreshnessTable({ client: direct, anchor, timeoutMs });
      check(options?.abortSignal);
      if (after.matches !== true) throw new Error('signed DLQ authority unavailable');
      return result;
    } catch { poisoned = true; throw new Error('signed DLQ authority requires reconciliation'); }
    finally { busy = false; }
  } });
  const base = { client: guarded, table: anchor.tableName, installationId, timeoutMs };
  const wrap = (target, methods) => Object.freeze({
    ...Object.fromEntries(methods.map(name => [name, async (...args) => {
      if (closed || closing || poisoned || process.env.NODE_ENV === 'production') throw new Error('signed DLQ authority unavailable');
      active++;
      try { return await target[name](...args); } finally { active--; }
    }])),
    close: () => target.close(),
    ...(typeof target.closeAndWait === 'function' ? { closeAndWait: async () => {
      if (closed || closing || process.env.NODE_ENV === 'production') throw new Error('signed DLQ shutdown unavailable');
      active++;
      try {
        const result = await target.closeAndWait();
        if (result?.uncertain !== false) poisoned = true;
        return result;
      } catch (error) { poisoned = true; throw error; }
      finally { active--; }
    } } : {}),
  });
  async function closeGracefully() {
    if (closed || closing || poisoned || busy || active || process.env.NODE_ENV === 'production') throw new Error('signed DLQ shutdown unavailable');
    closing = true;
    if (!claimed) { closed = true; return Object.freeze({ released: false, clean: false, admission: false }); }
    const controller = new AbortController();
    let timer;
    try {
      const result = await Promise.race([
        (async () => {
          const before = await inspectFreshnessTable({ client: direct, anchor, timeoutMs });
          check(controller.signal);
          if (before.matches !== true) throw new Error('signed DLQ shutdown unavailable');
          const response = await direct.send(new TransactWriteItemsCommand({ TransactItems: [
            { ConditionCheck: { TableName: anchor.tableName, Key: { pk: { S: `DLQ#${installationId}` }, sk: { S: 'LATEST_OPERATION' } }, ConditionExpression: 'installation_id = :installation AND protocol = :protocol AND #state = :ready', ExpressionAttributeNames: { '#state': 'state' }, ExpressionAttributeValues: { ':installation': { S: installationId }, ':protocol': { N: '4' }, ':ready': { S: 'READY' } } } },
            { ConditionCheck: { TableName: anchor.tableName, Key: { pk: { S: `DLQ#${installationId}` }, sk: { S: 'READ_RESERVATION' } }, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' } },
            { Delete: { TableName: anchor.tableName, Key: { pk: { S: `DLQ#${installationId}` }, sk: { S: 'SESSION_OWNER' } }, ConditionExpression: 'installation_id = :installation AND session_id = :session AND protocol = :protocol', ExpressionAttributeValues: { ':installation': { S: installationId }, ':session': { S: sessionId }, ':protocol': { N: '1' } } } },
          ] }), { abortSignal: controller.signal });
          check(controller.signal);
          if (response?.$metadata?.httpStatusCode !== 200) throw new Error('signed DLQ shutdown unavailable');
          const after = await inspectFreshnessTable({ client: direct, anchor, timeoutMs });
          check(controller.signal);
          if (after.matches !== true) throw new Error('signed DLQ shutdown unavailable');
          return Object.freeze({ released: true, clean: false, admission: false });
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs); }),
      ]);
      closed = true;
      return result;
    } catch { poisoned = true; closed = true; throw new Error('signed DLQ shutdown requires reconciliation'); }
    finally { clearTimeout(timer); }
  }
  return Object.freeze({
    poller: poller => wrap(createExperimentalReservedDlqPoller({ ...base, poller }), ['pollOnce']),
    recovery: recovery => wrap(createExperimentalReservedDlqRecovery({ ...base, recovery }), ['drain']),
    send: sendFlow => wrap(createExperimentalReservedDlqSend({ ...base, sendFlow }), ['worker', 'sesTest']),
    inspector: () => wrap(createExperimentalDlqReservationInspector(base), ['inspect', 'inspectLatest', 'inspectOperation']),
    closeGracefully,
    close() { closed = true; },
  });
}
