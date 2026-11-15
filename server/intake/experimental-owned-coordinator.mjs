// Experimental ownership boundary for a pre-existing private main database.
// Path checks do not bind SQLite's descriptor or prevent another writer. Host
// fencing, AWS authority and production/HTTP admission remain unproven.
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createAsyncCommitExecutor } from './async-commit-executor.mjs';
import { createExperimentalCoordinatorRoot } from './experimental-coordinator-root.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';
import { createStoreFromValidatedConnection } from '../db.mjs';
import { createOperationRuntimeV2 } from '../operation-runtime-v2.mjs';
import { capturePlainData } from '../plain-data.mjs';
import { findSessionUser, publicSessionUser } from '../session-identity.mjs';
import { serveExperimentalSessionPeer } from './experimental-session-peer.mjs';
import { createBoundDlqMediatorClient } from './bound-dlq-mediator-client.mjs';
import { createBoundMainMediatorClient } from './bound-main-mediator-client.mjs';
import { loadProtectedDlqPublicFiles } from './protected-dlq-source.mjs';

// Experimental owner shutdown: seal the root even if the session channel is
// stuck or fails, but retain the database until every owned operation drains.
// A remote result marked uncertain is preserved; this is not reconciliation.
export async function drainExperimentalOwnedResources({ root, sessionPeer, ownedMediator, ownedMainMediator, executor, db }) {
  if (typeof root?.stop !== 'function' || typeof executor?.close !== 'function' || typeof db?.close !== 'function') throw new Error('owned coordinator shutdown unavailable');
  const unsafeMode = () => process.env.NODE_ENV !== 'test' || Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);
  const unsafeAtStart = unsafeMode();
  const validRoot = value => value && value.stopped === true && typeof value.uncertain === 'boolean' && value.clean === false && value.admission === false && value.ack === false;
  const rootDrain = Promise.resolve().then(() => root.stop());
  const sessionDrain = sessionPeer ? Promise.resolve().then(() => sessionPeer.close()) : Promise.resolve();
  // A rejected, malformed or uncertain root stop does not prove that its
  // users have stopped touching the mediator. Retain it in those cases.
  const mediatorDrain = rootDrain.then(value => validRoot(value) && value.uncertain === false ? ownedMediator?.closeAndWait() : undefined, () => undefined);
  const mainDrain = rootDrain.then(value => validRoot(value) && value.uncertain === false ? ownedMainMediator?.closeAndWait() : undefined, () => undefined);
  const [rootResult, sessionResult, mediatorResult, mainResult] = await Promise.allSettled([rootDrain, sessionDrain, mediatorDrain, mainDrain]);
  const failures = [rootResult, sessionResult, mediatorResult, mainResult].filter(value => value.status === 'rejected').map(value => value.reason);
  if (failures.length) throw new AggregateError(failures, 'owned coordinator shutdown unavailable');
  let result = rootResult.value;
  if (!validRoot(result)) throw new Error('owned coordinator shutdown unavailable');
  if (result.uncertain) return Object.freeze({ result, databaseClosed: false });
  for (const [mediator, outcome] of [[ownedMediator, mediatorResult], [ownedMainMediator, mainResult]]) {
    if (!mediator) continue;
    const drained = outcome.value;
    if (!drained || drained.closed !== true || typeof drained.uncertain !== 'boolean' || drained.clean !== false || drained.admission !== false || drained.ack !== false) throw new Error('owned coordinator shutdown unavailable');
    if (drained.uncertain) result = Object.freeze({ ...result, uncertain: true });
  }
  if (unsafeAtStart || unsafeMode()) result = Object.freeze({ ...result, uncertain: true });
  if (result.uncertain) return Object.freeze({ result, databaseClosed: false });
  executor.close();
  db.close();
  return Object.freeze({ result, databaseClosed: true });
}

