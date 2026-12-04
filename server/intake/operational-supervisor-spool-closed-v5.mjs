// Strict V5 value parser only. These objects never select a profile, authenticate
// a peer or carry a grant; the selected supervisor session must do those jobs.
import {capturePlainData} from '../plain-data.mjs';
import {parseStrictJson} from './strict-json.mjs';
const protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V5',spool='POSTA_SUPERVISOR_SPOOL_SCOPE_V1',profile='main+spool-closed-v1';
const common=['localGeneration','bootId','supervisorInvocationId','coordinatorInvocationId','releaseSha256'];
const physical=['installationId','generationId','epochId','storeId','mainDev','mainIno','spoolDev','spoolIno'];
const fail=()=>{throw new Error('closed spool protocol unavailable');};
function exact(value,fields){const captured=capturePlainData(value,fields);if(Object.keys(captured).length!==fields.length)fail();return captured;}
function canonical(value){if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));return value;}
function frame(bytes){if(!Buffer.isBuffer(bytes)||bytes.length<2||bytes.length>4096)fail();const value=parseStrictJson(bytes,{maxBytes:4096,maxDepth:4});const ascii=JSON.stringify(canonical(value)).replace(/[\u007f-\uffff]/g,char=>`\\u${char.charCodeAt(0).toString(16).padStart(4,'0')}`);if(Buffer.from(`${ascii}\n`,'ascii').equals(bytes)!==true)fail();return value;}
const hex=(value,size)=>typeof value==='string'&&new RegExp(`^[a-f0-9]{${size}}$`).test(value);
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const decimal=value=>typeof value==='string'&&/^(?:0|[1-9][0-9]{0,19})$/.test(value)&&BigInt(value)<=(1n<<64n)-1n;
export function captureClosedSpoolIdentity(value,phase,launcher=null){
 if(!['launcher','runtime'].includes(phase))fail();const identity=exact(value,phase==='launcher'?common:[...common,...physical]);
 if(!uuid(identity.localGeneration)||!uuid(identity.bootId)||!hex(identity.supervisorInvocationId,32)||!hex(identity.coordinatorInvocationId,32)||!hex(identity.releaseSha256,64))fail();
 if(phase==='launcher'){if(launcher!==null)fail();return Object.freeze({...identity});}
 const initial=captureClosedSpoolIdentity(launcher,'launcher');if(common.some(key=>initial[key]!==identity[key]))fail();
 if(['installationId','generationId','epochId'].some(key=>typeof identity[key]!=='string'||!/^[A-Za-z0-9._-]{1,128}$/.test(identity[key]))||identity.storeId!=='main'||['mainDev','mainIno','spoolDev','spoolIno'].some(key=>!decimal(identity[key]))||(identity.mainDev===identity.spoolDev&&identity.mainIno===identity.spoolIno))fail();
 return Object.freeze({...identity});
}
export function parseClosedSpoolMode(bytes,phase,requestId,launcher=null,launcherMode=null){
 const value=exact(frame(bytes),['protocol','op','phase','requestId','mode','recoveryRequestSha256','providerDiagnosticsConfigured','ingressConfigured','certificateConfigured','scopeProfile','spoolRequestProtocol','spoolAdmission','identity']);
 if(value.protocol!==protocol||value.op!=='mode'||value.phase!==phase||!hex(requestId,32)||value.requestId!==requestId||!['normal','recovery'].includes(value.mode)||value.scopeProfile!==profile||value.spoolRequestProtocol!==spool||value.spoolAdmission!=='closed')fail();
 const recovery=value.mode==='recovery';if((phase==='launcher'&&launcherMode!==null)||(phase==='runtime'&&launcherMode!==value.mode)||(recovery?!hex(value.recoveryRequestSha256,64):value.recoveryRequestSha256!==null)||['providerDiagnosticsConfigured','ingressConfigured','certificateConfigured'].some(key=>value[key]!==!recovery))fail();
 return Object.freeze({...value,identity:captureClosedSpoolIdentity(value.identity,phase,launcher)});
}
export function parseClosedSpoolRefusal(bytes,requestId,operationId){
 const value=exact(frame(bytes),['protocol','op','requestId','operationId','reason']);
 if(value.protocol!==spool||value.op!=='refuse'||!hex(requestId,32)||value.requestId!==requestId||!hex(operationId,64)||value.operationId!==operationId||value.reason!=='spool-unavailable')fail();return Object.freeze({...value});
}
