// Internal fixed-domain helpers; all rows come from the active gateway reader.
// The immutable compact record was independently audited under containment.
import {createHash} from 'node:crypto';
import {parseStrictJson} from './strict-json.mjs';
const fail=reason=>{throw Object.assign(new Error('Validação compacta indisponível.'),{status:409,reason});};
const text=value=>({type:'text',value:Buffer.from(value)});
const integer=value=>({type:'integer',value:Buffer.from(String(value))});
const sha=value=>createHash('sha256').update(value).digest('hex');
export function inspectCompactRevisionValidation(read,intent,roots,schemaHash,generationId){
 if(!read.roots.indexes.some(row=>row.id==='read_compact_revision_v1'))return null;
 const compact=read.one('read_compact_revision_v1',[text(intent.tenant),text(intent.revision)],true);
 if(!compact)fail('compact_backfill_required');
 const sidecar=read.one('read_compact_state_v1',[text(intent.tenant),text(intent.revision)]);
 const approval=read.one('read_approvals_revision_v1',[text(intent.tenant),text(intent.revision)]);
 if(compact.campaign!==intent.campaign||compact.invalidated_at!==null||sidecar.campaign!==intent.campaign||sidecar.approval_id!==compact.approval_id||sidecar.invalidated_at!==null||sidecar.campaign_status!=='draft'||approval.id!==compact.approval_id||approval.campaign!==intent.campaign||approval.invalidated_at!==null)fail('compact_approval_changed');
 const bytes=Buffer.from(compact.projection_json),projection=parseStrictJson(bytes,{maxBytes:bytes.length});
 if(sha(bytes)!==compact.projection_sha256||JSON.stringify(projection)!==compact.projection_json||projection.protocol!=='POSTA_CAMPAIGN_REVISION_COMPACT_V1'||projection.tenant!==intent.tenant||projection.campaign!==intent.campaign||projection.revision!==intent.revision||projection.approvalId!==approval.id||projection.approvalActor!==approval.actor||projection.approvedAt!==approval.approved_at||!Number.isSafeInteger(projection.eligibleCount)||projection.eligibleCount<1)fail('compact_projection_changed');
 const memberRoot=read.roots.indexes.find(row=>row.id==='revision_members_v1')?.root;
 if(!memberRoot)fail('compact_member_index');
 const tip=read.one('read_compact_tip_v1',[text(intent.revision)],true),active=read.one('read_compact_active_v1',[text(intent.revision)],true);
 const getHeader=id=>read.one('read_compact_validation_v1',[text(id)]);
 const matches=header=>header.revision===intent.revision&&header.tenant===intent.tenant&&header.campaign===intent.campaign&&header.projection_sha256===compact.projection_sha256&&header.eligible_count===projection.eligibleCount&&header.dependency_roots===roots&&header.member_index_root===memberRoot&&header.schema_hash===schemaHash;
 let fresh=false;
 if(active){const header=getHeader(active.validation_id),page=read.one('read_compact_page_v1',[text(active.validation_id),integer(active.position)]);fresh=matches(header)&&page.complete===1&&page.validated_count===projection.eligibleCount&&page.next_cursor===null;}
 const header=tip?getHeader(tip.validation_id):null;
 const page=tip?read.one('read_compact_page_v1',[text(tip.validation_id),integer(tip.position)]):null;
 let action=null;
 if(!fresh)action=!header||!matches(header)?'compact-start':page.complete===1?'compact-activate':'compact-page';
 const nextId=sha(JSON.stringify(['posta/compact-validation/v1',generationId,intent.tenant,intent.revision,compact.projection_sha256,roots,schemaHash,memberRoot,tip?.validation_id??null,active?.validation_id??null]));
 const checked={intent,campaign:{id:intent.campaign,status:sidecar.campaign_status},compact:true,review:{counts:{eligible:projection.eligibleCount}},saved:{content:projection.content,settings:projection.settings,window:{purpose:projection.purpose,windowStart:projection.windowStart,windowEnd:projection.windowEnd}}};
 return {compact,projection,checked,tip,active,header,page,action,nextId,memberRoot,schemaHash};
}
export const COMPACT_REVISION_WRITE_SQL=Object.freeze({
 header:'INSERT INTO campaign_revision_validations VALUES(?,?,?,?,?,?,?,?,?,?,?)',
 page:'INSERT INTO campaign_revision_validation_pages VALUES(?,?,?,?,?,?)',
 tipInsert:'INSERT INTO campaign_revision_validation_tip VALUES(?,?,0)',
 tipReset:'UPDATE campaign_revision_validation_tip SET validation_id=?,position=0 WHERE revision=? AND validation_id=? AND position=?',
 tipAdvance:'UPDATE campaign_revision_validation_tip SET position=? WHERE revision=? AND validation_id=? AND position=?',
 activeInsert:'INSERT INTO campaign_revision_validation_active VALUES(?,?,?)',
 activeSwap:'UPDATE campaign_revision_validation_active SET validation_id=?,position=? WHERE revision=? AND validation_id=? AND position=?',
});
export function applyCompactRevisionValidation(tx,current,stamp){
 const {action,compactValidation:v,intent,roots,members}=current;
 const sql=COMPACT_REVISION_WRITE_SQL;
 if(action==='compact-start'){
  tx.prepare(sql.header).run(v.nextId,intent.revision,intent.tenant,intent.campaign,v.compact.projection_sha256,roots,v.memberRoot,v.schemaHash,v.projection.eligibleCount,v.tip?.validation_id??null,stamp);
  tx.prepare(sql.page).run(v.nextId,0,0,null,0,stamp);
  if(v.tip){if(tx.prepare(sql.tipReset).run(v.nextId,intent.revision,v.tip.validation_id,v.tip.position).changes!==1)fail('compact_tip_changed');}
  else tx.prepare(sql.tipInsert).run(intent.revision,v.nextId);
  return {state:'validating',step:action,validated:0};
 }
 if(action==='compact-page'){
  const count=v.page.validated_count+members.rows.length,complete=members.complete;
  if(count>v.projection.eligibleCount||(count===v.projection.eligibleCount)!==complete)fail('compact_members_incomplete');
  tx.prepare(sql.page).run(v.header.id,v.tip.position+1,count,members.nextCursor,complete?1:0,stamp);
  if(tx.prepare(sql.tipAdvance).run(v.tip.position+1,intent.revision,v.header.id,v.tip.position).changes!==1)fail('compact_tip_changed');
  return {state:'validating',step:action,validated:count};
 }
 if(action!=='compact-activate'||v.page.complete!==1||v.page.validated_count!==v.projection.eligibleCount||v.page.next_cursor!==null)fail('compact_incomplete');
 if(v.active){if(tx.prepare(sql.activeSwap).run(v.header.id,v.tip.position,intent.revision,v.active.validation_id,v.active.position).changes!==1)fail('compact_active_changed');}
 else tx.prepare(sql.activeInsert).run(intent.revision,v.header.id,v.tip.position);
 return {state:'validated',step:action,validated:v.projection.eligibleCount};
}
