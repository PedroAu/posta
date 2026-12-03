// Closed-copy preparation only. This audit never authorizes a scheduler, writes
// a projection, or substitutes a plain result for a gateway-bound read receipt.
import { createHash } from 'node:crypto';
import { parseStrictJson } from './intake/strict-json.mjs';
import { approvalIdentity, normalizeApprovalWindow } from './campaign-approval-contract.mjs';
import { createCampaignApprovalOperations } from './campaign-approvals-engine.mjs';
import { parseStoredCampaign } from './campaign-content-contract.mjs';
import { operationalScheduleStore } from './intake/operational-schedule-domain.mjs';
const approval=createCampaignApprovalOperations(parseStoredCampaign);
const fail=()=>{throw Object.assign(new Error('Projeção compacta indisponível; preserve o histórico e revise a campanha.'),{status:409});};
const sha=value=>createHash('sha256').update(value).digest('hex');
const validId=value=>typeof value==='string'&&value.length>0&&!value.includes('\0');
export function rebuildCampaignRevisionCompactProjection(db,{tenant,campaign,revision,now}) {
 if(db?.isTransaction!==true||![tenant,campaign,revision].every(validId)||!Number.isSafeInteger(now))fail();
 const revisions=db.prepare('SELECT *,typeof(payload) payload_type,CAST(payload AS BLOB) payload_bytes FROM campaign_revisions WHERE id=? AND tenant=? AND campaign=?').all(revision,tenant,campaign);
 const approvals=db.prepare('SELECT * FROM campaign_approvals WHERE revision=? AND tenant=? AND campaign=?').all(revision,tenant,campaign);
 if(revisions.length!==1||approvals.length!==1)fail();
 const row=revisions[0],record=approvals[0];
 if(row.invalidated_at!==null||record.invalidated_at!==null||![record.id,record.actor,row.created_by].every(validId))fail();
 if(row.payload_type!=='text'||!(row.payload_bytes instanceof Uint8Array)||!Buffer.from(row.payload).equals(row.payload_bytes))fail();
 const saved=parseStrictJson(Buffer.from(row.payload_bytes),{maxBytes:row.payload_bytes.byteLength}),window=normalizeApprovalWindow(saved.window);
 if(!/^[A-Za-z0-9._:-]{1,128}$/.test(window.purpose))fail();
 if(JSON.stringify(window)!==JSON.stringify(saved.window)||window.windowStart!==row.window_start||window.windowEnd!==row.window_end)fail();
 const parsed=parseStoredCampaign(saved.content);delete parsed.scheduledAt;
 if(approvalIdentity({content:parsed,settings:saved.settings,window})!==row.version_hash ||
    approvalIdentity({content:saved.content,settings:saved.settings,window})!==row.version_hash ||
    approvalIdentity(saved.audience)!==row.audience_hash)fail();
 if(!saved.audience||!['requested','eligible','excluded'].every(name=>Array.isArray(saved.audience[name]))||saved.audience.eligible.length<1)fail();
 // Uses the LEGACY snapshot implementation, including localeCompare ordering
 // for eligible members. BINARY paging is not a replacement for that identity.
 const inspection=approval.inspectCampaignApproval(operationalScheduleStore(db),{tenant,campaign,revision,now});
 if(!inspection.current||inspection.approval?.id!==record.id||inspection.invalidatedAt!==null||inspection.approval.invalidated_at!==null)fail();
 const members=db.prepare('SELECT revision,contact,email,name FROM campaign_revision_members WHERE revision=?').all(revision);
 const expected=new Map();
 for(const member of saved.audience.eligible){
  if(![member.id,member.email].every(validId)||typeof member.name!=='string'||expected.has(member.id))fail();
  expected.set(member.id,member);
 }
 if(members.length!==expected.size)fail();
 const seen=new Set();
 for(const member of members){const wanted=expected.get(member.contact);if(seen.has(member.contact)||!wanted||member.email!==wanted.email||member.name!==wanted.name)fail();seen.add(member.contact);}
 const content=Object.fromEntries(['name','subject','preheader','senderName','senderEmail','replyTo','blocks'].map(name=>[name,parsed[name]]));
 const settings={company:saved.settings.company,address:saved.settings.address};
 const values={protocol:'POSTA_CAMPAIGN_REVISION_COMPACT_V1',tenant,campaign,revision,approvalId:record.id,approvalActor:record.actor,approvedAt:record.approved_at,
  versionHash:row.version_hash,audienceHash:row.audience_hash,sourcePayloadSha256:sha(row.payload),
  purpose:window.purpose,windowStart:window.windowStart,windowEnd:window.windowEnd,
  content,settings,renderIdentity:approvalIdentity({content,settings}),
  audienceMode:parsed.audienceMode,segment:parsed.segment,
  fixedListCommitment:parsed.audienceMode==='fixed'?approvalIdentity({emails:parsed.audienceEmails}):null,
  requestedCount:saved.audience.requested.length,eligibleCount:members.length,excludedCount:saved.audience.excluded.length,
  gatewayBound:false,activationPermitted:false};
 if(inspection.counts.requested!==values.requestedCount||inspection.counts.eligible!==values.eligibleCount||inspection.counts.excluded!==values.excludedCount)fail();
 return Object.freeze(values);
}
