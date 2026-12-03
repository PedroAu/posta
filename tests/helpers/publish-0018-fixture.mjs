// Synthetic business-state fixture only. No production authority or SQL API.
import {DatabaseSync} from 'node:sqlite';
import {loadMigrations} from '../../server/migrations/runner.mjs';
import {populateOperationalScheduleFixture} from './operational-schedule-seed.mjs';
import {backfillCampaignRevisionCompactOffline} from '../../server/campaign-revision-compact-offline.mjs';
import {operationalScheduleOperations,operationalScheduleStore} from '../../server/intake/operational-schedule-domain.mjs';
import {computeMainCommitment} from '../../server/intake/main-checkpoint.mjs';
import {prepareMainCheckpointV2Migration,openMainCheckpointV2Gateway,closeMainCheckpointV2Gateway,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation,computeMainCheckpointV2Gateway,captureMainCheckpointV2ReadRoots} from '../../server/intake/main-checkpoint-v2-gateway.mjs';
import {prepareScheduleMaterializationV2,applyScheduleMaterializationV2} from '../../server/intake/schedule-materialization-v2.mjs';
export async function createPublish0018Fixture({absentControl=false}={}){
 const db=new DatabaseSync(':memory:');let gateway;
 try{
  db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN');for(const m of(await loadMigrations()).filter(row=>row.id<='0018'))m.up(db);db.exec('COMMIT');
  const now=Date.now(),seed=populateOperationalScheduleFixture(db,{now,contacts:3});db.exec('BEGIN');backfillCampaignRevisionCompactOffline(db,{now});db.exec('COMMIT');
  const intent=operationalScheduleOperations.createRealScheduleIntent(operationalScheduleStore(db),{tenant:'tenant',actor:'actor',campaign:seed.campaign,...seed.request,now});
  if(absentControl){
   // Build the explicitly supported absence input BEFORE genesis/capture exists.
   // Restoring the exact business trigger does not authorize deleting it at runtime.
   const guard=db.prepare("SELECT sql FROM sqlite_schema WHERE name='campaign_queue_state_no_delete'").get().sql;
   db.exec('BEGIN; DROP TRIGGER campaign_queue_state_no_delete');db.prepare('DELETE FROM campaign_queue_control_state WHERE tenant=? AND campaign=?').run('tenant',seed.campaign);db.exec(guard+'; COMMIT');
  }
  const source={db,installationId:'installation',storeId:'main',generationId:'old',epochId:'epoch',policyVersion:'policy',integrityKey:Buffer.alloc(32,8),maxRows:100000,maxBytes:100000000,assertFence:()=>true},target={...source,generationId:'generation'};
  db.exec('BEGIN');const built=prepareMainCheckpointV2Migration({source,target,expectedSourceCommitment:computeMainCommitment(source).commitment});gateway=openMainCheckpointV2Gateway({...target,expectedRoot:built.root});db.exec('COMMIT');
  const args={tenant:'tenant',intentId:intent.id,installationId:'installation',generationId:'generation',ownerEmail:'owner@example.invalid',now:Date.parse(seed.request.dueAt)+1,ready:true,sendEnabled:true,providerMode:'ses',appUrl:'https://posta.example.invalid',sender:'owner@example.invalid',remaining:10000};
  const proof=()=>({gateway,receipt:captureMainCheckpointV2ReadRoots(gateway,{expectedGlobalRoot:computeMainCheckpointV2Gateway(gateway).commitment})});
  const mutate=work=>{db.exec('BEGIN');try{beginMainCheckpointV2Mutation(gateway,computeMainCheckpointV2Gateway(gateway).commitment);const value=work();finishMainCheckpointV2Mutation(gateway);db.exec('COMMIT');return value;}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}};
  const step=()=>{db.exec('BEGIN');try{const p=proof(),plan=prepareScheduleMaterializationV2(db,args,p);beginMainCheckpointV2Mutation(gateway,computeMainCheckpointV2Gateway(gateway).commitment);const value=applyScheduleMaterializationV2(db,plan.decision,p);finishMainCheckpointV2Mutation(gateway);db.exec('COMMIT');return value;}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}};
  return {db,gateway,args,proof,mutate,step,advance(){for(const name of ['compact-start','compact-page','compact-activate','initial'])if(step().step!==name)throw new Error('fixture step');},close(){if(db.isTransaction)db.exec('ROLLBACK');closeMainCheckpointV2Gateway(gateway);db.close();}};
 }catch(error){if(db.isTransaction)db.exec('ROLLBACK');if(gateway)closeMainCheckpointV2Gateway(gateway);db.close();throw error;}
}
