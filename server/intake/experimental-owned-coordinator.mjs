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

export async function createExperimentalOwnedCoordinator({ mainPath, mainExecutorOptions, enableWorker = false, ...rootOptions }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof enableWorker !== 'boolean' || (enableWorker && process.env.NODE_ENV !== 'test') || typeof mainPath !== 'string' || !isAbsolute(mainPath) || resolve(mainPath) !== mainPath || realpathSync(mainPath) !== mainPath || !mainExecutorOptions || typeof mainExecutorOptions.assertFence !== 'function' || typeof rootOptions.onFailure !== 'function' || Object.hasOwn(rootOptions, 'mainDb') || Object.hasOwn(rootOptions, 'getMainRunner') || Object.hasOwn(mainExecutorOptions, 'db') || mainExecutorOptions.resourceKind !== 'main' || mainExecutorOptions.requireScopedGuard !== true) throw new Error('owned coordinator unavailable');
  const check = () => {
    if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('owned coordinator unavailable');
    requireSynchronousGuard(mainExecutorOptions.assertFence(), 'owned coordinator unavailable');
    const current = lstatSync(mainPath);
    if (!current.isFile() || current.nlink !== 1 || (current.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && current.uid !== process.getuid())) throw new Error('owned coordinator unavailable');
    return current;
  };
  const before = check();
  // mode=rw asks SQLite to open an existing file without SQLITE_OPEN_CREATE,
  // even if the pathname disappears between the check and SQLite's open.
  const db = new DatabaseSync(`${pathToFileURL(mainPath).href}?mode=rw`);
  let executor, root, store, ownedDatabaseClosed = false;
  try {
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
        if (!closing) closing = (async () => {
          const result = await root.stop();
          executor.close();
          db.close();
          ownedDatabaseClosed = true;
          return result;
        })();
        return closing;
      };
    })();
    return Object.freeze({ start: () => root.start(), submitUnsubscribe: token => root.submitUnsubscribe(token), submitSns: value => root.submitSns(value), attachPeer: (fd, assertAdmission, waitReady) => root.attachPeer(fd, assertAdmission, waitReady), getSendFence: () => root.getSendFence(), withSendFence: (callback, tenant) => root.withSendFence(callback, tenant),
      async attachWorkerPeer(fd, options, assertAdmission = () => {}) {
        if (!store || process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof assertAdmission !== 'function') throw new Error('owned coordinator unavailable');
        const inputs = capturePlainData(options, ['identity', 'appUrl', 'send']);
        const gate = root.getSendFence();
        const runtime = await createOperationRuntimeV2({ store, identity: inputs.identity, appUrl: inputs.appUrl, send: inputs.send,
          withSendFence: gate.withSendFence, verifySendFence: value => { gate.assertActive(value); return { valid: true, held: true, generation: mainExecutorOptions.generationId }; } });
        return root.attachWorkerPeer(fd, runtime, store, assertAdmission);
      },
      status: () => Object.freeze({ ...root.status(), ownedDatabaseClosed }), stop });
  } catch (error) {
    if (root) await root.stop();
    executor?.close();
    db.close();
    throw error;
  }
}
