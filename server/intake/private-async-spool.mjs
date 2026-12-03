// Candidate private composition. It deliberately remains unavailable in
// production until host identity, path stability, authority, and fencing have
// been independently established. Never wire this module to public HTTP.
// The returned interface has fixed operations and never exposes SQLite handles,
// transaction callbacks, SQL, capabilities, or executor internals.
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { types } from "node:util";
import { bindIntakePeerGuards } from "./peer-channel.mjs";
import { createHash } from "node:crypto";
import { notificationEvidence } from "./coordinator-core.mjs";
import { assertBoundMainRunner, createAsyncCommitExecutor, runMainExecutorWithGuard } from "./async-commit-executor.mjs";
import { createSpoolStore } from "./spool-store.mjs";
import { createAsyncRecoveryRunner } from "./async-recovery-runner.mjs";
import { TokenNotInIndex } from "./token-reference-snapshot.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";
import { assertCandidateSuppressionSchema } from "./suppression-provenance-candidate.mjs";

const fields = ["spoolPath", "authority", "assertFence", "installationId", "tenantId", "storeId", "generationId", "epochId", "policyVersion", "integrityKey", "genesis", "maxRows", "maxBytes", "maxJournalEntries", "maxRecords", "maxPayloadBytes", "clock", "keyProvider", "attestationVerifier", "withIdentityLock", "withAsyncIdentityLock"];
const missingToken = Symbol("missing token");
const guardedSpools = new WeakMap();
const boundSendFences = new WeakMap();
const operationCapabilities = new WeakMap();
// A successful coordinator result is still not an HTTP/SQS acknowledgement.
// Keep the stronger, internal fact (the journalled commit was confirmed while
// the global guard remained held) out of the public result shape.  A trusted
// composition can transfer that fact exactly once without accepting a caller-
// supplied boolean or a copied result object.
const confirmedIngressResults = new WeakMap();
const confirmedPersistenceCapabilities = new WeakMap();
// A local fixture may adopt only the barrier already owned by this spool. This
// brand is never exposed, and cannot represent production authority/fencing.
const fixtureBarrierResumption = Symbol('fixture barrier resumption');
const fixtureBarrierCapabilities = new WeakMap();

// Private composition functions: neither capabilities nor callbacks are part of
// the spool's exposed fixed interface or accepted from a request.
function persistWithGlobalGuard(spool, intent, capability) {
  const entry = guardedSpools.get(spool);
  const guard = operationCapabilities.get(capability);
  if (!entry || !guard) throw new Error("private spool unavailable");
  return entry.persist(intent, guard);
}
function markGlobalGuardUncertain(spool) {
  guardedSpools.get(spool)?.uncertain();
}

function data(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("private spool unavailable");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.length !== allowed.length || keys.some((key) => typeof key !== "string" || !allowed.includes(key) || !("value" in descriptors[key]))) throw new Error("private spool unavailable");
  return Object.fromEntries(allowed.map((key) => [key, descriptors[key].value]));
}

function checkFence(fence) {
  if (typeof fence !== "function" || types.isProxy(fence)) throw new Error("private spool unavailable");
  requireSynchronousGuard(fence(), "private spool unavailable");
}

/** Internal composition only. Dependencies are supplied by a trusted future
 * bootstrap, never from HTTP/environment flags. Path and inode checks below do
 * not bind SQLite's internal descriptor, eliminate TOCTOU, or fence a process
 * with filesystem privileges; no acknowledgement or clean state is granted. */
export function createPrivateAsyncSpool(options) {
  return createPrivateSpool(options, false);
}

// Separate local-only entry point; the v2 spool is never silently adopted.
export function createPrivateOrderedAsyncSpool(options) {
  return createPrivateSpool(options, true);
}

