// Candidate composition only. These observations are not a lock: table or
// credentials can change between DescribeTable and an operation. The caller
// must independently authenticate the anchor and enforce continuous fencing.
// Never use a successful result to grant production admission or HTTP ACK.
import { capturePlainData } from '../plain-data.mjs';
import { createFreshnessDynamoClientCore } from './freshness-dynamo-client-core.mjs';
import { captureFreshnessTableAnchor, inspectFreshnessTable } from './freshness-table-inspection.mjs';
import { verifySignedAuthorityAnchor } from './signed-authority-anchor.mjs';
import { singleAttemptRetryStrategy } from './single-attempt-retry.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';
import { createExperimentalFreshnessBindingGuard, createOperationalFreshnessBindingGuard } from './freshness-binding-guard.mjs';

// This seam relies on the caller to supply a protected verifier key and an
// independently current root version. It is not an operational bootstrap.
export function createSignedInspectedDynamoAuthority({ client, identity, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, expectedBindingDigest, timeoutMs, assertDispatchAllowed }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('inspected authority unavailable');
  return createSignedInspectedDynamoAuthorityCore({ client, identity, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, expectedBindingDigest, timeoutMs, assertDispatchAllowed }, createExperimentalFreshnessBindingGuard);
}

export function createOperationalSignedInspectedDynamoAuthority({ client, identity, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, expectedBindingDigest, timeoutMs, assertDispatchAllowed }) {
  if (process.env.NODE_ENV !== 'production' || !process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('inspected authority unavailable');
  return createSignedInspectedDynamoAuthorityCore({ client, identity, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, expectedBindingDigest, timeoutMs, assertDispatchAllowed }, createOperationalFreshnessBindingGuard);
}

function createSignedInspectedDynamoAuthorityCore({ client, identity, envelope, publicKey, expectedRootVersion, expectedAnchorDigest, expectedBindingDigest, timeoutMs, assertDispatchAllowed }, createBindingGuard) {
  const boundIdentity = capturePlainData(identity, ['table', 'installationId', 'storeId', 'generationId', 'epochId']);
  const verified = verifySignedAuthorityAnchor({ envelope, publicKey, expectedInstallationId: boundIdentity.installationId, expectedStoreId: boundIdentity.storeId, expectedRootVersion, expectedAnchorDigest });
  const bindingGuard = createBindingGuard({ identity: boundIdentity, rootVersion: expectedRootVersion, bindingDigest: expectedBindingDigest });
  return createInspectedDynamoAuthorityCore({ client, identity: boundIdentity, anchor: verified.table, timeoutMs, assertDispatchAllowed, bindingGuard });
}

export function createInspectedDynamoAuthority({ client, identity, anchor, timeoutMs, assertDispatchAllowed = () => {}, bindingGuard }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('inspected authority unavailable');
  return createInspectedDynamoAuthorityCore({ client, identity, anchor, timeoutMs, assertDispatchAllowed, bindingGuard });
}

function createInspectedDynamoAuthorityCore({ client, identity, anchor, timeoutMs, assertDispatchAllowed = () => {}, bindingGuard }) {
  const boundIdentity = capturePlainData(identity, ['table', 'installationId', 'storeId', 'generationId', 'epochId']);
  const boundAnchor = captureFreshnessTableAnchor(anchor);
  if (boundIdentity.table !== boundAnchor.tableName) throw new Error('inspected authority unavailable');
  let closed = false, busy = false, poisoned = false, active;
  const pending = new Set();
  if (!client || typeof client.send !== 'function' || typeof client.config?.retryStrategy !== 'function' || typeof assertDispatchAllowed !== 'function') throw new Error('inspected authority unavailable');
  const guardedClient = Object.freeze({ async send(command, options) {
    requireSynchronousGuard(assertDispatchAllowed(), 'inspected authority unavailable');
    // maxAttempts alone does not constrain a custom retry strategy. Require
    // the known single-dispatch strategy before every call, including reads.
    const strategy = await client.config.retryStrategy();
    if (strategy !== singleAttemptRetryStrategy || closed || poisoned || options?.abortSignal?.aborted) throw new Error('inspected authority unavailable');
    const wrapped = bindingGuard ? bindingGuard.wrap(command) : { command, unwrap: value => value };
    const actual = Promise.resolve().then(() => {
      if (closed || poisoned || options?.abortSignal?.aborted) throw new Error('inspected authority unavailable');
      requireSynchronousGuard(assertDispatchAllowed(), 'inspected authority unavailable');
      return client.send(wrapped.command, options);
    }).then(value => wrapped.unwrap(value));
    pending.add(actual);
    actual.then(() => pending.delete(actual), () => pending.delete(actual));
    return actual;
  } });
  const core = createFreshnessDynamoClientCore({ client: guardedClient, identity: boundIdentity, timeoutMs });
  const unknown = () => Object.freeze({ transport: 'UNKNOWN', remoteState: 'UNCERTAIN', clean: false, admission: false, ack: false });

  async function perform(method, value) {
    if (closed || busy || poisoned) throw new Error('inspected authority unavailable');
    busy = true;
    let finish;
    active = new Promise(resolve => { finish = resolve; });
    let timer;
    try {
      // Bound the complete inspection/operation/inspection sequence, not just
      // each individual AWS request. A timed-out mutation may still commit;
      // close the core and preserve uncertainty instead of permitting a retry.
      const outcome = await Promise.race([
        (async () => {
          const before = await inspectFreshnessTable({ client: guardedClient, anchor: boundAnchor, timeoutMs });
          if (closed || poisoned || before.matches !== true) throw new Error('identity unavailable');
          const outcome = await core[method](value);
          if (closed || poisoned || outcome?.transport !== 'RESPONSE_RECEIVED') throw new Error('authority uncertain');
          const after = await inspectFreshnessTable({ client: guardedClient, anchor: boundAnchor, timeoutMs });
          if (closed || poisoned || after.matches !== true) throw new Error('identity unavailable');
          return outcome;
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { poisoned = true; core.close(); reject(new Error('authority timeout')); }, timeoutMs); }),
      ]);
      if (closed || poisoned) throw new Error('authority uncertain');
      return outcome;
    } catch {
      poisoned = true;
      core.close();
      return unknown();
    } finally { clearTimeout(timer); busy = false; active = undefined; finish(); }
  }

  function close() {
    if (busy || pending.size) poisoned = true;
    closed = true;
    core.close();
  }

  return Object.freeze({
    reserve: value => perform('reserve', value),
    confirm: value => perform('confirm', value),
    claimCancellation: value => perform('claimCancellation', value),
    finalizeCancellation: value => perform('finalizeCancellation', value),
    installRecoveryBarrier: value => perform('installRecoveryBarrier', value),
    observe: value => perform('observe', value),
    observeHead: value => perform('observeHead', value),
    discoverPrepared: () => perform('discoverPrepared'),
    status() { return Object.freeze({ closed, uncertain: poisoned, busy, pending: pending.size, clean: false, admission: false, ack: false }); },
    close,
    async closeAndWait() {
      close();
      if (active) await active;
      // A local timeout/abort is not remote cancellation. Preserve ownership
      // while any actual SDK promise is unresolved, even after perform returns.
      while (pending.size) await Promise.allSettled([...pending]);
      return Object.freeze({ closed: true, uncertain: poisoned, clean: false, admission: false, ack: false });
    },
  });
}
