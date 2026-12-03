import {CAMPAIGN_RUNTIME_STATUS_SCHEMA_SQL} from '../../server/campaign-runtime-status-schema.mjs';
// Synthetic contained domain/gateway fixture. No AWS, supervisor or sending authorization.
import {DatabaseSync} from 'node:sqlite';
import {CAMPAIGN_REVISION_COMPACT_SQL,CAMPAIGN_REVISION_VALIDATION_SQL} from '../../server/campaign-revision-compact-schema.mjs';
import {backfillCampaignRevisionCompact} from '../../server/intake/campaign-revision-compact-backfill.mjs';
import {seedOperationalScheduleFixture} from './operational-schedule-seed.mjs';
import {CAMPAIGN_SCHEDULE_STAGING_SQL} from '../../server/campaign-schedule-staging-schema.mjs';
import {CAMPAIGN_SCHEDULE_VALIDATION_SQL} from '../../server/campaign-schedule-validation-schema.mjs';
import {CAMPAIGN_SCHEDULE_PUBLICATION_SQL} from '../../server/campaign-schedule-publication-schema.mjs';
import {CAMPAIGN_QUEUE_COUNTERS_SQL,initializeCampaignQueueCounters,auditCampaignQueueCounters} from '../../server/campaign-queue-counters.mjs';
import {operationalScheduleOperations,operationalScheduleStore} from '../../server/intake/operational-schedule-domain.mjs';
import {computeMainCommitment} from '../../server/intake/main-checkpoint.mjs';
import {prepareMainCheckpointV2Migration,openMainCheckpointV2Gateway,closeMainCheckpointV2Gateway,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation,captureMainCheckpointV2ReadRoots} from '../../server/intake/main-checkpoint-v2-gateway.mjs';
import {prepareScheduleMaterializationV2,applyScheduleMaterializationV2} from '../../server/intake/schedule-materialization-v2.mjs';
export function createScheduleV2Fixture(count=3,{compact=false,runtimeStatus=false,path=':memory:'}={}){
 const db=new DatabaseSync(path);if(path!==':memory:')db.exec('PRAGMA journal_mode=WAL');db.exec('PRAGMA recursive_triggers=ON');const now=Date.now(),seed=seedOperationalScheduleFixture(db,{now,contacts:count});
 db.exec(CAMPAIGN_SCHEDULE_STAGING_SQL+CAMPAIGN_QUEUE_COUNTERS_SQL+CAMPAIGN_SCHEDULE_VALIDATION_SQL+CAMPAIGN_SCHEDULE_PUBLICATION_SQL);
 if(compact)db.exec(CAMPAIGN_REVISION_COMPACT_SQL+CAMPAIGN_REVISION_VALIDATION_SQL);
 if(runtimeStatus){if(!compact)throw new Error('Runtime status requires compact fixture');db.exec(CAMPAIGN_RUNTIME_STATUS_SCHEMA_SQL);}
 db.exec('BEGIN');initializeCampaignQueueCounters(db);db.exec('COMMIT');
 const intent=operationalScheduleOperations.createRealScheduleIntent(operationalScheduleStore(db),{tenant:'tenant',actor:'actor',campaign:seed.campaign,...seed.request,now});
 const args={tenant:'tenant',intentId:intent.id,installationId:'installation',generationId:'generation',ownerEmail:'owner@example.invalid',now:Date.parse(seed.request.dueAt)+1,ready:true,sendEnabled:true,providerMode:'ses',appUrl:'https://posta.example.invalid',sender:'owner@example.invalid',remaining:10000};
 db.exec('BEGIN');
 const source={db,installationId:'installation',storeId:'main',generationId:'old',epochId:'epoch',policyVersion:'policy',integrityKey:Buffer.alloc(32,8),maxRows:100000,maxBytes:100000000,assertFence:()=>true},target={...source,generationId:'generation'};
 const built=prepareMainCheckpointV2Migration({source,target,expectedSourceCommitment:computeMainCommitment(source).commitment}),gateway=openMainCheckpointV2Gateway({...target,expectedRoot:built.root});db.exec('COMMIT');
 let root=built.root;
 function mutate(fn){db.exec('BEGIN');try{beginMainCheckpointV2Mutation(gateway,root);const result=fn();const next=finishMainCheckpointV2Mutation(gateway).commitment;db.exec('COMMIT');root=next;return result;}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}}
 function step(){db.exec('BEGIN');try{const proof={gateway,receipt:captureMainCheckpointV2ReadRoots(gateway,{expectedGlobalRoot:root})},plan=prepareScheduleMaterializationV2(db,args,proof);beginMainCheckpointV2Mutation(gateway,root);const result=applyScheduleMaterializationV2(db,plan.decision,proof),next=finishMainCheckpointV2Mutation(gateway).commitment;db.exec('COMMIT');root=next;return result;}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}}
 if(compact)mutate(()=>backfillCampaignRevisionCompact(db,{tenant:'tenant',campaign:seed.campaign,revision:seed.request.revision,now},{gateway,receipt:captureMainCheckpointV2ReadRoots(gateway,{expectedGlobalRoot:root})}));
 return {db,args,intent,step,mutate,gateway,close(){closeMainCheckpointV2Gateway(gateway);db.close();}};
}
