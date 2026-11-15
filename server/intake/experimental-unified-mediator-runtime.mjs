// Closed laboratory runtime for the one-Lambda main+DLQ authority boundary.
// It validates both independently signed bundles, uses one fixed-region SDK
// client and one invocation deadline, but deliberately uses synthetic
// credentials and a transport that cannot reach AWS. An operational bootstrap
// still requires the separately controlled current pins and reviewed AWS IAM.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { capturePlainData } from '../plain-data.mjs';
import { loadDlqMediatorBinding } from './dlq-mediator-binding-loader.mjs';
import { loadMediatorBinding } from './mediator-binding-loader.mjs';
import { createExperimentalUnifiedMediatorComposition } from './experimental-unified-mediator-composition.mjs';
import { singleAttemptRetryStrategy } from './single-attempt-retry.mjs';

const MAX_AUTHORITY_TIMEOUT_MS = 25000;
const INVOCATION_BUFFER_MS = 4000;
const fields = ['mainBundleBytes', 'mainTrustedPins', 'dlqBundleBytes',
  'dlqTrustedPins', 'timeoutMs'];
const unavailable = () => ({
  statusCode: 503,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: '{"error":"unavailable"}',
});
const offlineTransport = Object.freeze({
  async handle() { throw new Error('unified mediator laboratory transport unavailable'); },
  destroy() {},
});

function remaining(context) {
  const value = context?.getRemainingTimeInMillis?.();
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('invocation deadline unavailable');
  }
  return value;
}

export function createExperimentalUnifiedMediatorRuntime(options) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    throw new Error('unified mediator runtime unavailable');
  }
  const config = capturePlainData(options, fields);
  if (Object.keys(config).length !== fields.length ||
      fields.some(field => !Object.hasOwn(config, field)) ||
      !Buffer.isBuffer(config.mainBundleBytes) || config.mainBundleBytes.length < 1 ||
      config.mainBundleBytes.length > 16384 ||
      !Buffer.isBuffer(config.dlqBundleBytes) || config.dlqBundleBytes.length < 1 ||
      config.dlqBundleBytes.length > 16384 ||
      !Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1 ||
      config.timeoutMs > MAX_AUTHORITY_TIMEOUT_MS) {
    throw new Error('unified mediator runtime unavailable');
  }
  const main = loadMediatorBinding(Buffer.from(config.mainBundleBytes), config.mainTrustedPins);
  const dlq = loadDlqMediatorBinding(Buffer.from(config.dlqBundleBytes), config.dlqTrustedPins);
  for (const loaded of [main, dlq]) {
    if (loaded.envelope.payload.table.account !== '620444453976' ||
        loaded.envelope.payload.table.region !== 'us-east-2') {
      throw new Error('unified mediator runtime unavailable');
    }
  }
  const client = new DynamoDBClient({
    region: 'us-east-2',
    maxAttempts: 1,
    retryStrategy: singleAttemptRetryStrategy,
    ignoreConfiguredEndpointUrls: true,
    credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' },
    requestHandler: offlineTransport,
  });
  try {
    let closed = false;
    let closing;
    let sdkDestroyed = false;
    let drainFailed = false;
    let busy = false;
    let activeContext;
    const assertDispatchAllowed = () => {
      if (closed || (activeContext &&
          remaining(activeContext) <= config.timeoutMs + INVOCATION_BUFFER_MS)) {
        throw new Error('invocation deadline unavailable');
      }
    };
    const composition = createExperimentalUnifiedMediatorComposition({
      client,
      main,
      dlq,
      timeoutMs: config.timeoutMs,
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
      if (closed || busy || process.env.NODE_ENV === 'production' ||
          process.env.AWS_LAMBDA_FUNCTION_NAME) return unavailable();
      busy = true;
      try {
        if (context && remaining(context) <= config.timeoutMs + INVOCATION_BUFFER_MS) {
          return unavailable();
        }
        activeContext = context;
        const result = await composition.handler(event);
        if (result?.statusCode === 503 || closed || process.env.NODE_ENV === 'production' ||
            process.env.AWS_LAMBDA_FUNCTION_NAME ||
            (context && remaining(context) <= INVOCATION_BUFFER_MS)) {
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
      async handle(event) { return invoke(event); },
      async handleWithDeadline(event, context) {
        return context ? invoke(event, context) : unavailable();
      },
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
        });
      },
    });
  } catch (error) {
    client.destroy();
    throw error;
  }
}
