// Experimental ownership composition, not a host fence or production entry
// point. All external authorities, locks and transports remain untrusted for
// purposes of admitting production work; HTTP ACK and SQS delete stay disabled.
import { createPrivateOrderedAsyncSpool, createAsyncIntakeCoordinator, createBoundPrivateAsyncRecovery, bindPrivateIntakeSendFence } from './private-async-spool.mjs';
import { serveIntakePeer, serveExperimentalWorkerSendPeer } from './peer-channel.mjs';
import { assertExperimentalWorkerExecutorBinding } from '../operation-runtime-v2.mjs';
import { createExperimentalSnsDlqIngress } from './sns-dlq-ingress.mjs';
import { createExperimentalSqsDlqPoller } from './sqs-dlq-poller.mjs';
import { createExperimentalMediatedDlqPoller } from './mediated-dlq-poller.mjs';
import { createExperimentalRecoveredIntakeRunner } from './recovered-intake-runner.mjs';

export async function createExperimentalCoordinatorRoot({ spoolOptions, withGlobalLock, resolveToken, verifySns, mainDb, getMainRunner, policy, batchSize, candidateProvenance = false, topicArn, region, fetchCertificate, receive, closeReceiveAndWait, mediator, onFailure, idleDelayMs, maxRecoveryPasses }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('coordinator root unavailable');
  let spool, coordinator, recovery, source, reader, runner;
  let stopping = false, starting = false, running = false, shutdown, peer, workerPeer, sendFence;
  const ingressPending = new Set();
  const ownedCoordinator = Object.freeze({ async close() {
    stopping = true; running = false;
    if (workerPeer) await workerPeer.close();
    if (peer) await peer.close();
    while (ingressPending.size) await Promise.allSettled([...ingressPending]);
    await coordinator.close();
  } });
  try {
    spool = createPrivateOrderedAsyncSpool(spoolOptions);
    coordinator = createAsyncIntakeCoordinator({ spool, withGlobalLock, resolveToken, verifySns });
    recovery = createBoundPrivateAsyncRecovery({ spool, mainDb, getMainRunner, policy, verifySns, batchSize, candidateProvenance });
    const ingress = createExperimentalSnsDlqIngress({ topicArn, region, coordinator, fetchCertificate });
    source = createExperimentalSqsDlqPoller({ receive, ingress, closeReceiveAndWait });
    reader = createExperimentalMediatedDlqPoller({ mediator, poller: source, recovery });
    runner = createExperimentalRecoveredIntakeRunner({ reader, coordinator: ownedCoordinator, onFailure, idleDelayMs, maxRecoveryPasses });
  } catch (error) {
    if (reader) await reader.closeAndWait(); else if (source) await source.closeAndWait();
    if (recovery) await recovery.close();
    if (coordinator) await coordinator.close(); else if (spool) await spool.close();
    throw error;
  }
  function requireRunning() {
    if (!running || stopping || runner.status().state !== 'running' || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('coordinator root unavailable');
  }
  function submit(method, value) {
    requireRunning();
    const operation = Promise.resolve().then(() => { requireRunning(); return coordinator[method](value); });
    ingressPending.add(operation);
    operation.then(() => ingressPending.delete(operation), () => ingressPending.delete(operation));
    return operation;
  }
  return Object.freeze({
    async start() {
      if (starting || running || stopping) throw new Error('coordinator root unavailable');
      starting = true;
      try {
        const result = await runner.start();
        if (stopping || runner.status().state !== 'running') throw new Error('coordinator root unavailable');
        running = true;
        return result;
      } finally { starting = false; }
    },
    submitUnsubscribe(token) { return submit('submitUnsubscribe', token); },
    submitSns(envelope) { return submit('submitSns', envelope); },
    attachPeer(fd, assertAdmission = () => {}, waitReady = () => {}) {
      requireRunning();
      if (peer || typeof assertAdmission !== 'function' || typeof waitReady !== 'function') throw new Error('coordinator root unavailable');
      const candidate = serveIntakePeer(fd, coordinator, 10000, () => {
        requireRunning();
        if (assertAdmission() !== undefined) throw new Error('coordinator root unavailable');
      }, waitReady);
      try {
        const { installationId, tenantId, storeId, generationId, epochId, policyVersion } = spoolOptions;
        sendFence = bindPrivateIntakeSendFence(spool, { installationId, tenantId, storeId, generationId, epochId, policyVersion }, withGlobalLock, candidate, mainDb);
        peer = candidate;
        return peer;
      } catch (error) { void candidate.close(); throw error; }
    },
    withSendFence(callback, tenant) {
      requireRunning();
      if (!sendFence) throw new Error('coordinator root unavailable');
      return sendFence.withSendFence(callback, tenant);
    },
    getSendFence() {
      requireRunning();
      if (!sendFence) throw new Error('coordinator root unavailable');
      sendFence.assertConnected();
      return sendFence;
    },
    attachWorkerPeer(fd, runtime, store, assertAdmission = () => {}) {
      requireRunning();
      if (workerPeer || !sendFence || typeof assertAdmission !== 'function') throw new Error('coordinator root unavailable');
      assertExperimentalWorkerExecutorBinding(runtime, store, mainDb, sendFence.withSendFence);
      workerPeer = serveExperimentalWorkerSendPeer(fd, runtime, 10000, () => {
        requireRunning();
        if (assertAdmission() !== undefined) throw new Error('coordinator root unavailable');
      });
      return workerPeer;
    },
    stop() {
      if (!shutdown) {
        stopping = true;
        running = false;
        if (workerPeer) void workerPeer.close();
        if (peer) void peer.close();
        shutdown = runner.stop();
      }
      return shutdown;
    },
    status() { return Object.freeze({ ...runner.status(), clean: false, admission: false, ack: false }); },
  });
}