function openPrivateExecutor(config, orderedSpool, assertFence) {
  if (process.env.NODE_ENV === "production") throw new Error("private spool unavailable");
  if (typeof config.spoolPath !== "string" || !isAbsolute(config.spoolPath) || resolve(config.spoolPath) !== config.spoolPath || realpathSync(config.spoolPath) !== config.spoolPath) throw new Error("private spool unavailable");
  checkFence(assertFence);
  const before = lstatSync(config.spoolPath);
  if (!before.isFile() || before.nlink !== 1 || (before.mode & 0o077) !== 0) throw new Error("private spool unavailable");
  const db = new DatabaseSync(config.spoolPath);
  try {
    if (orderedSpool) db.exec("PRAGMA foreign_keys=ON");
    const after = lstatSync(config.spoolPath);
    if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino || db.isTransaction !== false) throw new Error("private spool unavailable");
    checkFence(assertFence);
    const executor = createAsyncCommitExecutor({ db, authority: config.authority, assertFence, installationId: config.installationId, storeId: config.storeId, generationId: config.generationId, epochId: config.epochId, policyVersion: config.policyVersion, integrityKey: config.integrityKey, genesis: config.genesis, maxRows: config.maxRows, maxBytes: config.maxBytes, maxJournalEntries: config.maxJournalEntries, orderedSpool });
    return { db, executor };
  } catch {
    db.close();
    throw new Error("private spool unavailable");
  }
}

// Supervisor recovery after containment. The writer cannot borrow this connection.
// A matching last commit can be confirmed, but its pending intent still needs replay.
export async function reconcilePrivateOrderedSpoolCommit(options, withGlobalLock) {
  if (process.env.NODE_ENV === "production" || typeof withGlobalLock !== "function" || types.isProxy(withGlobalLock)) throw new Error("private recovery unavailable");
  const config = data(options, fields);
  let accepting = true, calls = 0, work, result;
  try {
    const outcome = await withGlobalLock(capability => {
      if (!accepting || ++calls !== 1) throw new Error("private recovery unavailable");
      const assertFence = () => {
        if (!accepting || calls !== 1) throw new Error("private recovery unavailable");
        requireSynchronousGuard(capability.assertHeld(), "private recovery unavailable", false);
        checkFence(config.assertFence);
      };
      work = (async () => {
        const { db, executor } = openPrivateExecutor(config, true, assertFence);
        try {
          const reconciled = await executor.reconcileCommitted();
          assertFence();
          result = reconciled;
          return reconciled;
        } finally {
          executor.close();
          db.close();
        }
      })();
      work.catch(() => {});
      return work;
    });
    if (calls !== 1 || !result || outcome !== result) throw new Error("private recovery unavailable");
    return result;
  } finally {
    accepting = false;
    if (work) await work.catch(() => {});
  }
}

