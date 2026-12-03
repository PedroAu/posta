import {CAMPAIGN_RUNTIME_SQL} from '../campaign-runtime-status.mjs';
import {COMPACT_REVISION_WRITE_SQL} from './compact-revision-validation.mjs';
// Fixed statement surface for the private staging/publication decisions.
export const scheduleStagingStatements=Object.freeze([
 [CAMPAIGN_RUNTIME_SQL.insert,'run'],
 ['INSERT INTO campaign_schedule_stage_scope VALUES(1,?,?,?,?,?,?,?,?,?,?)','run'],
 ['DELETE FROM campaign_schedule_stage_scope WHERE singleton=1 AND nonce=?','run'],
 ...Object.values(COMPACT_REVISION_WRITE_SQL).map(sql=>[sql,'run']),
 ["UPDATE entities SET data=json_set(data,'$.status','queued','$.scheduledAt',NULL,'$.sendMode',?,'$.approvalRevision',?) WHERE id=? AND tenant=? AND kind='campaigns'",'run'],
 ["INSERT INTO campaign_schedule_validations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,'validating',?,0,NULL,?,?)","run"],
 ["UPDATE campaign_schedule_validations SET state=?,target_count=?,validated_count=?,cursor=?,updated_at=? WHERE intent_id=? AND round=?","run"],
 ["UPDATE campaign_schedule_validations SET dependency_roots=?,round=round+1,state='validating',target_count=?,validated_count=0,cursor=NULL,updated_at=? WHERE intent_id=? AND round=?","run"],
 ["INSERT INTO campaign_schedule_publish_scope VALUES(1,?,?,?,?,?)","run"],
 ["DELETE FROM campaign_schedule_publish_scope WHERE singleton=1 AND intent_id=?","run"],
  [
    "SELECT * FROM campaign_schedule_intents WHERE tenant=? AND id=?",
    "get"
  ],
  [
    "SELECT 1 FROM campaign_schedule_audit WHERE intent_id=? AND action='cancel'",
    "get"
  ],
  [
    "SELECT email FROM users WHERE id=? AND tenant=?",
    "get"
  ],
  [
    "SELECT demo FROM tenants WHERE id=?",
    "get"
  ],
  [
    "SELECT payload FROM campaign_revisions WHERE id=? AND tenant=? AND campaign=?",
    "get"
  ],
  [
    "SELECT * FROM campaign_schedule_staging WHERE tenant=? AND intent_id=?",
    "get"
  ],
  [
    "SELECT 1 FROM campaign_schedule_materializations WHERE intent_id=?",
    "get"
  ],
  [
    "SELECT * FROM campaign_schedule_auto_attempts WHERE intent_id=?",
    "get"
  ],
  [
    "SELECT 1 FROM campaign_schedule_auto_attempts WHERE tenant=? AND campaign=? LIMIT 1",
    "get"
  ],
  [
    "SELECT 1 FROM jobs WHERE tenant=? AND campaign=? AND mode=? LIMIT 1",
    "get"
  ],
  [
    "INSERT INTO campaign_schedule_staging(intent_id,materialization_id,tenant,campaign,revision,authority_generation,actor,state,total,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'building',?,?,?)",
    "run"
  ],
  [
    "INSERT INTO campaign_schedule_auto_attempts VALUES(?,?,?,?)",
    "run"
  ],
  [
    "SELECT tenant,campaign,purpose_id FROM intake_revision_purpose WHERE revision=?",
    "get"
  ],
  [
    "INSERT INTO intake_revision_purpose VALUES(?,?,?,?)",
    "run"
  ],
  [
    "SELECT email,name,status,consent FROM contacts WHERE tenant=? AND id=?",
    "get"
  ],
  [
    "SELECT epoch_id FROM intake_subscription_epochs WHERE tenant=? AND contact=? AND purpose_id=? AND current=1",
    "get"
  ],
  [
    "SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE",
    "get"
  ],
  [
    "INSERT INTO campaign_schedule_staged_jobs VALUES(?,?,?,?,?,?)",
    "run"
  ],
  [
    "INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,'staged',?,?,?,?,?,?,?)",
    "run"
  ],
  [
    "INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)",
    "run"
  ],
  [
    "INSERT INTO campaign_job_approvals VALUES(?,?,?,?)",
    "run"
  ],
  [
    "UPDATE campaign_schedule_staging SET staged_count=staged_count+?,cursor=?,updated_at=? WHERE intent_id=? AND state='building' AND staged_count=?",
    "run"
  ],
  [
    "SELECT 1 FROM campaign_schedule_staged_jobs b LEFT JOIN jobs j ON j.id=b.job LEFT JOIN intake_subscription_epochs e ON e.tenant=b.tenant AND e.contact=b.contact AND e.epoch_id=b.epoch_id AND e.purpose_id=b.purpose_id LEFT JOIN contacts c ON c.tenant=b.tenant AND c.id=b.contact WHERE b.intent_id=? AND (j.id IS NULL OR j.tenant!=b.tenant OR j.contact!=b.contact OR j.status!='staged' OR j.email!=c.email OR c.status!='subscribed' OR c.consent!=1 OR e.current IS NOT 1 OR EXISTS(SELECT 1 FROM suppressions s WHERE s.tenant=b.tenant AND s.email=j.email COLLATE NOCASE)) LIMIT 1",
    "get"
  ],
  [
    "SELECT count(*) n FROM posta_visible_jobs WHERE mode='ses' AND status IN ('queued','processing')",
    "get"
  ],
  [
    "UPDATE campaign_schedule_staging SET state='published',updated_at=? WHERE intent_id=? AND state='building' AND staged_count=total",
    "run"
  ],
  [
    "UPDATE entities SET data=? WHERE id=? AND tenant=? AND kind='campaigns'",
    "run"
  ],
  [
    "INSERT INTO campaign_schedule_materializations VALUES(?,?,?,?,?,?,?)",
    "run"
  ],
  [
    "UPDATE campaign_schedule_staging SET state='blocked',reason=?,updated_at=? WHERE tenant=? AND intent_id=? AND state='building'",
    "run"
  ],
  [
    "SELECT contact,email,name FROM campaign_revision_members WHERE revision=? AND (? IS NULL OR CAST(contact AS BLOB)>CAST(? AS BLOB)) ORDER BY CAST(contact AS BLOB) LIMIT ?",
    "all"
  ],
  [
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign_approvals'",
    "get"
  ],
  [
    "SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=? AND revision=? AND invalidated_at IS NULL",
    "get"
  ],
  [
    "SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=? AND invalidated_at IS NULL ORDER BY approved_at DESC,id DESC LIMIT 1",
    "get"
  ],
  [
    "SELECT 1 FROM campaign_revisions r JOIN campaign_approvals a ON a.revision=r.id AND a.tenant=r.tenant AND a.campaign=r.campaign WHERE r.id=? AND r.tenant=? AND r.campaign=? AND r.invalidated_at IS NULL AND a.invalidated_at IS NULL",
    "get"
  ]
]);
