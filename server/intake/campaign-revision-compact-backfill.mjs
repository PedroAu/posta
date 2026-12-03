// Administrative closed-copy step. The caller owns containment and the gateway
// transaction; this module cannot select a store or activate scheduling.
import { createHash } from 'node:crypto';
import { rebuildCampaignRevisionCompactProjection } from '../campaign-revision-compact.mjs';
import { assertMainCheckpointV2GatewayDatabase,describeMainCheckpointV2ReadRoots,verifyMainCheckpointV2GatewayReadSet } from './main-checkpoint-v2-gateway.mjs';
import { captureScheduleValidationRoots } from './schedule-validation-roots-v2.mjs';
const fail=()=>{throw new Error('Backfill compacto indisponível.');};
const sha=value=>createHash('sha256').update(value).digest('hex');
export function backfillCampaignRevisionCompact(db,args,{gateway,receipt}) {
 assertMainCheckpointV2GatewayDatabase(gateway,db);
 const root=describeMainCheckpointV2ReadRoots(gateway,receipt).globalRoot;
 // Authenticate the whole pre-existing physical read-set before reconstructing
 // legacy approval semantics. A SQL row or a hash declared by a caller cannot
 // supply this proof. This scan belongs to closed preparation, never hot ticks.
 if(verifyMainCheckpointV2GatewayReadSet(gateway).commitment!==root)fail();
 const projection=rebuildCampaignRevisionCompactProjection(db,args),content=JSON.stringify(projection),digest=sha(content);
 const dependencies=captureScheduleValidationRoots(gateway,receipt);
 const existing=db.prepare('SELECT * FROM campaign_revision_compact WHERE revision=?').all(args.revision);
 if(existing.length>1)fail();
 if(existing.length){
  const row=existing[0];if(row.tenant!==args.tenant||row.campaign!==args.campaign||row.projection_json!==content||row.projection_sha256!==digest||row.dependency_roots!==dependencies||row.invalidated_at!==null)fail();
  return Object.freeze({revision:args.revision,projectionSha256:digest,idempotent:true,activationPermitted:false});
 }
 if(describeMainCheckpointV2ReadRoots(gateway,receipt).globalRoot!==root)fail();
 db.prepare('INSERT INTO campaign_revision_compact VALUES(?,?,?,?,1,?,?,?,?,?,NULL,NULL)').run(args.revision,args.tenant,args.campaign,projection.approvalId,content,digest,dependencies,root,new Date(args.now).toISOString());
 return Object.freeze({revision:args.revision,projectionSha256:digest,idempotent:false,activationPermitted:false});
}
