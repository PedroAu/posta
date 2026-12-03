// Signed transitions and independently signed audit evidence for the spool
// witness. Neither signatures nor the JSON document assert AWS calls happened.
import { createHash, verify } from 'node:crypto';
import { types } from 'node:util';
import { capturePlainData } from '../plain-data.mjs';
import { captureFreshnessTableAnchor } from './freshness-table-anchor.mjs';

const fail=()=>{throw Error('spool witness administrative command unavailable');};
const hash=/^[a-f0-9]{64}$/;
const id=/^[A-Za-z0-9._-]{1,128}$/;
const fields=['protocol','action','operationId','nonce','configurationSha256','expectedHead','snapshotSha256','evidenceSha256','issuedAt','expiresAt'];
const evidenceFields=['protocol','authorityDomainId','objectId','witnessId','observerKeyId','table','head','snapshotSha256','principalArn','observedAt'];
export const SPOOL_WITNESS_COMMAND_MAX_BYTES=8*1024*1024;
export const spoolWitnessSha=raw=>createHash('sha256').update(raw).digest('hex');
function exact(value,names){const result=capturePlainData(value,names);if(Object.keys(result).length!==names.length||names.some(name=>!Object.hasOwn(result,name)))fail();return result;}
function canonical(value,depth=0){
  if(depth>16)fail();
  if(value===null||typeof value==='string'||typeof value==='boolean')return value;
  if(typeof value==='number'){if(!Number.isSafeInteger(value))fail();return value;}
  if(Array.isArray(value)){
    if(types.isProxy(value))fail();
    const d=Object.getOwnPropertyDescriptors(value),n=d.length?.value;
    if(!Number.isSafeInteger(n)||n>32768||Reflect.ownKeys(d).length!==n+1)fail();
    return Array.from({length:n},(_,i)=>{const field=d[String(i)];if(!field||!Object.hasOwn(field,'value'))fail();return canonical(field.value,depth+1);});
  }
  const object=capturePlainData(value);
  return Object.fromEntries(Object.keys(object).sort().map(key=>[key,canonical(object[key],depth+1)]));
}
export function canonicalSpoolWitnessDocumentBytes(value){
  const bytes=Buffer.from(JSON.stringify(canonical(value))+'\n');if(bytes.length>SPOOL_WITNESS_COMMAND_MAX_BYTES)fail();return bytes;
}
function time(value){if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)||!Number.isFinite(Date.parse(value))||new Date(value).toISOString()!==value)fail();return value;}
function head(value){
  const v=exact(value,['version','digest']);
  if(typeof v.version!=='string'||!/^(0|[1-9][0-9]{0,19})$/.test(v.version)||BigInt(v.version)>(1n<<64n)-1n||typeof v.digest!=='string'||!hash.test(v.digest))fail();
  return v;
}
function command(value){
  const v=exact(value,fields);
  if(v.protocol!=='POSTA_SPOOL_KEY_WITNESS_ADMIN_V1'||!['provision','advance'].includes(v.action)||
    typeof v.operationId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v.operationId))fail();
  for(const field of ['nonce','configurationSha256','snapshotSha256','evidenceSha256'])if(typeof v[field]!=='string'||!hash.test(v[field]))fail();
  if(v.action==='provision'){if(v.expectedHead!==null)fail();}else head(v.expectedHead);
  time(v.issuedAt);time(v.expiresAt);
  const validity=Date.parse(v.expiresAt)-Date.parse(v.issuedAt);if(validity<=0||validity>300000)fail();
  return Object.freeze(v);
}
function evidence(value){
  const v=exact(value,evidenceFields);
  if(v.protocol!=='POSTA_SPOOL_KEY_AUDIT_EVIDENCE_V1')fail();
  for(const field of ['authorityDomainId','objectId','witnessId','observerKeyId'])if(typeof v[field]!=='string'||!id.test(v[field]))fail();
  captureFreshnessTableAnchor(v.table);head(v.head);time(v.observedAt);
  if(typeof v.snapshotSha256!=='string'||!hash.test(v.snapshotSha256)||typeof v.principalArn!=='string'||!/^arn:aws:sts::\d{12}:assumed-role\/[A-Za-z0-9+=,.@_-]{1,64}\/[A-Za-z0-9+=,.@_-]{2,64}$/.test(v.principalArn))fail();
  return Object.freeze(v);
}
export function spoolKeyWitnessAdminSigningBytes(value){return Buffer.concat([Buffer.from('posta/spool-key-witness/admin/v1\n'),canonicalSpoolWitnessDocumentBytes(command(value))]);}
export function spoolKeyWitnessAuditSigningBytes(value){return Buffer.concat([Buffer.from('posta/spool-key-witness/audit/v1\n'),canonicalSpoolWitnessDocumentBytes(evidence(value))]);}
export function spoolKeyWitnessBootstrapSigningBytes(value){return Buffer.concat([Buffer.from('posta/spool-key-witness/bootstrap/v1\n'),canonicalSpoolWitnessDocumentBytes(value)]);}
export function spoolKeyWitnessReceiptSigningBytes(value){return Buffer.concat([Buffer.from('posta/spool-key-witness/receipt/v1\n'),canonicalSpoolWitnessDocumentBytes(value)]);}
export function verifySpoolWitnessSignature(bytes,signature,key){
  if(typeof signature!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(signature))fail();
  const raw=Buffer.from(signature,'base64url');if(raw.length!==64||raw.toString('base64url')!==signature||!verify(null,bytes,key,raw))fail();return true;
}
export function verifySpoolKeyWitnessAdminEnvelope(raw,config,configurationSha256,adminKey,observerKey,now){
  const envelope=exact(raw,['command','signature','snapshot','evidence']);
  const cmd=command(envelope.command),proofEnvelope=exact(envelope.evidence,['payload','signature']),proof=evidence(proofEnvelope.payload);
  const snapshot=exact(envelope.snapshot,['currentGlobalHead','items']);head(snapshot.currentGlobalHead);
  verifySpoolWitnessSignature(spoolKeyWitnessAdminSigningBytes(cmd),envelope.signature,adminKey);
  verifySpoolWitnessSignature(spoolKeyWitnessAuditSigningBytes(proof),proofEnvelope.signature,observerKey);
  const snapshotSha=spoolWitnessSha(canonicalSpoolWitnessDocumentBytes(snapshot));
  if(!Number.isSafeInteger(now)||Date.parse(cmd.issuedAt)>now||now>=Date.parse(cmd.expiresAt)||Date.parse(proof.observedAt)>now||Date.parse(proof.observedAt)<Date.parse(cmd.issuedAt)||
    cmd.configurationSha256!==configurationSha256||cmd.snapshotSha256!==snapshotSha||proof.snapshotSha256!==snapshotSha||cmd.evidenceSha256!==spoolWitnessSha(canonicalSpoolWitnessDocumentBytes(proofEnvelope))||
    ['authorityDomainId','objectId','witnessId','observerKeyId'].some(field=>proof[field]!==config.state[field])||
    !canonicalSpoolWitnessDocumentBytes(proof.table).equals(canonicalSpoolWitnessDocumentBytes(config.state.table))||
    proof.head.version!==snapshot.currentGlobalHead.version||proof.head.digest!==snapshot.currentGlobalHead.digest||proof.principalArn!==config.auditPrincipalArn)fail();
  if(cmd.action==='provision'&&(snapshot.currentGlobalHead.version!==config.state.initialGlobalHead.version||snapshot.currentGlobalHead.digest!==config.state.initialGlobalHead.digest))fail();
  return Object.freeze({action:cmd.action,snapshot,
    metadata:Object.freeze({operationId:cmd.operationId,nonce:cmd.nonce,commandDigest:spoolWitnessSha(spoolKeyWitnessAdminSigningBytes(cmd)),expectedHead:cmd.expectedHead??config.state.initialGlobalHead})});
}
