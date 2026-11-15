// Experimental ownership composition, not a host fence or production entry
// point. All external authorities, locks and transports remain untrusted for
// purposes of admitting production work; HTTP ACK and SQS delete stay disabled.
import { createPrivateOrderedAsyncSpool, createAsyncIntakeCoordinator, createBoundPrivateAsyncRecovery, bindPrivateIntakeSendFence } from './private-async-spool.mjs';
import { serveIntakePeer, serveExperimentalWorkerSendPeer, bindExperimentalWorkerPeerGuards } from './peer-channel.mjs';
import { assertExperimentalWorkerExecutorBinding } from '../operation-runtime-v2.mjs';
import { createExperimentalSnsDlqIngress } from './sns-dlq-ingress.mjs';
import { createExperimentalSqsDlqPoller } from './sqs-dlq-poller.mjs';
import { createExperimentalMediatedDlqPoller } from './mediated-dlq-poller.mjs';
import { createExperimentalRecoveredIntakeRunner } from './recovered-intake-runner.mjs';
import { createSnsVerifier } from '../ses-events.mjs';
import { types } from 'node:util';
import { createExperimentalLocalSerialArbiter } from './experimental-local-serial-arbiter.mjs';
import { notificationEvidence } from './coordinator-core.mjs';
import { capturePlainData } from '../plain-data.mjs';
import { createExperimentalInspectedSqsReceiver } from './sqs-inspected-receiver.mjs';
import { createExperimentalOwnedSqsReceiver } from './owned-sqs-receiver.mjs';

