// Fixed dependency selection. A persisted JSON baseline is data; only the
// original gateway receipt can establish the current roots used for comparison.
import { createHash } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';
import { describeMainCheckpointV2ReadRoots } from './main-checkpoint-v2-gateway.mjs';
import { parseStrictJson } from './strict-json.mjs';
export const SCHEDULE_VALIDATION_ROOT_TABLES=Object.freeze([
 'campaign_approvals','campaign_revision_members','campaign_revisions',
 'contacts','entities','intake_subscription_epochs','suppressions','tenants','users',
]);
const fail=()=>{throw Object.assign(new Error('Raízes de validação indisponíveis.'),{status:409,reason:'validation_roots_unavailable'});};
const hash=/^[a-f0-9]{64}$/;
function canonicalRoots(value){
 const fields=['protocol','tables'],raw=capturePlainData(value,fields);
 if(Object.keys(raw).length!==2 || raw.protocol!=='POSTA_SCHEDULE_VALIDATION_ROOTS_V2' || !Array.isArray(raw.tables) || raw.tables.length!==SCHEDULE_VALIDATION_ROOT_TABLES.length)fail();
 const tables=raw.tables.map((row,i)=>{
  const item=capturePlainData(row,['name','root','count','distinct']);
  if(Object.keys(item).length!==4 || item.name!==SCHEDULE_VALIDATION_ROOT_TABLES[i] || typeof item.root!=='string' || !hash.test(item.root) || !Number.isSafeInteger(item.count) || item.count<0 || !Number.isSafeInteger(item.distinct) || item.distinct<0 || item.distinct>item.count)fail();
  return {name:item.name,root:item.root,count:item.count,distinct:item.distinct};
 });
 return JSON.stringify({protocol:raw.protocol,tables});
}
export function captureScheduleValidationRoots(gateway,receipt){
 const observed=describeMainCheckpointV2ReadRoots(gateway,receipt);
 return canonicalRoots({protocol:'POSTA_SCHEDULE_VALIDATION_ROOTS_V2',tables:SCHEDULE_VALIDATION_ROOT_TABLES.map(name=>observed.tables.find(row=>row.name===name))});
}
export function assertScheduleValidationRoots(gateway,receipt,baseline){
 if(typeof baseline!=='string' || Buffer.byteLength(baseline)>16384)fail();
 const parsed=canonicalRoots(parseStrictJson(Buffer.from(baseline),{maxBytes:16384,maxDepth:4}));
 if(parsed!==baseline || captureScheduleValidationRoots(gateway,receipt)!==baseline)throw Object.assign(new Error('Dependências da preparação mudaram.'),{status:409,reason:'validation_stale'});
 return true;
}
export function scheduleValidationRootIdentity(baseline){
 if(typeof baseline!=='string' || canonicalRoots(parseStrictJson(Buffer.from(baseline),{maxBytes:16384,maxDepth:4}))!==baseline)fail();
 return createHash('sha256').update('posta/schedule-validation-roots/v2\n').update(baseline).digest('hex');
}