function createPrivateSpool(options, orderedSpool) {
  if (process.env.NODE_ENV === "production") throw new Error("private spool unavailable");
  const config = data(options, fields);
  let activeGuard = null;
  let guardUncertain = false;
  const combinedFence = () => {
    checkFence(config.assertFence);
    if (activeGuard) checkFence(activeGuard);
    if (guardUncertain) throw new Error("private spool unavailable");
  };
  const { db, executor } = openPrivateExecutor(config, orderedSpool, combinedFence);
  try {
    const store = createSpoolStore({ db, installationId: config.installationId, tenantId: config.tenantId, generationId: config.generationId, policyVersion: config.policyVersion, maxRecords: config.maxRecords, maxPayloadBytes: config.maxPayloadBytes, clock: config.clock, keyProvider: config.keyProvider, attestationVerifier: config.attestationVerifier, withIdentityLock: config.withIdentityLock, asyncTransactionRunner: executor.run, withAsyncIdentityLock: config.withAsyncIdentityLock, schemaMode: orderedSpool ? "ordered-candidate" : "managed" });
    let closed = false;
    let pending = null;
    let sendWork = null;
    let closing = null;
    let globalLock = null;
    let recovery = null;
    const markUncertain = () => { guardUncertain = true; store.markUncertain(); };
    const assertNoRecoveryBlockers = () => {
      // Check persisted blockers under the same global guard used by ingress
      // and replay, including after reopening the spool in a fresh process.
      if (db.prepare("SELECT 1 FROM intake_spool_intents WHERE state='quarantine' LIMIT 1").get() ||
          db.prepare("SELECT 1 FROM intake_spool_conflicts LIMIT 1").get()) {
        markUncertain();
        throw new Error("private spool unavailable");
      }
    };
    async function persist(value) {
        if (!activeGuard) throw new Error("private spool unavailable");
        if (closed || pending) throw new Error("private spool unavailable");
        const intent = data(value, ["kind", "deliveryFields", "verifiedDigest", "plaintext"]);
        if (!Array.isArray(intent.deliveryFields) || types.isProxy(intent.deliveryFields)) throw new Error("private spool unavailable");
        const descriptors = Object.getOwnPropertyDescriptors(intent.deliveryFields);
        const count = descriptors.length?.value;
        if (!Number.isSafeInteger(count) || count < 1 || count > 2 || Reflect.ownKeys(descriptors).some((key) => typeof key !== "string" || (key !== "length" && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= count || !("value" in descriptors[key])))) || Array.from({ length: count }, (_, i) => descriptors[String(i)]?.value).some((x) => typeof x !== "string")) throw new Error("private spool unavailable");
        intent.deliveryFields = Array.from({ length: count }, (_, i) => descriptors[String(i)].value);
        pending = store.persistAsync(intent);
        try {
          const result = await pending;
          if (closed || !result || !["persisted", "duplicate", "conflict"].includes(result.status)) throw new Error("private spool unavailable");
          return Object.freeze({ status: result.status, clean: false, httpAcknowledgementPermitted: false });
        } finally { pending = null; }
    }
    const api = Object.freeze({
      async persist() { throw new Error("private spool unavailable"); },
      status() { return Object.freeze({ clean: false, httpAcknowledgementPermitted: false, closed, uncertain: guardUncertain || executor.status().uncertain }); },
      close() {
        if (!closing) {
          closed = true;
          closing = (async () => {
            if (recovery) await recovery.close();
            if (sendWork) await sendWork.catch(() => {});
            await Promise.resolve(pending).catch(() => {});
            executor.close();
            db.close();
          })();
        }
        return closing;
      },
    });
    const coordinators = new WeakSet();
    guardedSpools.set(api, {
      registerCoordinator(coordinator) { coordinators.add(coordinator); },
      bindSendFence(scope, lock, peer, mainDb) {
        const monitor = peer === undefined ? undefined : bindIntakePeerGuards(peer, coordinators);
        const identityFields = ["installationId", "tenantId", "storeId", "generationId", "epochId", "policyVersion"];
        const pinned = data(scope, identityFields);
        if (process.env.NODE_ENV === "production" || !orderedSpool || closed || !globalLock || lock !== globalLock || identityFields.some(name => config[name] !== pinned[name])) throw new Error("intake send fence unavailable");
        const blocked = Symbol("pending intake");
        let current;
        function assertActive(capability) {
          if (!current || (capability !== undefined && current.capability !== capability)) throw new Error("intake send fence unavailable");
          current.guard();
        }
        function assertTenant(tenant) {
          if (tenant !== pinned.tenantId) throw new Error("intake send fence unavailable");
        }
        async function withSendFence(callback, tenant) {
          assertTenant(tenant);
          let open = true, entered = false, completed = false, expected, work;
          try {
            const result = await lock(capability => {
              if (!open || entered || activeGuard || sendWork || closed || guardUncertain || executor.status().uncertain || db.isTransaction !== false) throw new Error("intake send fence unavailable");
              entered = true;
              const guard = () => {
                monitor?.assertConnected();
                if (process.env.NODE_ENV === "production" || !open || closed || guardUncertain) throw new Error("intake send fence unavailable");
                requireSynchronousGuard(capability.assertHeld(), "intake send fence unavailable", false);
                checkFence(config.assertFence);
              };
              // Defer entry until the lifetime is registered for close/drain.
              work = Promise.resolve().then(async () => {
                guard();
                if (activeGuard) throw new Error("intake send fence unavailable");
                activeGuard = guard;
                try {
                  // An earlier deferred event may hide a later unsubscribe.
                  // Only this connection reads the private spool. Keep the
                  // guard through provider dispatch and settlement.
                  const outstanding = db.prepare("SELECT 1 FROM main.intake_spool_intents WHERE state IS NOT 'applied' LIMIT 1").get()
                    || db.prepare("SELECT 1 FROM main.intake_spool_conflicts LIMIT 1").get();
                  guard();
                  if (outstanding || monitor?.busy()) expected = blocked;
                  else {
                    await executor.verifyOrderedSpoolHead();
                    guard();
                    // The peer may have received work during the remote read.
                    if (monitor?.busy()) expected = blocked;
                    else {
                      current = { capability, guard };
                      expected = await callback(capability);
                    }
                  }
                  guard();
                  completed = true;
                  return expected;
                } finally { current = undefined; activeGuard = null; }
              });
              sendWork = work;
              work.catch(() => {});
              return work;
            });
            if (!entered || !completed || result !== expected) throw new Error("intake send fence unavailable");
            if (result === blocked) throw new Error("intake send fence unavailable");
            return result;
          } finally {
            open = false;
            if (work) {
              await work.catch(() => {});
              if (sendWork === work) sendWork = null;
            }
          }
        }
        const fence = Object.freeze({ withSendFence, assertActive, assertTenant,
          assertConnected: () => monitor?.assertConnected(),
          assertReady: () => monitor?.assertReady(),
          assertFresh: (now, maxAgeMs) => monitor?.assertFresh(now, maxAgeMs) });
        boundSendFences.set(fence, { pinned, lock, peerBound: monitor !== undefined, mainDb });
        return fence;
      },
      bindGlobalLock(lock) {
        if (closed || (globalLock && globalLock !== lock)) throw new Error("private spool unavailable");
        globalLock = lock;
      },
      createRecovery({ mainDb, mainTransactionRunner, getMainRunner, policy, verifySns, batchSize, candidateProvenance = false, fixtureResume }) {
        if (closed || recovery || !globalLock) throw new Error("private spool unavailable");
        if (fixtureResume !== undefined && (fixtureResume !== fixtureBarrierResumption || process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || !orderedSpool || !getMainRunner)) throw new Error('private spool unavailable');
        let activeMainRunner = null;
        // A journalled barrier in the spool survives process death while a
        // principal commit or its external confirmation is still uncertain.
        const barrier = createHash("sha256").update("posta/private-replay-barrier/v1\0").update(config.installationId).update("\0").update(config.tenantId).digest();
        const changeBarrier = async (create) => {
          const outcome = await executor.run({ db, phase: "conflict" }, (tx) => {
            const result = create
              ? tx.prepare("INSERT OR IGNORE INTO intake_spool_conflicts(delivery,detected_at) VALUES (?,?)").run(barrier, "POSTA_INTERNAL_REPLAY_BARRIER_V1")
              : tx.prepare("DELETE FROM intake_spool_conflicts WHERE delivery=? AND detected_at='POSTA_INTERNAL_REPLAY_BARRIER_V1'").run(barrier);
            if (result.changes !== 1) throw new Error("private spool unavailable");
            return result.changes;
          });
          if (outcome?.confirmed !== true || outcome.value !== 1 || outcome.clean !== false || outcome.httpAcknowledgementPermitted !== false) throw new Error("private spool unavailable");
        };
        const withGlobalLock = async (callback) => globalLock(async (capability) => {
          if (closed || activeGuard || guardUncertain || typeof capability?.assertHeld !== "function") throw new Error("private spool unavailable");
          activeGuard = () => {
            if (closed) throw new Error("private spool unavailable");
            requireSynchronousGuard(capability.assertHeld(), "private spool unavailable");
          };
          try {
            checkFence(activeGuard);
            if (getMainRunner) {
              activeMainRunner = getMainRunner();
              assertBoundMainRunner(activeMainRunner, mainDb, config.installationId, config.policyVersion, config.generationId, config.epochId, config.storeId);
              checkFence(activeGuard);
            }
            if (candidateProvenance) {
              assertCandidateSuppressionSchema(mainDb);
              checkFence(activeGuard);
            }
            if (fixtureResume === fixtureBarrierResumption) {
              if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME ||
                  db.prepare("SELECT 1 FROM intake_spool_intents WHERE state='quarantine' LIMIT 1").get() ||
                  db.prepare("SELECT 1 FROM intake_spool_conflicts WHERE delivery<>? OR detected_at<>'POSTA_INTERNAL_REPLAY_BARRIER_V1' LIMIT 1").get(barrier) ||
                  !db.prepare("SELECT 1 FROM intake_spool_conflicts WHERE delivery=? AND detected_at='POSTA_INTERNAL_REPLAY_BARRIER_V1'").get(barrier)) throw new Error('private spool unavailable');
              await executor.verifyOrderedSpoolHead();
              checkFence(activeGuard);
              const capability = Object.freeze(Object.create(null));
              fixtureBarrierCapabilities.set(capability, { spool: api, mainDb, runner: activeMainRunner, guard: activeGuard, barrier });
              const binding = fixtureBarrierCapabilities.get(capability);
              fixtureBarrierCapabilities.delete(capability);
              if (!binding || binding.spool !== api || binding.mainDb !== mainDb || binding.runner !== activeMainRunner || binding.guard !== activeGuard || binding.barrier !== barrier) throw new Error('private spool unavailable');
            } else {
              assertNoRecoveryBlockers();
              await changeBarrier(true);
            }
            checkFence(activeGuard);
            const result = await callback(capability);
            checkFence(activeGuard);
            if (result?.quarantined) markUncertain();
            else if (fixtureResume !== fixtureBarrierResumption) await changeBarrier(false);
            checkFence(activeGuard);
            return result;
          } catch (error) {
            markUncertain();
            throw error;
          }
          finally { activeMainRunner = null; activeGuard = null; }
        });
        const boundMainRunner = getMainRunner ? (...args) => runMainExecutorWithGuard(activeMainRunner, () => {
          if (!activeGuard) throw new Error("private recovery unavailable");
          checkFence(activeGuard);
        }, ...args) : mainTransactionRunner;
        const runner = createAsyncRecoveryRunner({ spoolDb: db, mainDb, spoolStore: store,
          installationId: config.installationId, tenantId: config.tenantId, policyVersion: config.policyVersion,
          clock: config.clock, withIdentityLock: config.withIdentityLock,
          withAsyncIdentityLock: config.withAsyncIdentityLock, withGlobalLock,
          mainTransactionRunner: boundMainRunner, spoolTransactionRunner: executor.run, policy, verifySns, batchSize,
          internalReplayBarrier: barrier, orderedSpool, candidateProvenance });
        recovery = Object.freeze({
          async drain() {
            try {
              const result = await runner.drain();
              if (result.quarantined !== 0) markUncertain();
              return result;
            } catch (error) {
              markUncertain();
              throw error;
            }
          },
          status: () => runner.status(),
          close: () => runner.close(),
        });
        return recovery;
      },
      async persist(intent, guard) {
        if (activeGuard || guardUncertain || closed) throw new Error("private spool unavailable");
        activeGuard = guard;
        try { checkFence(activeGuard); assertNoRecoveryBlockers(); return await persist(intent); }
        finally { activeGuard = null; }
      },
      uncertain: markUncertain,
    });
    return api;
  } catch {
    executor?.close();
    db.close();
    throw new Error("private spool unavailable");
  }
}

