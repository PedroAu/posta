// Local composition toward the Lambda bootstrap. Pins must originate from a
// separately controlled, current administrative root. This is not yet an
// operational Lambda: gateway invocation policy, host fencing and protected
// configuration have not been established. Refuse actual Lambda/production.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { capturePlainData } from '../plain-data.mjs';
import { loadMediatorBinding } from './mediator-binding-loader.mjs';
import { loadDlqMediatorBinding } from './dlq-mediator-binding-loader.mjs';
import { createExperimentalMediatorComposition } from './mediator-composition-candidate.mjs';
import { createExperimentalDlqMediatorComposition } from './dlq-mediator-composition.mjs';
import { singleAttemptRetryStrategy } from './single-attempt-retry.mjs';

// The candidate gateway times out after 29 seconds. Keep a four-second
// nominal margin for request verification and response handling; a future
// Lambda bootstrap must also check the actual remaining invocation time.
const MAX_AUTHORITY_TIMEOUT_MS = 25000;
const INVOCATION_BUFFER_MS = 4000;
const unavailable = () => ({ statusCode: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: '{"error":"unavailable"}' });
// This runtime is a laboratory candidate, not an AWS bootstrap. Refuse
// network access even when the host has usable ambient AWS credentials.
const offlineTransport = Object.freeze({
  async handle() { throw new Error('mediator laboratory transport unavailable'); },
  destroy() {},
});

export function createMediatorRuntime(options) {
  return createRuntime(options, false);
}

export function createDlqMediatorRuntime(options) {
  return createRuntime(options, true);
}

function createRuntime(options, isDlq) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('mediator runtime unavailable');
  const config = capturePlainData(options, ['bundleBytes', 'trustedPins', 'timeoutMs']);
  if (Object.keys(config).length !== 3 || !Buffer.isBuffer(config.bundleBytes) || config.bundleBytes.length < 1 || config.bundleBytes.length > 16384 || !Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > MAX_AUTHORITY_TIMEOUT_MS) throw new Error('mediator runtime unavailable');
  const loaded = (isDlq ? loadDlqMediatorBinding : loadMediatorBinding)(Buffer.from(config.bundleBytes), config.trustedPins);
  if (loaded.envelope.payload.table.account !== '620444453976' || loaded.envelope.payload.table.region !== 'us-east-2') throw new Error('mediator runtime unavailable');
  const client = new DynamoDBClient({ region: 'us-east-2', maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy, ignoreConfiguredEndpointUrls: true,
    credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, requestHandler: offlineTransport });
  try {
    let closed = false, closing, sdkDestroyed = false, drainFailed = false, busy = false, activeContext;
    const assertDispatchAllowed = () => {
      // Conservatively reserve the entire authority timeout plus response
      // margin before each dispatch, including the final table inspection.
      if (closed || (activeContext && remaining(activeContext) <= config.timeoutMs + INVOCATION_BUFFER_MS)) throw new Error('invocation deadline unavailable');
    };
    const composition = (isDlq ? createExperimentalDlqMediatorComposition : createExperimentalMediatorComposition)({ client, ...loaded, timeoutMs: config.timeoutMs, assertDispatchAllowed });
    function close() {
      if (closed) return;
      closed = true;
      composition.close();
      // A timed-out SDK call can still be pending. Drain before destroying
      // transport resources; this is not proof of remote cancellation.
      closing = composition.closeAndWait().then(result => {
        client.destroy(); sdkDestroyed = true;
        return result;
      });
      void closing.catch(() => { drainFailed = true; });
    }
    function remaining(context) {
      const value = context?.getRemainingTimeInMillis?.();
      if (!Number.isSafeInteger(value) || value < 0) throw new Error('invocation deadline unavailable');
      return value;
    }
    async function invoke(event, context) {
      if (closed || busy || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) return unavailable();
      busy = true;
      try {
        if (context && remaining(context) <= config.timeoutMs + INVOCATION_BUFFER_MS) return unavailable();
        activeContext = context;
        const result = await composition.handler(event);
        if (closed || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || (context && remaining(context) <= INVOCATION_BUFFER_MS)) { close(); return unavailable(); }
        return result;
      } catch { close(); return unavailable(); }
      finally { activeContext = undefined; busy = false; }
    }
    return Object.freeze({
      async handle(event) {
        return invoke(event);
      },
      // Experimental only. The context must be supplied by the trusted
      // runtime, not by the event. This does not cancel or undo an AWS write.
      async handleWithDeadline(event, context) {
        if (!context) return unavailable();
        return invoke(event, context);
      },
      close,
      async closeAndWait() { close(); return closing; },
      status() { return Object.freeze({ closed, sdkDestroyed, drainFailed, authority: composition.status(), clean: false, admission: false, ack: false }); },
    });
  } catch (error) { client.destroy(); throw error; }
}
