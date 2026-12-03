// Read-only historical queue.control receipts. No write, provider, cleanup,
// SQL callback or caller-provided plain row is accepted as authority.
import {checkpointBusinessCatalogueHashV2} from './stage-revision-identity-schema-v2.mjs';
import {REVISION_IDENTITY_SCHEMA_PINS} from '../campaign-revision-identity-schema-compiled.mjs';
import {assertMainCheckpointV2GatewayDatabase,captureMainCheckpointV2ReadRoots,describeMainCheckpointV2ReadRoots,pageMainCheckpointV2ReadSet} from './main-checkpoint-v2-gateway.mjs';
import {inspectOperationalSessionReadSet} from './operational-session-readset.mjs';
import {inspectCompletedQueueControl} from './operational-queue-controls.mjs';
import {canonicalRowV2} from './authenticated-row-multiset-v2.mjs';
import {requireSynchronousGuard} from './guard-result.mjs';
import {consentDomainFailure as failure} from './operational-consent-domain.mjs';
const proofs=new WeakMap();
const index='read_queue_operation_id_v1';
const fail=()=>{throw failure(503);};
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
export function proveOperationalQueueReplay(db,gateway,expectedRoot,anchor,request,now,assertFence){
 const fence=()=>{requireSynchronousGuard(assertFence(),'Queue replay unavailable.');assertMainCheckpointV2GatewayDatabase(gateway,db);if(db.isTransaction!==true)fail();};
 fence();if(request.operation!=='queue.control')fail();
 const schema=checkpointBusinessCatalogueHashV2(db);
 // Exactly known 0017 retains its historical full audit. Unknown catalogue,
 // missing evidence in 0018 or invalid proofs must never select that fallback.
 if(schema===REVISION_IDENTITY_SCHEMA_PINS.source)return undefined;
 if(schema!==REVISION_IDENTITY_SCHEMA_PINS.target)fail();
 const receipt=captureMainCheckpointV2ReadRoots(gateway,{expectedGlobalRoot:expectedRoot}),roots=describeMainCheckpointV2ReadRoots(gateway,receipt);
 if(![index,'read_sessions_token_v1','read_users_id_v1','read_tenants_id_v1'].every(id=>roots.indexes.some(value=>value.id===id)))fail();
 const session=inspectOperationalSessionReadSet(gateway,expectedRoot,anchor,request.session,now);fence();
 if(session===undefined)fail();if(!session.user)throw failure(401);
 const user=session.user;
 const page=pageMainCheckpointV2ReadSet(gateway,{expectedGlobalRoot:expectedRoot,indexId:index,cells:[{type:'text',value:Buffer.from(request.operationId)}],limit:2});fence();
 if(!page.complete||page.nextCursor!==null||page.cardinality!==page.items.length||page.cardinality>1||page.items.some(row=>row.count!==1))fail();
 if(!page.cardinality)return undefined;
 const row=decode(page.items[0]),result=inspectCompletedQueueControl(row,{tenant:user.tenant,actor:user.id,campaign:request.payload.campaign},request);
 const finalSession=inspectOperationalSessionReadSet(gateway,expectedRoot,anchor,request.session,Date.now());fence();
 if(!finalSession?.user)throw failure(401);if(JSON.stringify(finalSession.user)!==JSON.stringify(user))fail();
 if(describeMainCheckpointV2ReadRoots(gateway,receipt).globalRoot!==expectedRoot)fail();fence();
 const proof=Object.freeze({});proofs.set(proof,{db,gateway,root:expectedRoot,request:JSON.stringify(request),owner:anchor.ownerEmail,tenant:anchor.tenantId,user:JSON.stringify(user),row:canonicalRowV2(page.items[0].cells),result});return proof;
}
export function finishOperationalQueueReplay(proof,db,gateway,expectedRoot,anchor,request,now,assertFence){
 const before=proofs.get(proof);if(!before)fail();proofs.delete(proof);
 if(before.db!==db||before.gateway!==gateway||before.root!==expectedRoot||before.owner!==anchor.ownerEmail||before.tenant!==anchor.tenantId||before.request!==JSON.stringify(request))fail();
 const fresh=proveOperationalQueueReplay(db,gateway,expectedRoot,anchor,request,now,assertFence),after=proofs.get(fresh);if(fresh)proofs.delete(fresh);
 if(!after||before.user!==after.user||!before.row.equals(after.row))fail();
 return Object.freeze(after.result);
}
export function closeOperationalQueueReplay(proof){if(proof)proofs.delete(proof);}
