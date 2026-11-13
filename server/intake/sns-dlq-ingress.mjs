// Experimental bridge only: it never receives or deletes from SQS and does
// not establish a durable receipt, cross-process fence or production authority.
import { createSnsVerifier } from '../ses-events.mjs';
import { parseStrictJson } from './strict-json.mjs';
import { notificationEvidence } from './coordinator-core.mjs';
import { SNS_SQS_ENVELOPE_BYTES } from './sns-size-limits.mjs';

const MAX_BODY_BYTES = SNS_SQS_ENVELOPE_BYTES;

export function createExperimentalSnsDlqIngress({ topicArn, region, coordinator, fetchCertificate }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof coordinator?.submitSns !== 'function') throw new Error('DLQ ingress unavailable');
  const verify = createSnsVerifier({ topicArn, region, ...(fetchCertificate === undefined ? {} : { fetchCertificate }) });
  let busy = false;
  return Object.freeze({
    async submitBody(body) {
      if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || busy || !(body instanceof Uint8Array) || body.byteLength < 1 || body.byteLength > MAX_BODY_BYTES) throw new Error('DLQ ingress unavailable');
      busy = true;
      try {
        // Copy before any await. Strict parser rejects duplicate keys and bad
        // UTF-8. Preserve signed values exactly, discarding unsigned extras.
        const parsed = parseStrictJson(Buffer.from(body), { maxBytes: MAX_BODY_BYTES });
        const { copy } = notificationEvidence(parsed);
        if (await verify(copy) !== undefined) throw new Error('DLQ verification unavailable');
        if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('DLQ ingress unavailable');
        const result = await coordinator.submitSns(copy);
        if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || !result || !['persisted', 'duplicate'].includes(result.status) || result.clean !== false || result.httpAcknowledgementPermitted !== false) throw new Error('DLQ ingress unavailable');
        return Object.freeze({ status: result.status, clean: false, httpAcknowledgementPermitted: false, deletePermitted: false });
      } catch {
        // An invalid signature, unavailable certificate, and ambiguous commit
        // all retain the source message; this is not a discard decision.
        throw new Error('DLQ ingress requires reconciliation');
      } finally { busy = false; }
    },
  });
}
