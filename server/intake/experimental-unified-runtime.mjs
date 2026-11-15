// Synthetic same-process harness. ADR-014 requires separate application and
// coordinator identities; this composition cannot be used as a deployment
// entrypoint. It establishes no production admission, HTTP ACK or SQS delete.
import { capturePlainData } from '../plain-data.mjs';
import { bootstrapV2CoreForTest } from '../bootstrap-v2-core.mjs';
import { createAsyncCommitExecutor } from './async-commit-executor.mjs';
import { createExperimentalCoordinatorRoot } from './experimental-coordinator-root.mjs';

export async function createExperimentalUnifiedRuntime(configuration) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('unified runtime unavailable');
  const config = capturePlainData(configuration, ['mainDb', 'mainExecutorOptions', 'coordinatorOptions', 'coreOptions', 'intakeScope', 'peerFd', 'signal']);
  const executorOptions = capturePlainData(config.mainExecutorOptions);
  const coordinatorOptions = capturePlainData(config.coordinatorOptions);
  const coreOptions = capturePlainData(config.coreOptions);
  if (!config.mainDb || config.mainDb.isTransaction !== false || typeof config.mainDb.close !== 'function' ||
      !Number.isSafeInteger(config.peerFd) || config.peerFd < 3 ||
      Object.hasOwn(executorOptions, 'db') || Object.hasOwn(coordinatorOptions, 'mainDb') || Object.hasOwn(coordinatorOptions, 'getMainRunner') ||
      ['openExisting', 'withSendFence', 'intakeFence', 'intakeSpool', 'intakePeer', 'intakeScope'].some(key => Object.hasOwn(coreOptions, key)) ||
      typeof coordinatorOptions.onFailure !== 'function' ||
      (config.signal !== undefined && (!(config.signal instanceof AbortSignal) || config.signal.aborted))) throw new Error('unified runtime unavailable');
  let executor, root, peer, core, closing, ready = false, stopping = false, closed = false, failed = false, shutdownFailure = false, markFinished;
  const finished = new Promise(resolve => { markFinished = resolve; });
  let releaseReady;
  const readiness = new Promise(resolve => { releaseReady = resolve; });
  function close() {
    stopping = true;
    ready = false;
    releaseReady();
    core?.stopAdmissions();
    if (closed) return failed ? Promise.reject(new Error('unified runtime unavailable')) : Promise.resolve(Object.freeze({ stopped: true, admission: false, ack: false }));
    if (!closing) {
      const work = (async () => {
        if (root) {
          const result = await root.stop();
          if (result?.stopped !== true || result.uncertain !== false) { failed = true; shutdownFailure = true; }
        }
        if (core) core.close();
        else if (config.mainDb.isOpen) config.mainDb.close();
        executor?.close();
        closed = true;
        config.signal?.removeEventListener('abort', abort);
        markFinished();
        if (failed) throw new Error('unified runtime unavailable');
        return Object.freeze({ stopped: true, admission: false, ack: false });
      })();
      closing = work;
      void work.catch(() => {
        if (!closed) { failed = true; shutdownFailure = true; closing = undefined; }
      });
    }
    return closing;
  }
  function fail() {
    failed = true;
    releaseReady();
    try { void Promise.resolve(coordinatorOptions.onFailure()).catch(() => {}); } catch {}
    if (ready) void close().catch(() => {});
  }
  function abort() {
    if (stopping) return;
    stopping = true;
    ready = false;
    releaseReady();
    core?.stopAdmissions();
    // During startup, close the reader promptly but leave ownership of the
    // main connection to the startup finalizer until initialization settles.
    if (root) void root.stop().catch(() => { failed = true; });
    if (core) void close().catch(() => {});
  }
  config.signal?.addEventListener('abort', abort, { once: true });
  try {
    if (config.signal?.aborted) throw new Error('unified runtime unavailable');
    executor = createAsyncCommitExecutor({ ...executorOptions, db: config.mainDb });
    root = await createExperimentalCoordinatorRoot({ ...coordinatorOptions, mainDb: config.mainDb, getMainRunner: () => executor.run, onFailure: fail });
    if (stopping) throw new Error('unified runtime unavailable');
    await root.start();
    if (failed || stopping) throw new Error('unified runtime unavailable');
    peer = root.attachPeer(config.peerFd, () => { if (!ready || stopping || failed) throw new Error('unified runtime unavailable'); }, () => readiness);
    void peer.closed.then(() => { if (!stopping) fail(); });
    const intakeFence = root.getSendFence();
    core = await bootstrapV2CoreForTest({ ...coreOptions, openExisting: () => config.mainDb, withSendFence: intakeFence.withSendFence,
      intakeFence, intakeScope: config.intakeScope });
    if (failed || stopping) throw new Error('unified runtime unavailable');
    ready = true;
    releaseReady();
    return Object.freeze({ app: core.app, tick: () => {
      if (!ready || stopping || failed) throw new Error('unified runtime unavailable');
      return core.tick();
    }, close, finished, status: () => Object.freeze({ ready, stopping, closed, failed, shutdownFailure, admission: false, ack: false }) });
  } catch {
    failed = true;
    config.signal?.removeEventListener('abort', abort);
    await close().catch(() => {});
    throw new Error('unified runtime unavailable');
  }
}
