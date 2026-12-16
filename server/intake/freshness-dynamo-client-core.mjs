// Internal candidate transport for ADR-018. Not an authority, lock, receiver,
// or sandbox against privileged code. Test harnesses may exercise this core
// with a synthetic client; only the fixed production factory constructs the
// real SDK client. No result grants admission, ACK, cutover or clean.
import { createHash } from "node:crypto";
import { types } from "node:util";
import { TransactGetItemsCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { createOwnerRevisionDynamoProtocol, buildFreshnessHeadObservation, matchesConfirmedFreshnessHead, buildFreshnessCancellationClaim, buildFreshnessCancellationFinalization, buildFreshnessConfirmation, buildFreshnessRecoveryBarrier, buildFreshnessReservation, buildFreshnessSnapshot, inspectFreshnessSnapshot } from "./freshness-dynamo-protocol.mjs";

const identityFields = ["table", "installationId", "storeId", "generationId", "epochId"];
const operationFields = ["operationId", "operationType", "expectedVersion", "previousCommitment", "previousPosition"];
const result = (transport, remoteState = "UNCERTAIN") => Object.freeze({ transport, remoteState, clean: false, admission: false, ack: false });

// Reject accessors, prototypes and unknown fields before reading any values.
// This is an internal boundary, not protection against privileged code or a
// dishonest client supplied by an untrusted composition.
function copyFields(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("invalid authority configuration");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.length !== fields.length || keys.some((key) => typeof key !== "string" || !fields.includes(key) || !("value" in descriptors[key]))) throw new Error("invalid authority configuration");
  return Object.fromEntries(fields.map((key) => [key, descriptors[key].value]));
}

function timed(promise, timeoutMs, controller) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error("authority timeout")); }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Internal core only. Runtime composition fixes the SDK retry strategy and
 * client privately. A timed-out request may still complete remotely.
 */
export function createFreshnessDynamoClientCore(options) {
  return createCore(options);
}

export function createOwnerRevisionDynamoClientCore({ client, identity, timeoutMs }, permit) {
  const bound = Object.freeze(copyFields(identity, identityFields));
  return createCore({ client, identity: bound, timeoutMs }, createOwnerRevisionDynamoProtocol(bound, permit));
}

