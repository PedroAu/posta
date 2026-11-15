// Laboratory composition; independent pin freshness and physical fencing are
// external requirements. No caller-provided endpoint is accepted unsigned.
import { createHash, verify, X509Certificate } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';
import { loadMediatorBinding } from './mediator-binding-loader.mjs';
import { createMediatorClient } from './mediator-client.mjs';
import { validateDlqServerCaPem } from './bound-dlq-mediator-client.mjs';

export function mainMediatorEndpointSigningBytes({ bindingDigest, origin, serverCaSha256 }) {
  if (typeof bindingDigest !== 'string' || !/^[a-f0-9]{64}$/.test(bindingDigest) || typeof serverCaSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(serverCaSha256) || typeof origin !== 'string' || Buffer.byteLength(origin) > 2048) throw new Error('bound main mediator unavailable');
  let url;
  try { url = new URL(origin); } catch { throw new Error('bound main mediator unavailable'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.origin !== origin) throw new Error('bound main mediator unavailable');
  return Buffer.from(JSON.stringify(['posta/main-mediator-endpoint/v1', bindingDigest, origin, serverCaSha256]));
}

export function createBoundMainMediatorClient(input) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('bound main mediator unavailable');
  const c = capturePlainData(input, ['bundleBytes', 'trustedPins', 'origin', 'expectedOrigin', 'privateKey', 'certificatePem', 'serverCaPem', 'expectedServerCaSha256', 'endpointSignature', 'timeoutMs']);
  if (Object.keys(c).length !== 10 || !Buffer.isBuffer(c.bundleBytes) || typeof c.origin !== 'string' || c.origin !== c.expectedOrigin || typeof c.serverCaPem !== 'string' || typeof c.expectedServerCaSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(c.expectedServerCaSha256) || createHash('sha256').update(c.serverCaPem).digest('hex') !== c.expectedServerCaSha256 || typeof c.certificatePem !== 'string') throw new Error('bound main mediator unavailable');
  const loaded = loadMediatorBinding(Buffer.from(c.bundleBytes), c.trustedPins);
  validateDlqServerCaPem(c.serverCaPem);
  const bytes = mainMediatorEndpointSigningBytes({ bindingDigest: loaded.expectedBindingDigest, origin: c.origin, serverCaSha256: c.expectedServerCaSha256 });
  if (typeof c.endpointSignature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(c.endpointSignature)) throw new Error('bound main mediator unavailable');
  const signature = Buffer.from(c.endpointSignature, 'base64url');
  if (signature.length !== 64 || signature.toString('base64url') !== c.endpointSignature || !verify(null, bytes, loaded.publicKey, signature)) throw new Error('bound main mediator unavailable');
  let certificate;
  try { certificate = new X509Certificate(c.certificatePem); } catch { throw new Error('bound main mediator unavailable'); }
  if (certificate.fingerprint256.replaceAll(':', '').toLowerCase() !== loaded.binding.certificateSha256) throw new Error('bound main mediator unavailable');
  const client = createMediatorClient({ origin: c.origin, apiId: loaded.binding.apiId, privateKey: c.privateKey, certificatePem: c.certificatePem, serverCaPem: c.serverCaPem, timeoutMs: c.timeoutMs });
  const allowed = () => process.env.NODE_ENV === 'test' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
  const methods = ['reserve', 'confirm', 'observe', 'observeHead', 'discoverPrepared', 'claimCancellation', 'finalizeCancellation', 'installRecoveryBarrier'];
  const readOnly = new Set(['observe', 'observeHead', 'discoverPrepared']);
  let uncertain = false;
  const pending = new Set();
  function invoke(name, value) {
    const operation = (async () => {
      if (!allowed()) { client.close(); throw new Error('bound main mediator unavailable'); }
      const result = await client[name](value);
      if (!allowed()) {
        if (!readOnly.has(name)) uncertain = true;
        client.close();
        return Object.freeze({ transport: 'UNKNOWN', remoteState: 'UNCERTAIN', clean: false, admission: false, ack: false });
      }
      return result;
    })();
    pending.add(operation);
    operation.then(() => pending.delete(operation), () => pending.delete(operation));
    return operation;
  }
  return Object.freeze({ ...Object.fromEntries(methods.map(name => [name, value => invoke(name, value)])),
    async closeAndWait() {
      const result = await client.closeAndWait();
      while (pending.size) await Promise.allSettled([...pending]);
      return Object.freeze({ ...result, uncertain: result.uncertain || uncertain });
    },
    status() { const state = client.status(); return Object.freeze({ ...state, uncertain: state.uncertain || uncertain }); },
  });
}
