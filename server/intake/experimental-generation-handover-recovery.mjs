// Read-only laboratory recovery. The observed state is not a fence, proof of
// freshness, permission to finish a handover, or authorization to admit work.
import { capturePlainData } from '../plain-data.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';
import { inspectExperimentalRecoveredGenerationCopy } from './generation-copy-candidate.mjs';
import { buildGenerationHandoverObservation, inspectGenerationHandoverObservation, inspectExperimentalGenerationFinalizationObservation } from './generation-handover.mjs';

export async function inspectExperimentalGenerationHandoverRecovery({ verified, recovery, observe, assertFence }) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof observe !== 'function' || typeof assertFence !== 'function') throw new Error('generation recovery unavailable');
  const options = capturePlainData(recovery, ['parentDirectory', 'directory', 'expectedArchiveSha256', 'oldOptions', 'newIntegrityKey', 'newPolicyVersion']);
  if (Object.keys(options).length !== 6) throw new Error('generation recovery unavailable');
  // Reject an unverified or copied statement before any read.
  const request = buildGenerationHandoverObservation(verified);
  const uncertain = () => Object.freeze({ remoteState: 'UNCERTAIN', clean: false, admission: false, ack: false });
  const guard = () => {
    if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('generation recovery unavailable');
    requireSynchronousGuard(assertFence(), 'generation recovery unavailable');
  };
  const copies = async () => {
    guard();
    const result = await inspectExperimentalRecoveredGenerationCopy({ ...options, verified, assertFence });
    if (result?.archiveAndStagedMatch !== true || result.clean !== false || result.admission !== false || result.ack !== false) throw new Error('generation recovery unavailable');
    guard();
  };
  try {
    await copies();
    const response = await observe(request);
    guard();
    const handover = inspectGenerationHandoverObservation(verified, response).remoteState;
    const final = inspectExperimentalGenerationFinalizationObservation(verified, response).remoteState;
    if ((handover === 'HANDOVER_RECORDED') === (final === 'FINALIZATION_RECORDED')) return uncertain();
    await copies();
    return Object.freeze({ remoteState: handover === 'HANDOVER_RECORDED' ? handover : final, clean: false, admission: false, ack: false });
  } catch { return uncertain(); }
}
