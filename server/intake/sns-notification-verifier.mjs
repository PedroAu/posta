// Internal verification primitive, not a receipt or a persistence capability.
// The production composition must provide a pinned certificate transport; the
// HTTP receiver cannot supply the verifier, configuration, or certificate.
import { createSnsVerifierWithTransport, InvalidSnsMessageError } from '../sns-verifier-core.mjs';
import { notificationEvidence } from './sns-notification-evidence.mjs';
import { SNS_HTTP_ENVELOPE_BYTES } from './sns-size-limits.mjs';
import { parseStrictJson } from './strict-json.mjs';

import {assertOperationalSnsCertificateChannel,fetchOperationalSnsCertificate} from './operational-sns-certificate-channel.mjs';
const verifiers = new WeakMap();
export function createSnsNotificationVerifier(config) { return install(config); }
export function createOperationalSnsNotificationVerifier(channel) {
 const config=assertOperationalSnsCertificateChannel(channel);
 return install({...config,fetchCertificate:(url,options)=>fetchOperationalSnsCertificate(channel,url,options)},()=>assertOperationalSnsCertificateChannel(channel));
}
function install({topicArn,region,fetchCertificate},assertOrigin) {
  const verify = createSnsVerifierWithTransport({topicArn,region,fetchCertificate});
  let closed = false;
  const capability = Object.freeze(Object.create(null));
  verifiers.set(capability, {
    async verifyBody(body) {
      if(closed)throw new Error('SNS verification unavailable');
      assertOrigin?.();
      let input;
      try {
        if(!(body instanceof Uint8Array)||body.byteLength<1||body.byteLength>SNS_HTTP_ENVELOPE_BYTES)throw new Error('body unavailable');
        // Own the bytes and all signed string values before certificate I/O.
        input=parseStrictJson(Buffer.from(body),{maxBytes:SNS_HTTP_ENVELOPE_BYTES});
      } catch { throw new InvalidSnsMessageError('Invalid SNS envelope'); }
      const evidence=notificationEvidence(input);
      await verify(evidence.copy);
      if(closed)throw new Error('SNS verification unavailable');
      assertOrigin?.();
      return Object.freeze({envelope:evidence.copy,evidence:Buffer.from(evidence.bytes)});
    },
    close(){closed=true;},
  });
  return capability;
}
export async function verifySnsNotificationBody(capability,body) {
  const verifier=verifiers.get(capability);
  if(!verifier)throw new Error('SNS verification unavailable');
  return verifier.verifyBody(body);
}
export function closeSnsNotificationVerifier(capability) {
  const verifier=verifiers.get(capability);
  if(!verifier)throw new Error('SNS verification unavailable');
  verifier.close();
  verifiers.delete(capability);
}
