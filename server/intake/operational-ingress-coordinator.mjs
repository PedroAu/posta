// Fixed closed ingress composition. Complete transport bytes are revalidated by
// the coordinator; they are never treated as permission to persist or ACK.
import { randomUUID } from 'node:crypto';
import { InvalidSnsMessageError } from '../sns-verifier-core.mjs';
import { executeOperationalPublicTokenLookup } from './operational-main-coordinator-context.mjs';
import { executeOperationalSnsVerification } from './operational-main-coordinator-context-engine.mjs';
import { readOperationalIngressStaging, takeOperationalIngressStagedBody, finishOperationalIngressStagingClosed } from './operational-ingress-staging-channel.mjs';

export async function processOperationalIngressStagingClosed(channel, context, session, snsVerifier) {
  const stage=await readOperationalIngressStaging(channel);
  const {kind,body}=takeOperationalIngressStagedBody(channel,stage);
  let verification='unavailable';
  let evidence;
  try {
    if(kind==='unsubscribe') {
      const token=new TextDecoder('utf-8',{fatal:true}).decode(body);
      const result=await executeOperationalPublicTokenLookup(context,session,{
        operation:'intake.unsubscribe.inspect',operationId:randomUUID(),session:'',payload:{token},
      });
        verification=result.found?'valid':'invalid';
    } else {
      evidence=await executeOperationalSnsVerification(context,session,snsVerifier,body);
        verification='valid';
    }
  } catch(error) {
    verification=error instanceof InvalidSnsMessageError?'invalid':'unavailable';
  } finally {
    evidence?.evidence.fill(0);
    await finishOperationalIngressStagingClosed(channel,stage);
  }
  // No token, signed fields, certificate or delivery identity crosses back to
  // the receiver. This local diagnostic is not a verified persistence receipt.
  return Object.freeze({verification,httpStatus:503,persistenceConfirmed:false,ack:false,deletePermitted:false,send:false});
}
