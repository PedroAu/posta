// Closed Linux preflight. It verifies only public package bytes against trust
// supplied by an independent administrative source. It never grants admission
// and deliberately has no private-key, database, AWS, queue or network input.
import { capturePlainData } from '../plain-data.mjs';
import { verifyBoundDlqPublicBinding } from './bound-dlq-public-binding.mjs';
import { loadProtectedDlqPublicFiles } from './protected-dlq-source.mjs';

const trustFields = ['trustedPins', 'expectedOrigin', 'expectedServerCaSha256'];

export function inspectProtectedDlqPublicBinding(publicFiles, trust) {
  let independent, loaded;
  try {
    independent = capturePlainData(trust, trustFields);
    if (Object.keys(independent).length !== trustFields.length) throw new Error('invalid trust');
    loaded = verifyBoundDlqPublicBinding(publicFiles, independent);
  }
  catch { throw new Error('protected mediator preflight unavailable'); }
  return Object.freeze({
    installationId: loaded.binding.installationId,
    generationId: loaded.binding.generationId,
    epochId: loaded.binding.epochId,
    sessionId: loaded.binding.sessionId,
    bindingDigest: loaded.expectedBindingDigest,
    admission: false,
    ack: false,
    deletePermitted: false,
    send: false,
  });
}

export function runProtectedDlqPreflight(trust) {
  if (process.platform !== 'linux') throw new Error('protected mediator preflight unavailable');
  try { return inspectProtectedDlqPublicBinding(loadProtectedDlqPublicFiles(), trust); }
  catch { throw new Error('protected mediator preflight unavailable'); }
}
