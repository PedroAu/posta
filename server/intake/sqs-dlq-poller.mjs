// Experimental pull boundary. The supplied receive function must be privately
// bound to an inspected test queue; this module cannot attest queue identity,
// IAM, retention, or fencing. It intentionally has no DeleteMessage API.
import { SNS_SQS_ENVELOPE_BYTES } from './sns-size-limits.mjs';
const MAX_BODY_BYTES = SNS_SQS_ENVELOPE_BYTES;
const RECEIVE_OPTIONS = Object.freeze({ maxNumberOfMessages: 1, waitTimeSeconds: 0, visibilityTimeout: 30 });

export function createExperimentalSqsDlqPoller({ receive, ingress, closeReceiveAndWait }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof receive !== 'function' || typeof ingress?.submitBody !== 'function' || (closeReceiveAndWait !== undefined && typeof closeReceiveAndWait !== 'function')) throw new Error('DLQ polling unavailable');
  let closed = false;
  let busy = false;
  let uncertain = false;
  let active = null;
  return Object.freeze({
    async pollOnce() {
      if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || closed || busy || uncertain) throw new Error('DLQ polling unavailable');
      busy = true;
      let finish;
      active = new Promise(resolve => { finish = resolve; });
      try {
        // Receiving affects visibility; an error or an early close never
        // implies absence, processing, or permission to remove a message.
        const response = await receive(RECEIVE_OPTIONS);
        if (closed || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || !response || typeof response !== 'object' || Array.isArray(response)) throw new Error('DLQ polling unavailable');
        const messages = Object.hasOwn(response, 'Messages') ? response.Messages : [];
        if (!Array.isArray(messages) || messages.length > 1) throw new Error('DLQ polling unavailable');
        if (messages.length === 0) return Object.freeze({ status: 'empty', deletePermitted: false, clean: false });
        const message = messages[0];
        if (!message || typeof message.Body !== 'string' || Buffer.byteLength(message.Body) < 1 || Buffer.byteLength(message.Body) > MAX_BODY_BYTES) throw new Error('DLQ polling unavailable');
        const result = await ingress.submitBody(Buffer.from(message.Body, 'utf8'));
        if (closed || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || !result || !['persisted', 'duplicate'].includes(result.status) || result.clean !== false || result.httpAcknowledgementPermitted !== false || result.deletePermitted !== false) throw new Error('DLQ polling unavailable');
        return Object.freeze({ status: result.status, deletePermitted: false, clean: false });
      } catch {
        // A receive can have changed visibility and ingress can have committed
        // before its response was lost. Do not poll again on this instance.
        // Reconstructing a poller is not itself reconciliation or fencing.
        uncertain = true;
        throw new Error('DLQ polling requires reconciliation');
      } finally { busy = false; active = null; finish(); }
    },
    close() { closed = true; },
    async closeAndWait() {
      // Do not close a shared spool while an admitted ingress may still
      // commit. Waiting is not reconciliation or permission to delete.
      closed = true;
      const transport = closeReceiveAndWait ? Promise.resolve().then(() => closeReceiveAndWait()).then(value => ({ value }), () => ({ failed: true })) : null;
      if (active) await active;
      if (!transport) uncertain = true;
      else {
        try {
          const { value: result, failed } = await transport;
          if (failed) throw new Error('transport shutdown unavailable');
          if (result?.closed !== true || result.uncertain !== false || result.clean !== false || result.deletePermitted !== false) uncertain = true;
        } catch { uncertain = true; }
      }
      return Object.freeze({ closed: true, uncertain, clean: false, deletePermitted: false });
    },
  });
}
