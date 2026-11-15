// Candidate connector for the coordinator's owned DLQ client. The caller must
// obtain pins, origin and CA digest from an independent protected source; this
// module does not attest their freshness, host fencing or AWS permissions.
import { capturePlainData } from '../plain-data.mjs';
import { createMediatorClient } from './mediator-client.mjs';
import { dlqMediatorEndpointSigningBytes, validateDlqServerCaPem, verifyBoundDlqPublicBinding } from './bound-dlq-public-binding.mjs';

export { dlqMediatorEndpointSigningBytes, validateDlqServerCaPem } from './bound-dlq-public-binding.mjs';

export function createBoundDlqMediatorClient(input) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('bound mediator unavailable');
  const c = capturePlainData(input, ['bundleBytes', 'trustedPins', 'origin', 'expectedOrigin', 'privateKey', 'certificatePem', 'serverCaPem', 'expectedServerCaSha256', 'endpointSignature', 'timeoutMs']);
  if (Object.keys(c).length !== 10) throw new Error('bound mediator unavailable');
  const publicFiles = { bundleBytes: c.bundleBytes, origin: c.origin, expectedOrigin: c.expectedOrigin, certificatePem: c.certificatePem, serverCaPem: c.serverCaPem, expectedServerCaSha256: c.expectedServerCaSha256, endpointSignature: c.endpointSignature };
  const loaded = verifyBoundDlqPublicBinding(publicFiles, { trustedPins: c.trustedPins, expectedOrigin: c.expectedOrigin, expectedServerCaSha256: c.expectedServerCaSha256 });
  const client = createMediatorClient({ origin: c.origin, apiId: loaded.binding.apiId, privateKey: c.privateKey, certificatePem: c.certificatePem, serverCaPem: c.serverCaPem, timeoutMs: c.timeoutMs });
  const allowed = () => process.env.NODE_ENV === 'test' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
  const methods = ['dlqObserveSession', 'dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'];
  let uncertain = false;
  const pending = new Set();
  function invoke(name, value) {
    const operation = (async () => {
      if (!allowed()) { client.close(); throw new Error('bound mediator unavailable'); }
      const result = await client[name](value);
      if (!allowed()) {
        if (name !== 'dlqObserveSession') uncertain = true;
        client.close();
        return Object.freeze({ transport: 'UNKNOWN', clean: false, admission: false, ack: false });
      }
      return result;
    })();
    pending.add(operation);
    operation.then(() => pending.delete(operation), () => pending.delete(operation));
    return operation;
  }
  return Object.freeze({
    ...Object.fromEntries(methods.map(name => [name, value => invoke(name, value)])),
    close: client.close,
    async closeAndWait() {
      const result = await client.closeAndWait();
      while (pending.size) await Promise.allSettled([...pending]);
      return Object.freeze({ ...result, uncertain: result.uncertain || uncertain });
    },
    status() { const state = client.status(); return Object.freeze({ ...state, uncertain: state.uncertain || uncertain }); },
  });
}
