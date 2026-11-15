// Laboratory ordering only. Supplied transport, guard and anchors are not
// attested. This does not switch databases, establish fencing or grant ACK.
import { capturePlainData } from '../plain-data.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';
import { inspectExperimentalRecoveredGenerationCopy } from './generation-copy-candidate.mjs';
import { buildGenerationHandoverTransaction, buildGenerationHandoverObservation, buildExperimentalGenerationHandoverFinalization, inspectGenerationHandoverObservation, inspectExperimentalGenerationFinalizationObservation } from './generation-handover.mjs';

export function createExperimentalGenerationHandoverRunner({ verified, recovery, write, observe, assertFence }) {
  const unavailable = () => new Error('generation handover runner unavailable');
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof write !== 'function' || typeof observe !== 'function' || typeof assertFence !== 'function') throw unavailable();
  const options = capturePlainData(recovery, ['parentDirectory', 'directory', 'expectedArchiveSha256', 'oldOptions', 'newIntegrityKey', 'newPolicyVersion']);
  if (Object.keys(options).length !== 6) throw unavailable();
  // Builders reject an unverified or copied statement before any IO.
  const begin = buildGenerationHandoverTransaction(verified);
  const observation = buildGenerationHandoverObservation(verified);
  const finish = buildExperimentalGenerationHandoverFinalization(verified);
  let state = 'new';
  const guard = () => {
    if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw unavailable();
    requireSynchronousGuard(assertFence(), 'generation handover runner unavailable');
    if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw unavailable();
  };
  const inspectCopies = async () => {
    guard();
    const result = await inspectExperimentalRecoveredGenerationCopy({ ...options, verified, assertFence });
    if (result?.archiveAndStagedMatch !== true || result.clean !== false || result.admission !== false || result.ack !== false) throw unavailable();
    guard();
  };
  const writeOnce = async request => {
    guard();
    const result = await write(request);
    guard();
    if (result?.$metadata?.httpStatusCode !== 200) throw unavailable();
  };
  const observeOnce = async (interpret, expected) => {
    guard();
    const response = await observe(observation);
    guard();
    if (interpret(verified, response).remoteState !== expected) throw unavailable();
  };
  return Object.freeze({
    async run() {
      if (state !== 'new') throw unavailable();
      state = 'running';
      try {
        await inspectCopies();
        await writeOnce(begin);
        await observeOnce(inspectGenerationHandoverObservation, 'HANDOVER_RECORDED');
        await inspectCopies();
        await writeOnce(finish);
        await observeOnce(inspectExperimentalGenerationFinalizationObservation, 'FINALIZATION_RECORDED');
        state = 'finished';
        return Object.freeze({ observed: 'FINALIZATION_RECORDED', clean: false, admission: false, ack: false });
      } catch {
        state = 'uncertain';
        throw unavailable();
      }
    },
    status() { return Object.freeze({ state, clean: false, admission: false, ack: false }); },
  });
}