export async function createExperimentalCoordinatorRoot({ spoolOptions, withGlobalLock, resolveToken, verifySns, mainDb, getMainRunner, policy, batchSize, candidateProvenance = false, topicArn, region, fetchCertificate, receive, closeReceiveAndWait, sqsConnection, sqsManagedConnection, mediator, onFailure, idleDelayMs, maxRecoveryPasses, testActiveTimeoutMs, testPollTimeoutMs }) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof verifySns !== 'function' || types.isProxy(verifySns) || typeof onFailure !== 'function' ||
      (fetchCertificate !== undefined && (process.env.NODE_ENV !== 'test' || typeof fetchCertificate !== 'function' || types.isProxy(fetchCertificate))) ||
      (testActiveTimeoutMs !== undefined && (process.env.NODE_ENV !== 'test' || !Number.isSafeInteger(testActiveTimeoutMs) || testActiveTimeoutMs < 1 || testActiveTimeoutMs > 10000)) ||
      (testPollTimeoutMs !== undefined && (process.env.NODE_ENV !== 'test' || !Number.isSafeInteger(testPollTimeoutMs) || testPollTimeoutMs < 1 || testPollTimeoutMs > 20000))) throw new Error('coordinator root unavailable');
  const arbiter = createExperimentalLocalSerialArbiter({ withGlobalLock });
  const localLock = arbiter.run;
  let ownedSqs;
  if (sqsConnection !== undefined || sqsManagedConnection !== undefined) {
    if (sqsConnection !== undefined && sqsManagedConnection !== undefined) throw new Error('coordinator root unavailable');
    if (receive !== undefined || closeReceiveAndWait !== undefined) throw new Error('coordinator root unavailable');
    const managed = sqsManagedConnection !== undefined;
    const input = capturePlainData(managed ? sqsManagedConnection : sqsConnection, managed ? ['anchor', 'timeoutMs', 'credentials', 'testRequestHandler'] : ['client', 'anchor', 'timeoutMs']);
    if ((!managed && Object.keys(input).length !== 3) || !Object.hasOwn(input, 'anchor') || !Object.hasOwn(input, 'timeoutMs')) throw new Error('coordinator root unavailable');
    const anchor = capturePlainData(input.anchor, ['account', 'region', 'name', 'createdTimestamp', 'kmsKeyArn', 'retentionSeconds']);
    const topic = typeof topicArn === 'string' && /^arn:aws:sns:([a-z0-9-]+):([0-9]{12}):[A-Za-z0-9_-]+$/.exec(topicArn);
    if (!topic || anchor.region !== region || topic[1] !== anchor.region || topic[2] !== anchor.account) throw new Error('coordinator root unavailable');
    ownedSqs = managed ? createExperimentalOwnedSqsReceiver({ ...input, anchor: { ...anchor } }) :
      createExperimentalInspectedSqsReceiver({ client: input.client, anchor: { ...anchor }, timeoutMs: input.timeoutMs });
    receive = ownedSqs.receive;
    closeReceiveAndWait = ownedSqs.closeAndWait;
  }
  // The verifier enforces configured topic, certificate identity and signed
  // bytes, conditional on a trustworthy HTTPS transport. Its synthetic test
  // transport can provide self-signed certificates; signing-chain trust and
  // AWS origin are not established here. The supplied extra verifier may add
  // restrictions, and cannot bypass these configured checks.
  const requireExperimentalMode = () => {
    if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME ||
        ((fetchCertificate !== undefined || testActiveTimeoutMs !== undefined || testPollTimeoutMs !== undefined) && process.env.NODE_ENV !== 'test')) throw new Error('coordinator root unavailable');
  };
  const testCertificateTransport = fetchCertificate === undefined ? undefined : async (...args) => {
    requireExperimentalMode();
    const response = await fetchCertificate(...args);
    requireExperimentalMode();
    return response;
  };
  const configuredVerifier = createSnsVerifier({ topicArn, region, ...(testCertificateTransport === undefined ? {} : { fetchCertificate: testCertificateTransport }) });
  const boundVerifySns = async value => {
    requireExperimentalMode();
    await configuredVerifier(value);
    requireExperimentalMode();
    const result = await verifySns(value);
    requireExperimentalMode();
    return result;
  };
  const mediatorMethods = ['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'];
  const guardedMediator = Object.freeze(Object.fromEntries(mediatorMethods.map(name => [name, async (...args) => {
    requireExperimentalMode();
    const result = await mediator[name](...args);
    requireExperimentalMode();
    return result;
  }])));
  const guardedReceive = async (...args) => {
    requireExperimentalMode();
    const result = await receive(...args);
    requireExperimentalMode();
    return result;
  };
  let spool, coordinator, recovery, source, reader, runner, recoveryClose;
  let stopping = false, starting = false, running = false, shutdown, peer, workerPeer, workerPeerGuards, sendFence;
  const ingressPending = new Set();
  // Recovery performs SQLite admission checks before acquiring the global
  // arbiter. Serialize whole recovery and ingress calls at this boundary too.
  // This process-local queue is not a host fence or production admission.
  const waiting = [];
  let active = false, queueClosed = false, queueFailed = false, queueUncertain = false;
  const unavailable = () => new Error('coordinator root unavailable');
  function closeQueue() {
    if (active) queueUncertain = true;
    queueClosed = true;
    for (const entry of waiting.splice(0)) { clearTimeout(entry.timer); entry.reject(unavailable()); }
  }
  function beginRecoveryClose() {
    if (!recovery || recoveryClose) return;
    try { recoveryClose = Promise.resolve(recovery.close()); }
    catch (error) { recoveryClose = Promise.reject(error); }
    void recoveryClose.catch(() => {});
  }
  function failQueue() {
    if (queueFailed || stopping) return;
    queueFailed = true;
    queueUncertain = true;
    closeQueue();
    arbiter.seal();
    beginRecoveryClose();
    try { void Promise.resolve(onFailure()).catch(() => {}); } catch { /* Failure remains closed. */ }
    // Never await shutdown from the entry that shutdown must drain.
    queueMicrotask(() => { void stopRoot(); });
  }
  function pump() {
    if (queueClosed || active || !waiting.length) return;
    const entry = waiting.shift();
    clearTimeout(entry.timer);
    active = true;
    // A watchdog is only an observation: it never cancels work or releases
    // the owned resources while an uncooperative operation is still running.
    const watchdog = setTimeout(failQueue, testActiveTimeoutMs ?? 10000);
    Promise.resolve().then(async () => {
      if (queueClosed || stopping) throw unavailable();
      requireExperimentalMode();
      if (entry.preflight) {
        try { await entry.preflight(); }
        catch (error) { entry.preflightFailed = true; throw error; }
        if (queueClosed || stopping) throw unavailable();
        requireExperimentalMode();
      }
      return entry.run();
    }).then(value => {
      if (queueClosed || stopping) { queueUncertain = true; entry.reject(unavailable()); }
      else entry.resolve(value);
    }, error => {
      if (!stopping && !entry.preflightFailed && !coordinator.consumeConfirmedTokenMiss(error, entry.peerTokenMiss)) failQueue();
      entry.reject(error);
    })
      .finally(() => { clearTimeout(watchdog); active = false; pump(); });
  }
  function enqueue(run, preflight, peerTokenMiss = false) {
    if (queueClosed || stopping || waiting.length >= 32) { failQueue(); return Promise.reject(unavailable()); }
    const operation = new Promise((resolve, reject) => {
      const entry = { run, preflight, peerTokenMiss, preflightFailed: false, resolve, reject, timer: null };
      entry.timer = setTimeout(failQueue, 10000);
      waiting.push(entry);
      pump();
    });
    ingressPending.add(operation);
    operation.then(() => ingressPending.delete(operation), () => ingressPending.delete(operation));
    return operation;
  }
  const queuedCoordinator = Object.freeze({
    submitUnsubscribe(value) {
      if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 1024) return Promise.reject(unavailable());
      return enqueue(() => coordinator.submitUnsubscribe(value));
    },
    submitSns(value) {
      const copy = notificationEvidence(value).copy;
      return enqueue(() => coordinator.submitSns(copy), () => boundVerifySns(copy));
    },
  });
  const queuedRecovery = Object.freeze({ drain: () => enqueue(() => recovery.drain()) });
  const ownedCoordinator = Object.freeze({ async close() {
    stopping = true; running = false;
    closeQueue();
    arbiter.seal();
    beginRecoveryClose();
    if (workerPeer) await workerPeer.close();
    if (peer) await peer.close();
    while (ingressPending.size) await Promise.allSettled([...ingressPending]);
    const arbitration = await arbiter.closeAndWait();
    if (recoveryClose) await recoveryClose;
    await coordinator.close();
    if (arbitration.uncertain || queueUncertain) throw new Error('coordinator root shutdown requires reconciliation');
  } });
  try {
    spool = createPrivateOrderedAsyncSpool(spoolOptions);
    coordinator = createAsyncIntakeCoordinator({ spool, withGlobalLock: localLock, resolveToken, verifySns: boundVerifySns });
    recovery = createBoundPrivateAsyncRecovery({ spool, mainDb, getMainRunner, policy, verifySns: boundVerifySns, batchSize, candidateProvenance });
    const ingress = createExperimentalSnsDlqIngress({ topicArn, region, coordinator: queuedCoordinator, ...(testCertificateTransport === undefined ? {} : { fetchCertificate: testCertificateTransport }) });
    source = createExperimentalSqsDlqPoller({ receive: guardedReceive, ingress, closeReceiveAndWait });
    if (!mediator || mediatorMethods.some(name => typeof mediator[name] !== 'function') || typeof receive !== 'function') throw new Error('coordinator root unavailable');
    reader = createExperimentalMediatedDlqPoller({ mediator: guardedMediator, poller: source, recovery: queuedRecovery });
    runner = createExperimentalRecoveredIntakeRunner({ reader, coordinator: ownedCoordinator, onFailure: failQueue, idleDelayMs, maxRecoveryPasses, testPollTimeoutMs });
  } catch (error) {
    arbiter.seal();
    if (reader) await reader.closeAndWait(); else if (source) await source.closeAndWait();
    else if (ownedSqs) await ownedSqs.closeAndWait();
    if (recovery) await recovery.close();
    if (coordinator) await coordinator.close(); else if (spool) await spool.close();
    await arbiter.closeAndWait();
    throw error;
  }
  function requireRunning() {
    if (!running || stopping || queueClosed || runner.status().state !== 'running') throw new Error('coordinator root unavailable');
    requireExperimentalMode();
  }
  function submit(method, value) {
    requireRunning();
    return queuedCoordinator[method](value);
  }
  function stopRoot() {
    if (!shutdown) {
      stopping = true;
      running = false;
      closeQueue();
      arbiter.seal();
      beginRecoveryClose();
      if (workerPeer) void workerPeer.close();
      if (peer) void peer.close();
      shutdown = runner.stop();
    }
    return shutdown;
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
      }, waitReady, (action, op, data) => enqueue(action, op === 'sns' ? () => boundVerifySns(notificationEvidence(data).copy) : undefined, op === 'unsubscribe'));
      try {
        const { installationId, tenantId, storeId, generationId, epochId, policyVersion } = spoolOptions;
        sendFence = bindPrivateIntakeSendFence(spool, { installationId, tenantId, storeId, generationId, epochId, policyVersion }, localLock, candidate, mainDb);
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
      workerPeerGuards = bindExperimentalWorkerPeerGuards(workerPeer);
      return workerPeer;
    },
    assertPeerFresh(now, maxAgeMs) {
      requireRunning();
      if (!sendFence || !workerPeerGuards) throw new Error('coordinator root unavailable');
      sendFence.assertFresh(now, maxAgeMs);
      workerPeerGuards.assertFresh(now, maxAgeMs);
    },
    stop: stopRoot,
    status() { const status = runner.status(); return Object.freeze({ ...status, failed: status.failed || queueFailed, uncertain: status.uncertain || queueUncertain, clean: false, admission: false, ack: false }); },
  });
}