export async function createExperimentalOwnedCoordinator({ mainPath, mainExecutorOptions, enableWorker = false, mainConnection, dlqConnection, dlqProtectedSource, ...rootOptions }) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof enableWorker !== 'boolean' || typeof mainPath !== 'string' || !isAbsolute(mainPath) || resolve(mainPath) !== mainPath || realpathSync(mainPath) !== mainPath || !mainExecutorOptions || typeof mainExecutorOptions.assertFence !== 'function' || typeof rootOptions.onFailure !== 'function' || Object.hasOwn(rootOptions, 'mainDb') || Object.hasOwn(rootOptions, 'getMainRunner') || Object.hasOwn(mainExecutorOptions, 'db') || mainExecutorOptions.resourceKind !== 'main' || mainExecutorOptions.requireScopedGuard !== true) throw new Error('owned coordinator unavailable');
  const check = () => {
    if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('owned coordinator unavailable');
    requireSynchronousGuard(mainExecutorOptions.assertFence(), 'owned coordinator unavailable');
    if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('owned coordinator unavailable');
    const current = lstatSync(mainPath);
    if (!current.isFile() || current.nlink !== 1 || (current.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && current.uid !== process.getuid())) throw new Error('owned coordinator unavailable');
    return current;
  };
  const before = check();
  // mode=rw asks SQLite to open an existing file without SQLITE_OPEN_CREATE,
  // even if the pathname disappears between the check and SQLite's open.
  const db = new DatabaseSync(`${pathToFileURL(mainPath).href}?mode=rw`);
  let executor, root, store, sessionPeer, ownedMediator, ownedMainMediator, shuttingDown = false, ownedDatabaseClosed = false;
  let shutdownDisposition = 'running';
  try {
    if (mainConnection !== undefined) {
      if (Object.hasOwn(mainExecutorOptions, 'authority')) throw new Error('owned coordinator unavailable');
      const connection = capturePlainData(mainConnection, ['bundleBytes', 'trustedPins', 'origin', 'expectedOrigin', 'privateKey', 'certificatePem', 'serverCaPem', 'expectedServerCaSha256', 'endpointSignature', 'timeoutMs']);
      const pins = capturePlainData(connection.trustedPins, ['publicKeyPem', 'rootVersion', 'anchorDigest', 'bindingDigest', 'installationId', 'storeId', 'generationId', 'epochId']);
      const spool = capturePlainData(rootOptions.spoolOptions);
      if (['installationId', 'generationId', 'epochId'].some(key => typeof pins[key] !== 'string' || pins[key] !== mainExecutorOptions[key] || pins[key] !== spool[key]) || pins.storeId !== mainExecutorOptions.storeId) throw new Error('owned coordinator unavailable');
      ownedMainMediator = createBoundMainMediatorClient(connection);
      mainExecutorOptions = { ...mainExecutorOptions, authority: ownedMainMediator };
    }
    if (dlqConnection !== undefined && dlqProtectedSource !== undefined) throw new Error('owned coordinator unavailable');
    if (dlqProtectedSource !== undefined) {
      const protectedInput = capturePlainData(dlqProtectedSource, ['trustedPins', 'privateKey', 'timeoutMs']);
      if (Object.keys(protectedInput).length !== 3) throw new Error('owned coordinator unavailable');
      dlqConnection = { ...loadProtectedDlqPublicFiles(), ...protectedInput };
    }
    if (dlqConnection !== undefined) {
      if (Object.hasOwn(rootOptions, 'mediator')) throw new Error('owned coordinator unavailable');
      const connection = capturePlainData(dlqConnection, ['bundleBytes', 'trustedPins', 'origin', 'expectedOrigin', 'privateKey', 'certificatePem', 'serverCaPem', 'expectedServerCaSha256', 'endpointSignature', 'timeoutMs']);
      const pins = capturePlainData(connection.trustedPins, ['publicKeyPem', 'rootVersion', 'anchorDigest', 'bindingDigest', 'installationId', 'generationId', 'epochId', 'sessionId']);
      const spool = capturePlainData(rootOptions.spoolOptions);
      if (['installationId', 'generationId', 'epochId'].some(key => typeof pins[key] !== 'string' || pins[key] !== mainExecutorOptions[key] || pins[key] !== spool[key])) throw new Error('owned coordinator unavailable');
      ownedMediator = createBoundDlqMediatorClient(connection);
      rootOptions.mediator = ownedMediator;
    }
    const after = check();
    if (before.dev !== after.dev || before.ino !== after.ino || db.isTransaction !== false) throw new Error('owned coordinator unavailable');
    const assertMainPath = () => {
      const current = check();
      if (before.dev !== current.dev || before.ino !== current.ino) throw new Error('owned coordinator unavailable');
      return true;
    };
    store = enableWorker ? await createStoreFromValidatedConnection(db) : undefined;
    const mainDb = store ? store.db : db;
    executor = createAsyncCommitExecutor({ ...mainExecutorOptions, db: mainDb, assertFence: assertMainPath });
    const originalFailure = rootOptions.onFailure;
    let stop;
    root = await createExperimentalCoordinatorRoot({ ...rootOptions, mainDb, getMainRunner: () => executor.run,
      onFailure() { try { void Promise.resolve(originalFailure()).catch(() => {}); } catch {} queueMicrotask(() => { void stop().catch(() => {}); }); } });
    stop = (() => {
      let closing;
      return () => {
        if (!closing) { shuttingDown = true; shutdownDisposition = 'draining'; closing = (async () => {
          try {
            const outcome = await drainExperimentalOwnedResources({ root, sessionPeer, ownedMediator, ownedMainMediator, executor, db });
            ownedDatabaseClosed = outcome.databaseClosed;
            shutdownDisposition = outcome.databaseClosed && outcome.result.uncertain === false ? 'drained' : 'reconciliation-required';
            return outcome.result;
          } catch (error) {
            shutdownDisposition = 'reconciliation-required';
            throw error;
          }
        })(); }
        return closing;
      };
    })();
    return Object.freeze({ start: () => root.start(), submitUnsubscribe: token => root.submitUnsubscribe(token), submitSns: value => root.submitSns(value), attachPeer: (fd, assertAdmission, waitReady) => root.attachPeer(fd, assertAdmission, waitReady), getSendFence: () => root.getSendFence(), withSendFence: (callback, tenant) => root.withSendFence(callback, tenant), assertPeerFresh: (now, maxAgeMs) => root.assertPeerFresh(now, maxAgeMs),
      async attachWorkerPeer(fd, options, assertAdmission = () => {}) {
        if (!store || process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof assertAdmission !== 'function') throw new Error('owned coordinator unavailable');
        const inputs = capturePlainData(options, ['identity', 'appUrl', 'send']);
        const gate = root.getSendFence();
        const runtime = await createOperationRuntimeV2({ store, identity: inputs.identity, appUrl: inputs.appUrl, send: inputs.send,
          withSendFence: gate.withSendFence, verifySendFence: value => { gate.assertActive(value); return { valid: true, held: true, generation: mainExecutorOptions.generationId }; } });
        return root.attachWorkerPeer(fd, runtime, store, assertAdmission);
      },
      attachSessionPeer(fd, assertAdmission = () => {}) {
        if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || sessionPeer || shuttingDown || root.status().state !== 'running' || typeof assertAdmission !== 'function') throw new Error('owned coordinator unavailable');
        const guard = () => {
          if (shuttingDown || root.status().state !== 'running' || assertMainPath() !== true || assertAdmission() !== undefined) throw new Error('owned coordinator unavailable');
        };
        sessionPeer = serveExperimentalSessionPeer(fd, token => publicSessionUser(findSessionUser(mainDb, token, Date.now())), guard);
        void sessionPeer.closed.then(() => { if (!shuttingDown) void stop().catch(() => {}); });
        return sessionPeer;
      },
      status() {
        const state = root.status();
        return Object.freeze({ ...state, uncertain: state.uncertain || shutdownDisposition === 'reconciliation-required',
          ownedDatabaseClosed, shutdownDisposition });
      }, stop });
  } catch (error) {
    try { if (root) await root.stop(); }
    finally { await Promise.all([ownedMediator?.closeAndWait(), ownedMainMediator?.closeAndWait()]); }
    executor?.close();
    db.close();
    throw error;
  }
}