function createCore({ client, identity, timeoutMs }, revision) {
  const boundIdentity = Object.freeze(copyFields(identity, identityFields));
  if (!client || typeof client.send !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error("invalid authority configuration");
  let closed = false;
  let busy = false;
  let uncertain = false;
  let activeController;

  function request(value, confirmation = false) {
    const fields = confirmation ? [...operationFields, "position", "nextCommitment"] : operationFields;
    return Object.freeze({ ...boundIdentity, ...copyFields(value, fields) });
  }

  async function dispatch(command, controller) {
    // No send may start after close, including a close in the microtask between
    // invocation and SDK dispatch. Abort after dispatch is not cancellation
    // evidence; any such outcome remains UNKNOWN.
    return timed(Promise.resolve().then(() => {
      if (closed || controller.signal.aborted) throw new Error("authority unavailable");
      revision?.assertCurrent();
      return client.send(command, { abortSignal: controller.signal });
    }), timeoutMs, controller);
  }

  async function readSnapshot(value, headOnly, discovery = false) {
    if (closed || busy) throw new Error("authority unavailable");
    if (value && types.isProxy(value)) throw new Error("invalid authority configuration");
    const fields = headOnly ? ["expectedVersion", "previousPosition", "previousCommitment"] : value && Object.hasOwn(value, "nextCommitment") ? [...operationFields, "position", "nextCommitment"] : operationFields;
    // A committed recovery already knows its exact OP. Read STATE and that
    // OP in one guarded transaction, never follow an arbitrary remote hint.
    const input = discovery ? revision.discovery(value) : revision ? revision.capture("observe", value) :
      Object.freeze({ ...boundIdentity, ...copyFields(value, fields) });
    const request = revision ? revision.observe(input) : headOnly ? buildFreshnessHeadObservation(input) : buildFreshnessSnapshot(input);
    busy = true;
    const controller = new AbortController();
    activeController = controller;
    try {
      const response = await dispatch(new TransactGetItemsCommand(request), controller);
      // The SDK's HTTP status is necessary but is not evidence of trusted AWS
      // identity, a lock, a complete local ledger or a current snapshot.
      if (closed || response?.$metadata?.httpStatusCode !== 200) return result("UNKNOWN");
      if (headOnly) return result("RESPONSE_RECEIVED", matchesConfirmedFreshnessHead(input, response) ? "CONFIRMED" : "UNCERTAIN");
      const observed = revision ? revision.inspect(input, response) : inspectFreshnessSnapshot(input, response);
      if (discovery) {
        revision.capture("discoverPrepared", value);
        if (observed.remoteState !== "PREPARED") return result("RESPONSE_RECEIVED");
        return Object.freeze({ ...result("RESPONSE_RECEIVED", "PREPARED"), operation:input });
      }
      return result("RESPONSE_RECEIVED", observed.remoteState);
    } catch { return result("UNKNOWN"); }
    finally { activeController = undefined; busy = false; }
  }

  // Discover a remotely PREPARED operation after a process lost its in-memory
  // ID. The first read is only a hint: the second is a coordinated state and
  // ledger snapshot, revalidated against the fixed identity and every field.
  // Absence and races are ambiguous; this never authorizes a transition.
  async function discoverPrepared() {
    if (closed || busy) throw new Error("authority unavailable");
    const seed = { ...boundIdentity, operationId: "discovery", operationType: "nonce", expectedVersion: "0", previousPosition: "0", previousCommitment: "0".repeat(64) };
    const stateGet = buildFreshnessSnapshot(seed).TransactItems[0];
    busy = true;
    const controller = new AbortController();
    activeController = controller;
    try {
      const first = await dispatch(new TransactGetItemsCommand({ TransactItems: [stateGet] }), controller);
      if (closed || first?.$metadata?.httpStatusCode !== 200 || first.Responses?.length !== 1) return result("UNKNOWN");
      const state = first.Responses[0]?.Item;
      const operationId = state?.operation_id?.S;
      if (!["PREPARED", "CANCELLING"].includes(state?.state?.S) || typeof operationId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(operationId)) return result("RESPONSE_RECEIVED");
      const hint = { ...seed, operationId };
      const second = await dispatch(new TransactGetItemsCommand(buildFreshnessSnapshot(hint)), controller);
      if (closed || second?.$metadata?.httpStatusCode !== 200 || second.Responses?.length !== 2) return result("UNKNOWN");
      const ledger = second.Responses[1]?.Item;
      const operation = { operationId, operationType: ledger?.operation_type?.S, expectedVersion: ledger?.expected_version?.N, previousCommitment: ledger?.previous_commitment?.S, previousPosition: ledger?.previous_position?.N };
      const request = { ...boundIdentity, ...operation };
      const observed = inspectFreshnessSnapshot(request, second).remoteState;
      if (!["PREPARED", "CANCELLING"].includes(observed)) return result("RESPONSE_RECEIVED");
      if (state.state.S === "CANCELLING" && observed !== "CANCELLING") return result("RESPONSE_RECEIVED");
      return Object.freeze({ ...result("RESPONSE_RECEIVED", observed), operation: Object.freeze(operation) });
    } catch { return result("UNKNOWN"); }
    finally { activeController = undefined; busy = false; }
  }

  async function transition(kind, value) {
    if (closed || busy || uncertain) throw new Error("authority unavailable");
    const input = revision ? revision.capture(kind, value) : request(value, kind === "confirm" || kind === "finalizeCancellation");
    const builder = { reserve: buildFreshnessReservation, confirm: buildFreshnessConfirmation, claimCancellation: buildFreshnessCancellationClaim, finalizeCancellation: buildFreshnessCancellationFinalization, installRecoveryBarrier: buildFreshnessRecoveryBarrier }[kind];
    const params = revision ? revision[kind](input) : builder(input);
    // Token is deterministic for this exact transaction, including transition
    // type. AWS's token window is not a durable idempotency mechanism.
    params.ClientRequestToken = createHash("sha256").update(kind).update("\0").update(JSON.stringify(params)).digest("hex").slice(0, 36);
    busy = true;
    const controller = new AbortController();
    activeController = controller;
    try {
      const response = await dispatch(new TransactWriteItemsCommand(params), controller);
      if (closed || response?.$metadata?.httpStatusCode !== 200) { uncertain = true; return result("UNKNOWN"); }
      revision?.assertCurrent(input);
      // Even a known HTTP 200 cannot prove local SQLite durability or fencing.
      return result("RESPONSE_RECEIVED");
    } catch {
      // Includes conditional failure: without a verified joint snapshot and
      // independent authority, do not infer the reason or that no write landed.
      uncertain = true;
      return result("UNKNOWN");
    } finally { activeController = undefined; busy = false; }
  }

  const operations = {
    confirm: (value) => transition("confirm", value),
    observe: value => readSnapshot(value, false),
    close() { closed = true; activeController?.abort(); },
  };
  if (revision?.discovery) return Object.freeze({
    ...operations, capture:revision.capture, inspectPrepared:revision.inspectPrepared,
    discoverPrepared: value => readSnapshot(value, false, true),
  });
  operations.reserve = value => transition("reserve", value);
  if (revision) return Object.freeze({ ...operations, capture: revision.capture, assertCurrent: revision.assertCurrent });
  return Object.freeze({
    ...operations,
    claimCancellation: (value) => transition("claimCancellation", value),
    finalizeCancellation: (value) => transition("finalizeCancellation", value),
    installRecoveryBarrier: (value) => transition("installRecoveryBarrier", value),
    observeHead: value => readSnapshot(value, true),
    discoverPrepared,
  });
}
