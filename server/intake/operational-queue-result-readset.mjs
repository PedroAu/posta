// Fixed read-only queue.result proof. No cache, write, provider or cleanup.
import {checkpointBusinessCatalogueHashV2} from './stage-revision-identity-schema-v2.mjs';
import {REVISION_IDENTITY_SCHEMA_PINS} from '../campaign-revision-identity-schema-compiled.mjs';
import {assertMainCheckpointV2GatewayDatabase,assertMainQueueResultReadBatch,withMainQueueResultReadBatch,captureMainCheckpointV2ReadRoots,describeMainCheckpointV2ReadRoots,pageMainCheckpointV2ReadSet} from './main-checkpoint-v2-gateway.mjs';
import {inspectOperationalSessionReadSet} from './operational-session-readset.mjs';
import {inspectCompletedQueueResult} from './operational-queue-controls.mjs';
import {mergeCampaignRuntimeStatus} from '../campaign-runtime-status.mjs';
import {canonicalRowV2} from './authenticated-row-multiset-v2.mjs';
import {requireSynchronousGuard} from './guard-result.mjs';
import {consentDomainFailure as failure} from './operational-consent-domain.mjs';
const proofs=new WeakMap();
const required=['read_sessions_token_v1','read_users_id_v1','read_tenants_id_v1','read_queue_operation_id_v1','read_entities_id_v1','read_queue_control_state_v1','read_runtime_campaign_v1','read_staging_materialization_v1','read_materializations_v1','read_intents_id_v1'];
const fail=()=>{throw failure(503);};
const identity=anchor=>JSON.stringify(['installationId','storeId','generationId','epochId','policyVersion','tenantId','ownerEmail'].map(key=>anchor[key]));
const equal=(a,b)=>a!==null&&a!==undefined&&b!==null&&b!==undefined&&a===b;
function decode(item){
 const row=Object.create(null);
 for(const cell of item.cells){
  if(cell.type==='null')row[cell.name]=null;
  else if(cell.type==='text'){const bytes=Buffer.from(cell.value),value=bytes.toString('utf8');if(!Buffer.from(value).equals(bytes))fail();row[cell.name]=value;}
  else if(cell.type==='integer'){const value=Number(Buffer.from(cell.value).toString('ascii'));if(!Number.isSafeInteger(value))fail();row[cell.name]=value;}
  else fail();
 }
 return row;
}
export function proveOperationalQueueResult(db,gateway,expectedRoot,anchor,request,now,assertFence){
 requireSynchronousGuard(assertFence(),'Queue result unavailable.');assertMainCheckpointV2GatewayDatabase(gateway,db);
 return withMainQueueResultReadBatch(gateway,{expectedRoot,anchor,request,now,assertFence});
}
// Only the gateway's original active queue batch can call this handler. The
// outer proof remains one-shot and is independently rebuilt after observation.
export function proveOperationalQueueResultInBatch(db,gateway,expectedRoot,anchor,request,now,assertFence,batchToken){
 const fence=()=>{requireSynchronousGuard(assertFence(),'Queue result unavailable.');assertMainCheckpointV2GatewayDatabase(gateway,db);assertMainQueueResultReadBatch(gateway,batchToken);if(db.isTransaction!==true)fail();};
 fence();if(request.operation!=='queue.result')fail();
 const schema=checkpointBusinessCatalogueHashV2(db);
 if(schema===REVISION_IDENTITY_SCHEMA_PINS.source)return undefined;
 if(schema!==REVISION_IDENTITY_SCHEMA_PINS.target)fail();
 const receipt=captureMainCheckpointV2ReadRoots(gateway,{expectedGlobalRoot:expectedRoot}),roots=describeMainCheckpointV2ReadRoots(gateway,receipt);
 if(!required.every(id=>roots.indexes.some(value=>value.id===id)))fail();
 const session=inspectOperationalSessionReadSet(gateway,expectedRoot,anchor,request.session,now);fence();
 if(session===undefined)fail();if(!session.user)throw failure(401);
 const user=session.user,images=[];
 const one=(indexId,values)=>{
  if(values.some(value=>typeof value!=='string'))fail();
  const page=pageMainCheckpointV2ReadSet(gateway,{expectedGlobalRoot:expectedRoot,indexId,cells:values.map(value=>({type:'text',value:Buffer.from(value)})),limit:2});fence();
  if(!page.complete||page.nextCursor!==null||page.cardinality!==page.items.length||page.cardinality>1||page.items.some(row=>row.count!==1))fail();
  images.push([indexId,values,page.cardinality?canonicalRowV2(page.items[0].cells).toString('hex'):null]);
  return page.cardinality?decode(page.items[0]):null;
 };
 const operation=one('read_queue_operation_id_v1',[request.operationId]);
 if(!operation||operation.operation_id!==request.operationId||operation.tenant!==user.tenant||operation.actor!==user.id||operation.campaign!==request.payload.campaign||operation.result_digest!==request.payload.digest)throw failure(404);
 const entity=one('read_entities_id_v1',[request.payload.campaign]);
 if(!entity||entity.tenant!==user.tenant||entity.kind!=='campaigns'||entity.id!==request.payload.campaign)throw failure(404);
 const runtime=one('read_runtime_campaign_v1',[user.tenant,entity.id]);
 if(runtime){
  const h=one('read_staging_materialization_v1',[runtime.materialization_id]);
  const m=h?one('read_materializations_v1',[h.intent_id]):null;
  const i=h?one('read_intents_id_v1',[h.intent_id]):null;
  // Exact conjunctions of CAMPAIGN_RUNTIME_SQL.published; NULL never equals
  // NULL in SQL. These checks grant no authority outside this private proof.
  if(!h||!m||!i||!equal(runtime.tenant,user.tenant)||!equal(runtime.campaign,entity.id)||
   !equal(h.materialization_id,runtime.materialization_id)||!equal(h.tenant,user.tenant)||!equal(h.campaign,entity.id)||!equal(h.revision,runtime.revision)||!equal(h.authority_generation,runtime.authority_generation)||h.state!=='published'||!equal(h.staged_count,h.total)||
   !equal(m.intent_id,h.intent_id)||!equal(i.id,h.intent_id)||!equal(m.tenant,h.tenant)||!equal(m.campaign,h.campaign)||!equal(m.revision,h.revision)||!equal(m.job_count,h.total)||!equal(m.mode,i.mode))throw failure(409);
 }
 const campaign=mergeCampaignRuntimeStatus({...JSON.parse(entity.data),id:entity.id,created:entity.created},runtime);
 const state=one('read_queue_control_state_v1',[user.tenant,entity.id]);
 const result=inspectCompletedQueueResult(operation,{campaign,state},request);
 const finalSession=inspectOperationalSessionReadSet(gateway,expectedRoot,anchor,request.session,Date.now());fence();
 if(!finalSession?.user)throw failure(401);if(JSON.stringify(finalSession.user)!==JSON.stringify(user))fail();
 if(describeMainCheckpointV2ReadRoots(gateway,receipt).globalRoot!==expectedRoot)fail();fence();
 const proof=Object.freeze({});proofs.set(proof,{db,gateway,root:expectedRoot,schema,identity:identity(anchor),request:JSON.stringify(request),user:JSON.stringify(user),images:JSON.stringify(images),result});return proof;
}
export function finishOperationalQueueResult(proof,db,gateway,expectedRoot,anchor,request,now,assertFence){
 const before=proofs.get(proof);if(!before)fail();proofs.delete(proof);
 if(before.db!==db||before.gateway!==gateway||before.root!==expectedRoot||before.identity!==identity(anchor)||before.request!==JSON.stringify(request))fail();
 const fresh=proveOperationalQueueResult(db,gateway,expectedRoot,anchor,request,now,assertFence),after=proofs.get(fresh);if(fresh)proofs.delete(fresh);
 if(!after||before.schema!==after.schema||before.user!==after.user||before.images!==after.images)fail();
 return Object.freeze(after.result);
}
export function closeOperationalQueueResult(proof){if(proof)proofs.delete(proof);}
