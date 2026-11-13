// Candidate composition: a bounded, mediated replay must finish before the
// polling loop starts. This does not establish a host fence or completeness
// against concurrent external writers; production remains unavailable.
import { createExperimentalMediatedIntakeRunner } from './mediated-intake-runner.mjs';

export function createExperimentalRecoveredIntakeRunner({ reader, coordinator, onFailure, idleDelayMs, maxRecoveryPasses }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof reader?.start !== 'function' || typeof reader?.drain !== 'function' || typeof reader?.pollOnce !== 'function' || typeof reader?.closeAndWait !== 'function' || !Number.isSafeInteger(maxRecoveryPasses) || maxRecoveryPasses < 1 || maxRecoveryPasses > 1000) throw new Error('recovered intake unavailable');
  let stopping = false;
  const guardedReader = Object.freeze({
    async start() {
      const started = await reader.start();
      if (stopping || started?.started !== true || started.clean !== false || started.deletePermitted !== false) throw new Error('recovery unavailable');
      for (let pass = 0; pass < maxRecoveryPasses; pass++) {
        if (stopping) throw new Error('recovery unavailable');
        const result = await reader.drain();
        if (stopping || !result || !Number.isSafeInteger(result.examined) || result.examined < 0 || result.applied !== result.examined || result.quarantined !== 0 || Object.hasOwn(result, 'deferred') || result.clean !== false || result.httpAcknowledgementPermitted !== false) throw new Error('recovery unavailable');
        if (result.examined === 0) return started;
      }
      throw new Error('recovery pass limit reached');
    },
    pollOnce: () => reader.pollOnce(),
    closeAndWait() { stopping = true; return reader.closeAndWait(); },
  });
  return createExperimentalMediatedIntakeRunner({ reader: guardedReader, coordinator, onFailure, idleDelayMs });
}
