// Candidate composition only. These observations are not a lock: table or
// credentials can change between DescribeTable and an operation. The caller
// must independently authenticate the anchor and enforce continuous fencing.
// Never use a successful result to grant production admission or HTTP ACK.
import { capturePlainData } from '../plain-data.mjs';
import { TransactGetItemsCommand } from '@aws-sdk/client-dynamodb';
import { matchesOperationalAuthorityCurrentGenerationV2Records, buildOperationalAuthorityCurrentGenerationV2Observation, matchesOperationalAuthorityCurrentGenerationV2Observation, buildOperationalAuthorityCurrentGenerationPreparedV2Observation, matchesOperationalAuthorityCurrentGenerationPreparedV2Observation } from './operational-authority-handover-finalization-v2.mjs';
import { createFreshnessDynamoClientCore, createOwnerRevisionDynamoClientCore } from './freshness-dynamo-client-core.mjs';
import { captureFreshnessTableAnchor, inspectFreshnessTable } from './freshness-table-inspection.mjs';
import { verifySignedAuthorityAnchor } from './signed-authority-anchor.mjs';
import { singleAttemptRetryStrategy } from './single-attempt-retry.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';
import { createExperimentalFreshnessBindingGuard, createOperationalFreshnessBindingGuard } from './freshness-binding-guard.mjs';
import { assertOperationalV2UnifiedWitnessBindings } from './operational-v2-unified-witness-bindings.mjs';
import { createOperationalV2FreshnessBindingGuard } from './operational-v2-freshness-binding-guard.mjs';

// V2 is a separate entry point. The witness resolution authenticates the
// selected identity; only the guard's atomic root + GENV2 checks constrain
// each operation. Neither this factory nor DescribeTable establishes host
// containment, grants an ACK or enables sending.
export function createOperationalV2InspectedDynamoAuthority(options) {
  return createV2Authority(options);
}

// A missing or forged permit must fail even when a fixture flag is set.
// Use the same inspected V2 bindings, handover and per-command guard.
export function createOwnerRevisionDynamoAuthority(options, permit) {
  return createV2Authority(options, { permit });
}

function createV2Authority(options, revision) {
  const fields = ['client', 'bindings', 'verifiedHandover', 'timeoutMs', 'assertDispatchAllowed'];
  const input = capturePlainData(options, fields);
  const active = () => process.env.NODE_ENV === 'production' && Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);
  if (!active() || Object.keys(input).length !== fields.length ||
      typeof input.assertDispatchAllowed !== 'function' ||
      !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 25000) {
    throw new Error('inspected authority unavailable');
  }
  const bindings = assertOperationalV2UnifiedWitnessBindings(input.bindings);
  const { main } = bindings;
  const verified = verifySignedAuthorityAnchor({
    envelope: main.envelope,
    publicKey: main.publicKey,
    expectedInstallationId: main.identity.installationId,
    expectedStoreId: main.identity.storeId,
    expectedRootVersion: main.expectedRootVersion,
    expectedAnchorDigest: main.expectedAnchorDigest,
  });
  if (verified.table.account !== '620444453976' || verified.table.region !== 'us-east-2' ||
      main.identity.storeId !== 'main') throw new Error('inspected authority unavailable');
  const bindingGuard = createOperationalV2FreshnessBindingGuard({
    bindings,
    verifiedHandover: input.verifiedHandover,
  });
  return createInspectedDynamoAuthorityCore({
    client: input.client,
    identity: main.identity,
    anchor: verified.table,
    timeoutMs: input.timeoutMs,
    assertDispatchAllowed() {
      if (!active()) throw new Error('inspected authority unavailable');
      return input.assertDispatchAllowed();
    },
    bindingGuard,
    verifiedHandover: input.verifiedHandover,
  }, revision);
}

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

