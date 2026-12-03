// Preparation on an exclusively owned migration COPY. Caller must first verify
// the source journal/head and execute the exact pinned schema plan. This module
// supplies no source authority, no V2 root and no permission to select a store.
import {createHash} from 'node:crypto';
import {rebuildCampaignRevisionCompactProjection} from './campaign-revision-compact.mjs';
const sha=value=>createHash('sha256').update(value).digest('hex');
export function backfillCampaignRevisionCompactOffline(db,{now}){
 if(db?.isTransaction!==true||!Number.isSafeInteger(now))throw new Error('Cópia contida indisponível.');
 const candidates=db.prepare('SELECT tenant,campaign,revision FROM campaign_approvals WHERE invalidated_at IS NULL ORDER BY CAST(tenant AS BLOB),CAST(campaign AS BLOB),CAST(revision AS BLOB)').all();
 let created=0,unchanged=0,excluded=0;
 for(const args of candidates){
  let value;
  try{value=rebuildCampaignRevisionCompactProjection(db,{...args,now});}catch{excluded++;continue;}
  const bytes=JSON.stringify(value),digest=sha(bytes);
  const prior=db.prepare('SELECT * FROM campaign_revision_compact WHERE revision=?').all(args.revision);
  if(prior.length){
   if(prior.length!==1||prior[0].projection_json!==bytes||prior[0].projection_sha256!==digest||prior[0].tenant!==args.tenant||prior[0].campaign!==args.campaign||prior[0].approval_id!==value.approvalId||prior[0].dependency_roots!==null||prior[0].source_global_root!==null||prior[0].invalidated_at!==null)throw new Error('Retry da projeção divergente.');
   unchanged++;continue;
  }
  db.prepare('INSERT INTO campaign_revision_compact VALUES(?,?,?,?,1,?,?,NULL,NULL,?,NULL,NULL)').run(args.revision,args.tenant,args.campaign,value.approvalId,bytes,digest,new Date(now).toISOString());created++;
 }
 return Object.freeze({protocol:'POSTA_COMPACT_OFFLINE_PREPARATION_V1',candidates:candidates.length,created,unchanged,excluded,authorityVerified:false,activationPermitted:false});
}