const MAX_TOKEN_BYTES = 1024;
const MAX_REFERENCE_BYTES = 16384;
const text = (value, limit) => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= limit;
const digest = (bytes) => createHash("sha256").update(bytes).digest();

/**
 * This internal factory is not an HTTP or production bootstrap. The spool owns
 * its SQLite connection and awaits the external journal for each commit. The
 * global lock must cover token lookup and the entire asynchronous persistence.
 * A lost lock or uncertain commit cannot be translated into an HTTP success.
 */
export function createAsyncIntakeCoordinator({ spool, withGlobalLock, resolveToken, verifySns }) {
  if (typeof spool?.persist !== "function" || typeof spool?.close !== "function" || typeof withGlobalLock !== "function" || typeof resolveToken !== "function" || typeof verifySns !== "function" || [withGlobalLock, resolveToken, verifySns].some(types.isProxy)) throw new Error("invalid intake composition");
  guardedSpools.get(spool)?.bindGlobalLock(withGlobalLock);
  let closed = false;
  let pending = false;
  let closing;
  let coordinator;
  const confirmedTokenMisses = new WeakSet();
  const peerTokenMisses = new WeakSet();
  function requireOpen() {
    if (closed) throw new Error("intake unavailable");
  }
  function held(capability) {
    requireOpen();
    if (!capability || typeof capability.assertHeld !== "function") throw new Error("intake unavailable");
    requireSynchronousGuard(capability.assertHeld(), "intake unavailable");
  }
  async function submitUnderLock(makeIntent) {
    requireOpen();
    if (pending) throw new Error("intake unavailable");
    pending = true;
    let accepting = true;
    let calls = 0;
    let completed = false;
    let expected;
    let acceptedKind;
    let work;
    try {
      const result = await withGlobalLock((capability) => {
        if (!accepting || ++calls !== 1) throw new Error("intake unavailable");
        work = (async () => {
          held(capability);
          const candidate = makeIntent();
          const intent = types.isPromise(candidate) ? await candidate : candidate;
          held(capability);
          if (intent === missingToken) {
            expected = missingToken;
            completed = true;
            return expected;
          }
          acceptedKind = intent?.kind;
          const operation = Object.freeze(Object.create(null));
          operationCapabilities.set(operation, () => {
            if (!accepting) throw new Error("intake unavailable");
            held(capability);
          });
          let stored;
          try { stored = await persistWithGlobalGuard(spool, intent, operation); }
          finally { operationCapabilities.delete(operation); }
          held(capability);
          if (!stored || !["persisted", "duplicate"].includes(stored.status) || stored.clean !== false || stored.httpAcknowledgementPermitted !== false) throw new Error("intake unavailable");
          expected = Object.freeze({ status: stored.status, clean: false, httpAcknowledgementPermitted: false });
          completed = true;
          return expected;
        })();
        // A faulty lock may discard the callback promise; attach a handler so
        // the later failure is not an unhandled rejection. It is not cancelled.
        work.catch(() => {});
        return work;
      });
      if (calls !== 1 || !completed || result !== expected) throw new Error("intake unavailable");
      requireOpen();
      if (expected === missingToken) return expected;
      if (!['unsubscribe', 'sns'].includes(acceptedKind)) throw new Error("intake unavailable");
      confirmedIngressResults.set(expected, Object.freeze({
        coordinator,
        kind: acceptedKind,
        status: expected.status,
        assertOpen: requireOpen,
      }));
      return expected;
    } catch (error) {
      if (work && (!completed || expected === missingToken)) markGlobalGuardUncertain(spool);
      throw error;
    } finally {
      accepting = false;
      if (work) work.then(() => { pending = false; }, () => { pending = false; });
      else pending = false;
    }
  }
  async function submitUnsubscribe(token) {
    requireOpen();
    if (!text(token, MAX_TOKEN_BYTES)) throw new Error("invalid token");
    const outcome = await submitUnderLock(() => {
      // Only a miss reported by the resolver before any write can leave
      // the lock normally. Operational failures retain the uncertainty gate.
      const lookupFailure = (error) => {
        if (error instanceof TokenNotInIndex) return missingToken;
        throw error;
      };
      let resolved;
      try { resolved = resolveToken(token); } catch (error) { return lookupFailure(error); }
      const makeIntent = (value) => {
        if (!value || !text(value.deliveryId, 1024) || !(value.reference instanceof Uint8Array) || value.reference.byteLength < 1 || value.reference.byteLength > MAX_REFERENCE_BYTES) throw new Error("intake unavailable");
        const plaintext = Buffer.from(value.reference);
        return { kind: "unsubscribe", deliveryFields: [value.deliveryId], verifiedDigest: digest(plaintext), plaintext };
      };
      if (types.isPromise(resolved)) return Promise.prototype.then.call(resolved, makeIntent, lookupFailure);
      if (resolved && typeof resolved.then === "function") throw new Error("intake unavailable");
      return makeIntent(resolved);
    });
    if (outcome === missingToken) {
      // Only this post-lock outcome proves the lookup completed without a
      // write. A dependency can throw the same public error class itself.
      const error = new TokenNotInIndex();
      confirmedTokenMisses.add(error);
      throw error;
    }
    return outcome;
  }
  async function submitSns(input) {
    requireOpen();
    // Snapshot signed strings before the asynchronous verifier is called.
    const { copy, bytes } = notificationEvidence(input);
    if (await verifySns(copy) !== undefined) throw new Error("SNS verification unavailable");
    requireOpen();
    return submitUnderLock(() => ({ kind: "sns", deliveryFields: [copy.TopicArn, copy.MessageId], verifiedDigest: digest(bytes), plaintext: bytes }));
  }
  function status() { return Object.freeze({ clean: false, httpAcknowledgementPermitted: false }); }
  function close() {
    if (!closing) {
      closed = true;
      closing = Promise.resolve(spool.close());
    }
    return closing;
  }
  coordinator = Object.freeze({ submitUnsubscribe, submitSns, status, close,
    consumeConfirmedTokenMiss(error, forPeer = false) {
      if (!error || typeof error !== 'object' || !confirmedTokenMisses.delete(error)) return false;
      if (forPeer === true) peerTokenMisses.add(error);
      return true;
    },
    consumePeerTokenMiss: error => Boolean(error && typeof error === 'object' && peerTokenMisses.delete(error)) });
  guardedSpools.get(spool)?.registerCoordinator(coordinator);
  return coordinator;
}

