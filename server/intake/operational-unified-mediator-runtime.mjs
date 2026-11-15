// Production-Lambda runtime for the single main+DLQ authority mediator. It
// accepts only bindings produced by the two independently signed witnesses,
// fixes the AWS account/region and keeps admission, ACK, deletion and sending
// outside this boundary. Any uncertain authority result permanently closes the
// warm runtime before another request can be dispatched.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createOperationalUnifiedMediatorComposition } from './experimental-unified-mediator-composition.mjs';
import { assertOperationalUnifiedWitnessBindings } from './experimental-unified-witness-bindings.mjs';
import { singleAttemptRetryStrategy } from './single-attempt-retry.mjs';

const MAX_AUTHORITY_TIMEOUT_MS = 25000;
const INVOCATION_BUFFER_MS = 4000;
const unavailable = () => ({
  statusCode: 503,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: '{"error":"unavailable"}',
});

function activeOperationalRuntime() {
  return process.env.NODE_ENV === 'production' && Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);
}

function remaining(context) {
  const value = context?.getRemainingTimeInMillis?.();
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('invocation deadline unavailable');
  return value;
}

export function createOperationalUnifiedMediatorRuntime(options) {
  if (!activeOperationalRuntime() || !options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).sort().join(',') !== 'bindings,timeoutMs' ||
      !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 ||
      options.timeoutMs > MAX_AUTHORITY_TIMEOUT_MS) {
    throw new Error('operational mediator runtime unavailable');
  }
  const bindings = assertOperationalUnifiedWitnessBindings(options.bindings);
  const { main, dlq } = bindings;
  for (const loaded of [main, dlq]) {
    if (loaded.envelope.payload.table.account !== '620444453976' ||
        loaded.envelope.payload.table.region !== 'us-east-2') {
      throw new Error('operational mediator runtime unavailable');
    }
  }
  const client = new DynamoDBClient({
    region: 'us-east-2',
    maxAttempts: 1,
    retryStrategy: singleAttemptRetryStrategy,
    ignoreConfiguredEndpointUrls: true,
  });
  try {
    let closed = false;
    let closing;
    let sdkDestroyed = false;
    let drainFailed = false;
    let busy = false;
    let activeContext;
    const assertDispatchAllowed = () => {
      if (!activeOperationalRuntime() || closed || !activeContext ||
          remaining(activeContext) <= options.timeoutMs + INVOCATION_BUFFER_MS) {
        throw new Error('invocation deadline unavailable');
      }
    };
    const composition = createOperationalUnifiedMediatorComposition({
      client,
      main,
      dlq,
      timeoutMs: options.timeoutMs,
      assertDispatchAllowed,
    });
    const close = () => {
      if (closed) return;
      closed = true;
      composition.close();
      closing = composition.closeAndWait().then(result => {
        client.destroy();
        sdkDestroyed = true;
        return result;
      });
      void closing.catch(() => { drainFailed = true; });
    };
    const invoke = async (event, context) => {
      if (!activeOperationalRuntime() || closed || busy ||
          remaining(context) <= options.timeoutMs + INVOCATION_BUFFER_MS) return unavailable();
      busy = true;
      activeContext = context;
      try {
        const result = await composition.handler(event);
        if (!activeOperationalRuntime() || closed || result?.statusCode === 503 ||
            remaining(context) <= INVOCATION_BUFFER_MS) {
          close();
          return unavailable();
        }
        return result;
      } catch {
        close();
        return unavailable();
      } finally {
        activeContext = undefined;
        busy = false;
      }
    };
    return Object.freeze({
      handleWithDeadline: (event, context) => invoke(event, context),
      close,
      async closeAndWait() { close(); return closing; },
      status() {
        return Object.freeze({
          closed,
          sdkDestroyed,
          drainFailed,
          authority: composition.status(),
          clean: false,
          admission: false,
          ack: false,
          deletePermitted: false,
          send: false,
        });
      },
    });
  } catch (error) {
    client.destroy();
    throw error;
  }
}
