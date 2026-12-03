// Full, closed-copy/bootstrap audit. Typed byte frames retain NULL, BLOB,
// embedded NUL and duplicate NULL primary keys; no JS text coercion is used.
import {createHash} from 'node:crypto';
export function auditCampaignRevisionIdentities(db){
 if(db?.isTransaction!==true)throw new Error('Auditoria exige transação contida.');
 const image=table=>db.prepare(`SELECT typeof(id) ti,hex(CAST(id AS BLOB)) bi,typeof(tenant) tt,hex(CAST(tenant AS BLOB)) bt,typeof(campaign) tc,hex(CAST(campaign AS BLOB)) bc,count(*) n FROM ${table} GROUP BY ti,bi,tt,bt,tc,bc ORDER BY ti,bi,tt,bt,tc,bc`).all();
 const source=image('campaign_revisions'),identity=image('campaign_revision_identity');
 if(JSON.stringify(source)!==JSON.stringify(identity)||source.some(row=>!Number.isSafeInteger(row.n)))throw new Error('Identidade histórica divergente.');
 if(db.prepare('SELECT 1 FROM campaign_job_approvals b WHERE NOT EXISTS(SELECT 1 FROM campaign_revision_identity p WHERE p.id=b.revision) LIMIT 1').get())throw new Error('Vínculo histórico sem parent.');
 return Object.freeze({protocol:'POSTA_REVISION_IDENTITY_AUDIT_V1',rows:source.reduce((n,row)=>n+row.n,0),multisetSha256:createHash('sha256').update(JSON.stringify(source)).digest('hex'),admission:false});
}