/**
 * Transfers the exact confirmed-persistence fact produced by this module into
 * an opaque, one-shot capability.  This deliberately does not grant HTTP ACK,
 * SQS deletion, clean state, recovery completion, or permission to send.
 *
 * Losing the result (for example, a response loss or process crash) loses only
 * this transient capability: the durable identity remains and a source retry
 * can obtain a fresh capability from the idempotent duplicate path.
 */
export function claimPrivateConfirmedIntakePersistence(coordinator, result) {
  const state = result && typeof result === 'object' ? confirmedIngressResults.get(result) : undefined;
  if (!state || state.coordinator !== coordinator) throw new Error('confirmed intake persistence unavailable');
  confirmedIngressResults.delete(result);
  state.assertOpen();
  const capability = Object.freeze(Object.create(null));
  confirmedPersistenceCapabilities.set(capability, state);
  return capability;
}

/**
 * Consumes a confirmed-persistence capability once and projects only the
 * non-authorizing facts needed by a later trusted disposition gate.  Kind is
 * checked by the consumer so an unsubscribe receipt cannot be relabelled as an
 * SNS/SQS receipt (or vice versa).
 */
export function consumePrivateConfirmedIntakePersistence(capability, coordinator, expectedKind) {
  const state = capability && typeof capability === 'object' ? confirmedPersistenceCapabilities.get(capability) : undefined;
  confirmedPersistenceCapabilities.delete(capability);
  if (!state || state.coordinator !== coordinator || state.kind !== expectedKind || !['persisted', 'duplicate'].includes(state.status)) throw new Error('confirmed intake persistence unavailable');
  state.assertOpen();
  return Object.freeze({
    kind: state.kind,
    status: state.status,
    persistenceConfirmed: true,
    authorityAndFenceConfirmedAtCommit: true,
    authorityAndFenceCurrent: false,
    recoveryValidated: false,
    clean: false,
    httpAcknowledgementPermitted: false,
    deletePermitted: false,
  });
}

