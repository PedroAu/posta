import {capturePlainData} from '../plain-data.mjs';
import {publishedJobsSource} from '../published-job-visibility.mjs';
import {consentDomainFailure as failure} from './operational-consent-domain.mjs';
// Public lookup is authorized only by the recipient token. No session, actor,
// tenant, SQL or reference may be supplied by the HTTP caller.
export function capturePublicTokenLookup(input){
 try{
  const request=capturePlainData(input,['operation','operationId','session','payload']);
  if(Object.keys(request).length!==4||request.operation!=='intake.unsubscribe.inspect'||request.session!==''||typeof request.operationId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(request.operationId))throw failure(400);
  const payload=capturePlainData(request.payload,['token']);
  if(Object.keys(payload).length!==1||typeof payload.token!=='string'||!payload.token.length||Buffer.byteLength(payload.token)>1024)throw failure(400);
  return Object.freeze({...request,payload:Object.freeze(payload)});
 }catch{throw failure(400);}
}
export function inspectPublicTokenInSnapshot(db,anchor,request){
 if(db.isTransaction!==true)throw failure(503);
 const rows=db.prepare(`SELECT id,tenant,token FROM ${publishedJobsSource(db)} WHERE token=? AND mode IN ('smtp','ses','ses-test') LIMIT 2`).all(request.payload.token);
 if(rows.length>1)throw failure(503);
 if(!rows.length)return Object.freeze({found:false});
 const row=rows[0];
 if(typeof row.id!=='string'||!row.id.length||typeof row.tenant!=='string'||row.token!==request.payload.token)throw failure(503);
 return Object.freeze({found:row.tenant===anchor.tenantId});
}
