// Candidate lifecycle only: it does not establish a host fence or grant ingress.
// Callers must supply their own isolated resources and supervision. There is no
// executable production entrypoint or authority to ACK or delete messages here.
import { createExperimentalOwnedCoordinator } from './experimental-owned-coordinator.mjs';

export async function runExperimentalSupervisedCoordinator(options, { signal, peerFd, workerFd, workerOptions, onReady } = {}) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME ||
      !signal || typeof signal.addEventListener !== 'function' || signal.aborted ||
      !options || typeof options.onFailure !== 'function' ||
      (peerFd !== undefined && (!Number.isSafeInteger(peerFd) || peerFd < 3)) ||
      (workerFd !== undefined && (process.env.NODE_ENV !== 'test' || !Number.isSafeInteger(workerFd) || workerFd < 3 || workerFd === peerFd || peerFd === undefined || options.enableWorker !== true || !workerOptions)) ||
      (workerFd === undefined && workerOptions !== undefined) || (onReady !== undefined && typeof onReady !== 'function')) throw new Error('supervised coordinator unavailable');
  let failed = false;
  let wake;
  const stopped = new Promise(resolve => { wake = resolve; });
  let root, peer, workerPeer, closing = false, ready = false, releaseReady;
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
    await stopped;
    if (failed) throw new Error('supervised coordinator unavailable');
    const result = await root.stop();
    if (result?.stopped !== true || result.uncertain !== false || root.status().ownedDatabaseClosed !== true) throw new Error('supervised coordinator unavailable');
    return Object.freeze({ stopped: true, admission: false, ack: false });
  } finally {
    closing = true;
    ready = false;
    releaseReady();
    signal.removeEventListener('abort', abort);
    if (workerPeer) await workerPeer.close();
    if (peer) await peer.close();
    if (root) await root.stop();
  }
}