// For the trusted V2 bootstrap only. An empty local spool is one condition
// among others. The caller still verifies source coverage and host authority.
export function bindPrivateIntakeSendFence(spool, scope, lock, peer, mainDb) {
  const entry = guardedSpools.get(spool);
  if (!entry) throw new Error("intake send fence unavailable");
  return entry.bindSendFence(scope, lock, peer, mainDb);
}

// Accept only the exact in-process capability created for this scope and lock.
// A copied object or a fence without a bound peer cannot stand in for it.
export function requireBoundPrivateIntakeSendFence(fence, scope, lock) {
  const fields = ["installationId", "tenantId", "storeId", "generationId", "epochId", "policyVersion"];
  const pinned = data(scope, fields);
  const entry = boundSendFences.get(fence);
  // Accept either the original exact lock binding or the exact send wrapper
  // belonging to this private fence. The latter never exposes the raw lock and
  // still executes under the spool's guards. Copies cannot pass the WeakMap.
  if (!entry || !entry.peerBound || !entry.mainDb || (entry.lock !== lock && fence.withSendFence !== lock) || fields.some(name => entry.pinned[name] !== pinned[name])) throw new Error("intake send fence unavailable");
  fence.assertConnected();
  return fence;
}

export function assertBoundPrivateIntakeMain(fence, mainDb) {
  const entry = boundSendFences.get(fence);
  if (!entry?.peerBound || !entry.mainDb || entry.mainDb !== mainDb) throw new Error("intake send fence unavailable");
  fence.assertConnected();
}

