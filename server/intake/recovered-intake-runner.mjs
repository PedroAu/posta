// Candidate composition: a bounded, mediated replay must finish before the
// polling loop starts. This does not establish a host fence or completeness
// against concurrent external writers; production remains unavailable.
import { createExperimentalMediatedIntakeRunner } from './mediated-intake-runner.mjs';

export function createExperimentalRecoveredIntakeRunner({ reader, coordinator, onFailure, idleDelayMs, maxRecoveryPasses, testPollTimeoutMs }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof reader?.start !== 'function' || typeof reader?.drain !== 'function' || typeof reader?.pollOnce !== 'function' || typeof reader?.closeAndWait !== 'function' || !Number.isSafeInteger(maxRecoveryPasses) || maxRecoveryPasses < 1 || maxRecoveryPasses > 1000) throw new Error('recovered intake unavailable');
  let stopping = false;
  async function drainBounded() {
    for (let pass = 0; pass < maxRecoveryPasses; pass++) {
      if (stopping) throw new Error('recovery unavailable');
      const result = await reader.drain();
      if (stopping || !result || !Number.isSafeInteger(result.examined) || result.examined < 0 || result.applied !== result.examined || result.quarantined !== 0 || Object.hasOwn(result, 'deferred') || (Object.hasOwn(result, 'remaining') && (typeof result.remaining !== 'boolean' || (result.examined === 0 && result.remaining))) || result.clean !== false || result.httpAcknowledgementPermitted !== false) throw new Error('recovery unavailable');
      // An empty batch is only a local observation; it is not a global fence.
      if (result.remaining === false || (!Object.hasOwn(result, 'remaining') && result.examined === 0)) return;
    }
    throw new Error('recovery pass limit reached');
  }
  const guardedReader = Object.freeze({
    async start() {
      const started = await reader.start();
      if (stopping || started?.started !== true || started.clean !== false || started.deletePermitted !== false) throw new Error('recovery unavailable');
      await drainBounded();
      return started;
    },
    async pollOnce() {
      const result = await reader.pollOnce();
      if (stopping || !result || !['empty', 'persisted', 'duplicate'].includes(result.status) || result.clean !== false || result.deletePermitted !== false) throw new Error('recovery unavailable');
      // Replay after each bounded receive, including an empty receive, so a
      // direct unsubscribe accepted between polls is not stranded indefinitely.
      // This creates journal/authority work even for idle queues and is not a
      // production polling policy or proof of exclusion from other writers.
      await drainBounded();
      return result;
    },
    closeAndWait() { stopping = true; return reader.closeAndWait(); },
  });
  return createExperimentalMediatedIntakeRunner({ reader: guardedReader, coordinator, onFailure, idleDelayMs, testPollTimeoutMs });
}
