// Candidate lifecycle only: it does not establish a host fence or grant ingress.
// Callers must supply their own isolated resources and supervision. There is no
// executable production entrypoint or authority to ACK or delete messages here.
import { createExperimentalOwnedCoordinator } from './experimental-owned-coordinator.mjs';

// A watchdog writer may call this only after both authenticated peers have
// completed recent round trips. The callback is synchronous so a queued or
// rejected notification can never be mistaken for a heartbeat.
export function notifyExperimentalPeerWatchdog(root, notify, now, maxAgeMs) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME ||
      typeof root?.assertPeerFresh !== 'function' || typeof notify !== 'function' ||
      !Number.isSafeInteger(now) || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1) throw new Error('supervised coordinator unavailable');
  root.assertPeerFresh(now, maxAgeMs);
  if (notify() !== undefined) throw new Error('supervised coordinator unavailable');
}

// Begin all owned shutdowns before awaiting any one of them. A failing or
// stalled peer must not prevent the root from sealing admissions and starting
// its own drain. This remains experimental and is not a host fence.
export async function drainExperimentalCoordinator({ workerPeer, peer, root }) {
  const actions = [];
  if (workerPeer) actions.push(() => workerPeer.close());
  if (peer) actions.push(() => peer.close());
  if (root) actions.push(() => root.stop());
  const results = await Promise.allSettled(actions.map(action => Promise.resolve().then(action)));
  if (results.some(result => result.status !== 'fulfilled')) throw new Error('supervised coordinator shutdown unavailable');
  if (root) {
    const value = results.at(-1).value;
    if (!value || value.stopped !== true || value.uncertain !== false || value.clean !== false || value.admission !== false || value.ack !== false) throw new Error('supervised coordinator shutdown unavailable');
  }
}

export async function runExperimentalSupervisedCoordinator(options, { signal, peerFd, workerFd, workerOptions, onReady, onWatchdog, watchdogIntervalMs, watchdogMaxAgeMs } = {}) {
  const watchdogConfigured = onWatchdog !== undefined || watchdogIntervalMs !== undefined || watchdogMaxAgeMs !== undefined;
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME ||
      !signal || typeof signal.addEventListener !== 'function' || signal.aborted ||
      !options || typeof options.onFailure !== 'function' ||
      (peerFd !== undefined && (!Number.isSafeInteger(peerFd) || peerFd < 3)) ||
      (workerFd !== undefined && (process.env.NODE_ENV !== 'test' || !Number.isSafeInteger(workerFd) || workerFd < 3 || workerFd === peerFd || peerFd === undefined || options.enableWorker !== true || !workerOptions)) ||
      (workerFd === undefined && workerOptions !== undefined) || (onReady !== undefined && typeof onReady !== 'function') ||
      (watchdogConfigured && (process.env.NODE_ENV !== 'test' || typeof onWatchdog !== 'function' || peerFd === undefined || workerFd === undefined ||
        !Number.isSafeInteger(watchdogIntervalMs) || watchdogIntervalMs < 10 || watchdogIntervalMs > 5000 ||
        !Number.isSafeInteger(watchdogMaxAgeMs) || watchdogMaxAgeMs < watchdogIntervalMs || watchdogMaxAgeMs > 30000))) throw new Error('supervised coordinator unavailable');
  let failed = false, primaryError, hasPrimaryError = false, cleanupError, hasCleanupError = false, output;
  let wake;
  const stopped = new Promise(resolve => { wake = resolve; });
  let root, peer, workerPeer, closing = false, ready = false, releaseReady, watchdogTimer;
  const readiness = new Promise(resolve => { releaseReady = resolve; });
  // Begin closing immediately, including while start is waiting on external
  // work. The underlying coordinator drains in-flight operations before it
  // closes its database. A stuck dependency remains uncertain, never success.
  const abort = () => {
    closing = true;
    ready = false;
    releaseReady();
    wake();
    if (peer) void peer.close();
    if (workerPeer) void workerPeer.close();
    if (root) void root.stop().catch(() => {});
  };
  const failWatchdog = () => {
    if (closing || failed) return;
    failed = true;
    ready = false;
    releaseReady();
    wake();
    if (root) void root.stop().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    root = await createExperimentalOwnedCoordinator({ ...options, onFailure() {
      failed = true;
      // Best-effort notification is not awaited and is not evidence that an
      // alert was recorded or delivered; failure still closes the runner.
      try { void Promise.resolve(options.onFailure()).catch(() => {}); } catch {}
      wake();
    } });
    if (signal.aborted) throw new Error('supervised coordinator unavailable');
    await root.start();
    if (signal.aborted || failed) throw new Error('supervised coordinator unavailable');
    // The caller must authenticate and supply this already-connected socket.
    // This binding alone does not authorize an HTTP acknowledgement.
    if (peerFd !== undefined) {
      peer = root.attachPeer(peerFd, () => { if (!ready || closing || failed) throw new Error('supervised coordinator unavailable'); }, () => readiness);
      const watch = session => { void session.closed.then(() => {
        if (!closing) {
          failed = true;
          ready = false;
          releaseReady();
          wake();
          // Close admission promptly; the finalizer still drains the peer.
          void root.stop().catch(() => {});
        }
      }); };
      watch(peer);
      if (workerFd !== undefined) {
        workerPeer = await root.attachWorkerPeer(workerFd, workerOptions, () => {
          if (!ready || closing || failed) throw new Error('supervised coordinator unavailable');
        });
        watch(workerPeer);
      }
    }
    if (signal.aborted || failed) throw new Error('supervised coordinator unavailable');
    if (onReady) {
      const notification = onReady();
      if (notification !== undefined) {
        // The notification contract is synchronous. Consume a rejected
        // promise before rejecting the callback without opening admission.
        void Promise.resolve(notification).catch(() => {});
        throw new Error('supervised coordinator unavailable');
      }
    }
    if (signal.aborted || failed || closing) throw new Error('supervised coordinator unavailable');
    ready = true;
    releaseReady();
    if (watchdogConfigured) watchdogTimer = setInterval(() => {
      try { notifyExperimentalPeerWatchdog(root, onWatchdog, Date.now(), watchdogMaxAgeMs); }
      catch { failWatchdog(); }
    }, watchdogIntervalMs);
    await stopped;
    if (failed) throw new Error('supervised coordinator unavailable');
    const result = await root.stop();
    if (result?.stopped !== true || result.uncertain !== false || root.status().ownedDatabaseClosed !== true) throw new Error('supervised coordinator unavailable');
    output = Object.freeze({ stopped: true, admission: false, ack: false });
  } catch (error) {
    hasPrimaryError = true;
    primaryError = error;
  } finally {
    closing = true;
    ready = false;
    clearInterval(watchdogTimer);
    releaseReady();
    signal.removeEventListener('abort', abort);
    try { await drainExperimentalCoordinator({ workerPeer, peer, root }); }
    catch (error) { hasCleanupError = true; cleanupError = error; }
  }
  if (hasPrimaryError && hasCleanupError) throw new AggregateError([primaryError, cleanupError], 'supervised coordinator and shutdown unavailable', { cause: primaryError });
  if (hasPrimaryError) throw primaryError;
  if (hasCleanupError) throw cleanupError;
  return output;
}