// Experimental internal composition: the caller provides a separately owned
// principal connection/executor. The spool connection, journal and lock remain
// private and shared with ingress. This factory never grants HTTP acceptance.
export function createPrivateAsyncRecovery({ spool, mainDb, mainTransactionRunner, policy, verifySns, batchSize }) {
  if (process.env.NODE_ENV === "production") throw new Error("private recovery unavailable");
  const entry = guardedSpools.get(spool);
  if (!entry) throw new Error("private recovery unavailable");
  return entry.createRecovery({ mainDb, mainTransactionRunner, policy, verifySns, batchSize });
}

// Strict experimental variant binds each main transaction to the same global
// guard as the spool. The provider is trusted only to select an original main
// executor; runMainExecutorWithGuard rejects arbitrary functions or wrappers.
export function createBoundPrivateAsyncRecovery({ spool, mainDb, getMainRunner, policy, verifySns, batchSize, candidateProvenance = false }) {
  if (process.env.NODE_ENV === "production" || typeof getMainRunner !== "function" || types.isProxy(getMainRunner)) throw new Error("private recovery unavailable");
  const entry = guardedSpools.get(spool);
  if (!entry) throw new Error("private recovery unavailable");
  return entry.createRecovery({ mainDb, getMainRunner, policy, verifySns, batchSize, candidateProvenance });
}

// Fixture-only candidate. It cannot release the adopted barrier or authorize
// HTTP, sends or production recovery; source coverage has not been proven.
export function createFixtureBoundBarrierRecovery({ spool, mainDb, getMainRunner, policy, verifySns, batchSize }) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof getMainRunner !== 'function' || types.isProxy(getMainRunner)) throw new Error('private recovery unavailable');
  const entry = guardedSpools.get(spool);
  if (!entry) throw new Error('private recovery unavailable');
  return entry.createRecovery({ mainDb, getMainRunner, policy, verifySns, batchSize, fixtureResume: fixtureBarrierResumption });
}