function createInspectedDynamoAuthorityCore({ client, identity, anchor, timeoutMs, assertDispatchAllowed = () => {}, bindingGuard, verifiedHandover }, revision) {
  const boundIdentity = capturePlainData(identity, ['table', 'installationId', 'storeId', 'generationId', 'epochId']);
  const boundAnchor = captureFreshnessTableAnchor(anchor);
  if (boundIdentity.table !== boundAnchor.tableName) throw new Error('inspected authority unavailable');
  let closed = false, busy = false, poisoned = false, active, generationController;
  const pending = new Set();
  let activePayload, activeMethod;
  function checkDispatch() {
    requireSynchronousGuard(assertDispatchAllowed(), 'inspected authority unavailable');
    if (revision) core.capture(activeMethod, activePayload);
  }
  if (!client || typeof client.send !== 'function' || typeof client.config?.retryStrategy !== 'function' || typeof assertDispatchAllowed !== 'function') throw new Error('inspected authority unavailable');
  const guardedClient = Object.freeze({ async send(command, options) {
    checkDispatch();
    // maxAttempts alone does not constrain a custom retry strategy. Require
    // the known single-dispatch strategy before every call, including reads.
    const strategy = await client.config.retryStrategy();
    if (strategy !== singleAttemptRetryStrategy || closed || poisoned || options?.abortSignal?.aborted) throw new Error('inspected authority unavailable');
    const wrapped = bindingGuard ? bindingGuard.wrap(command) : { command, unwrap: value => value };
    const actual = Promise.resolve().then(() => {
      if (closed || poisoned || options?.abortSignal?.aborted) throw new Error('inspected authority unavailable');
      checkDispatch();
      return client.send(wrapped.command, options);
    }).then(value => wrapped.unwrap(value));
    pending.add(actual);
    actual.then(() => pending.delete(actual), () => pending.delete(actual));
    return actual;
  } });
  const options = { client: guardedClient, identity: boundIdentity, timeoutMs };
  const core = revision ? createOwnerRevisionDynamoClientCore(options, revision.permit) : createFreshnessDynamoClientCore(options);
  const unknown = () => Object.freeze({ transport: 'UNKNOWN', remoteState: 'UNCERTAIN', clean: false, admission: false, ack: false });

  async function perform(method, value) {
    if (closed || busy || poisoned) throw new Error('inspected authority unavailable');
    busy = true;
    let finish;
    active = new Promise(resolve => { finish = resolve; });
    let timer;
    try {
      // No inspection or mutation may start with a different operation. Keep
      // the immutable copy across asynchronous inspections and retry checks.
      if (revision) {
        activeMethod = method;
        activePayload = core.capture(method, value);
      }
      // Bound the complete inspection/operation/inspection sequence, not just
      // each individual AWS request. A timed-out mutation may still commit;
      // close the core and preserve uncertainty instead of permitting a retry.
      const outcome = await Promise.race([
        (async () => {
          const before = await inspectFreshnessTable({ client: guardedClient, anchor: boundAnchor, timeoutMs });
          if (closed || poisoned || before.matches !== true) throw new Error('identity unavailable');
          let outcome;
          if (method === 'observeFinalization' || method === 'observeFinalizationPrepared') {
            if (!verifiedHandover || !bindingGuard) throw new Error('authority unavailable');
            const prepared = method === 'observeFinalizationPrepared';
            const fields = prepared ? ['operationId','operationType','expectedVersion','previousCommitment','previousPosition','position','nextCommitment'] : ['expectedVersion', 'previousPosition', 'previousCommitment'];
            const payload = revision ? activePayload : capturePlainData(value, fields);
            if (Object.keys(payload).length !== fields.length) throw new Error('authority unavailable');
            const request = prepared ? buildOperationalAuthorityCurrentGenerationPreparedV2Observation(verifiedHandover, payload.operationId) : buildOperationalAuthorityCurrentGenerationV2Observation(verifiedHandover);
            generationController = new AbortController();
            const observed = await guardedClient.send(new TransactGetItemsCommand(request), { abortSignal: generationController.signal });
            if (observed?.$metadata?.httpStatusCode !== 200) throw new Error('authority unavailable');
            const matched = revision ? matchesRevisionPrepared(verifiedHandover, core, payload, observed) :
              prepared ? matchesOperationalAuthorityCurrentGenerationPreparedV2Observation(verifiedHandover, payload, observed) :
                matchesOperationalAuthorityCurrentGenerationV2Observation(verifiedHandover, payload, observed);
            outcome = Object.freeze({ transport: 'RESPONSE_RECEIVED', remoteState: matched ? (prepared ? 'PREPARED' : 'CONFIRMED') : 'UNCERTAIN', clean: false, admission: false, ack: false });
          } else outcome = await core[method](revision ? activePayload : value);
          if (closed || poisoned || outcome?.transport !== 'RESPONSE_RECEIVED') throw new Error('authority uncertain');
          const after = await inspectFreshnessTable({ client: guardedClient, anchor: boundAnchor, timeoutMs });
          if (closed || poisoned || after.matches !== true) throw new Error('identity unavailable');
          return outcome;
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { poisoned = true; core.close(); generationController?.abort(); reject(new Error('authority timeout')); }, timeoutMs); }),
      ]);
      if (closed || poisoned) throw new Error('authority uncertain');
      if (revision) checkDispatch();
      return outcome;
    } catch {
      poisoned = true;
      core.close();
      return unknown();
    } finally { clearTimeout(timer); activeMethod = activePayload = undefined; generationController = undefined; busy = false; active = undefined; finish(); }
  }

  function close() {
    if (busy || pending.size) poisoned = true;
    closed = true;
    core.close();
    generationController?.abort();
  }

  const authority = {
    confirm: value => perform('confirm', value),
    observe: value => perform('observe', value),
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
  };
  if (revision && core.discoverPrepared) return Object.freeze({
    ...authority,
    discoverPrepared: (value = {}) => perform('discoverPrepared', value),
    observeFinalizationPrepared: value => perform('observeFinalizationPrepared', value),
  });
  authority.reserve = value => perform('reserve', value);
  if (revision) return Object.freeze(authority);
  return Object.freeze({
    ...authority,
    claimCancellation: value => perform('claimCancellation', value),
    finalizeCancellation: value => perform('finalizeCancellation', value),
    installRecoveryBarrier: value => perform('installRecoveryBarrier', value),
    observeHead: value => perform('observeHead', value),
    ...(verifiedHandover ? { observeFinalization: value => perform('observeFinalization', value), observeFinalizationPrepared: value => perform('observeFinalizationPrepared', value) } : {}),
    discoverPrepared: () => perform('discoverPrepared'),
  });
}

// Keep the seven-row finalization proof and genesis floor of the common
// matcher. Only the STATE/OP interpretation uses the private revision grant.
function matchesRevisionPrepared(handover, core, payload, response) {
  const { newGenesis } = handover.payload;
  const rows = response.Responses;
  if (!Array.isArray(rows) || rows.length !== 7 ||
      BigInt(payload.expectedVersion) < BigInt(newGenesis.version) ||
      (payload.previousPosition === '0' && payload.previousCommitment !== newGenesis.commitment)) return false;
  const lineage = { $metadata:response.$metadata, Responses:[rows[0], ...rows.slice(2)] };
  return matchesOperationalAuthorityCurrentGenerationV2Records(handover, lineage) &&
    core.inspectPrepared(payload, { Responses:rows.slice(0, 2) }).remoteState === 'PREPARED';
}
