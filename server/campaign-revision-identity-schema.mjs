// Offline schema transition only. Identity A preserves the historical SQLite
// domain; eligibility still requires audited compact projection B and scope.
import {CONSENT_LEDGER_SCHEMA_SQL} from './consent-ledger.mjs';
const legacy=/CREATE TRIGGER intake_revision_purpose_insert_guard BEFORE INSERT ON intake_revision_purpose WHEN ([^\n]+) BEGIN SELECT RAISE\(ABORT,'Finalidade de revisão inválida'\); END;/.exec(CONSENT_LEDGER_SCHEMA_SQL)?.[1];
if(!legacy)throw new Error('Guarda histórica de finalidade indisponível.');
export const REVISION_IDENTITY_SQL=`
CREATE TABLE campaign_revision_identity(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,campaign TEXT NOT NULL);
INSERT INTO campaign_revision_identity SELECT id,tenant,campaign FROM campaign_revisions;
CREATE TRIGGER revision_identity_insert_guard BEFORE INSERT ON campaign_revision_identity
WHEN NOT EXISTS(SELECT 1 FROM campaign_revisions r WHERE r.id IS NEW.id AND r.tenant IS NEW.tenant AND r.campaign IS NEW.campaign)
BEGIN SELECT RAISE(ABORT,'Identidade histórica indisponível'); END;
CREATE TRIGGER revision_identity_no_replace BEFORE INSERT ON campaign_revision_identity WHEN EXISTS(SELECT 1 FROM campaign_revision_identity WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'Identidade histórica imutável'); END;
CREATE TRIGGER revision_identity_no_update BEFORE UPDATE ON campaign_revision_identity BEGIN SELECT RAISE(ABORT,'Identidade histórica imutável'); END;
CREATE TRIGGER revision_identity_no_delete BEFORE DELETE ON campaign_revision_identity BEGIN SELECT RAISE(ABORT,'Identidade histórica persistente'); END;
CREATE TRIGGER revision_identity_populate AFTER INSERT ON campaign_revisions BEGIN INSERT INTO campaign_revision_identity VALUES(NEW.id,NEW.tenant,NEW.campaign); END;
DROP TRIGGER intake_revision_purpose_insert_guard;
CREATE TRIGGER intake_revision_purpose_insert_guard BEFORE INSERT ON intake_revision_purpose
WHEN CASE WHEN EXISTS(SELECT 1 FROM campaign_schedule_stage_scope WHERE singleton=1) THEN
 EXISTS(SELECT 1 FROM intake_revision_purpose WHERE revision=NEW.revision)
 OR NOT EXISTS(SELECT 1 FROM campaign_schedule_stage_scope s
 JOIN campaign_revision_identity ri ON ri.id=s.revision AND ri.tenant=s.tenant AND ri.campaign=s.campaign
 JOIN campaign_revision_compact c ON c.revision=ri.id AND c.tenant=ri.tenant AND c.campaign=ri.campaign
 JOIN campaign_revision_compact_state cs ON cs.revision=c.revision AND cs.tenant=c.tenant AND cs.campaign=c.campaign AND cs.approval_id=c.approval_id
 JOIN campaign_revision_validation_active a ON a.revision=c.revision AND a.validation_id=s.validation_id
 JOIN campaign_revision_validations v ON v.id=a.validation_id AND v.revision=c.revision AND v.tenant=c.tenant AND v.campaign=c.campaign AND v.projection_sha256=c.projection_sha256 AND v.dependency_roots=s.dependency_roots
 JOIN campaign_revision_validation_pages p ON p.validation_id=v.id AND p.position=a.position AND p.complete=1 AND p.validated_count=v.eligible_count AND p.next_cursor IS NULL
 JOIN campaign_schedule_staging h ON h.intent_id=s.intent_id AND h.materialization_id=s.materialization_id AND h.tenant=s.tenant AND h.campaign=s.campaign AND h.revision=s.revision
 JOIN campaign_schedule_intents i ON i.id=h.intent_id AND i.tenant=h.tenant AND i.campaign=h.campaign AND i.revision=h.revision
 WHERE s.singleton=1 AND s.phase='initial' AND h.state='building' AND h.staged_count=0 AND h.total=v.eligible_count
 AND s.revision=NEW.revision AND s.tenant=NEW.tenant AND s.campaign=NEW.campaign AND c.projection_version=1
 AND c.invalidated_at IS NULL AND cs.invalidated_at IS NULL AND cs.campaign_status='draft'
 AND json_extract(c.projection_json,'$.protocol')='POSTA_CAMPAIGN_REVISION_COMPACT_V1'
 AND json_extract(c.projection_json,'$.tenant')=NEW.tenant AND json_extract(c.projection_json,'$.campaign')=NEW.campaign
 AND json_extract(c.projection_json,'$.revision')=NEW.revision AND json_extract(c.projection_json,'$.approvalId')=c.approval_id
 AND json_type(c.projection_json,'$.purpose')='text' AND json_extract(c.projection_json,'$.purpose')=NEW.purpose_id
 AND json_extract(c.projection_json,'$.eligibleCount')=h.total
 AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit x WHERE x.intent_id=i.id AND x.action='cancel'))
 ELSE (${legacy}) END
BEGIN SELECT RAISE(ABORT,'Finalidade de revisão inválida'); END;
`;

export function installRevisionIdentitySchema(db){
 if(db.isTransaction!==true)throw new Error('Transação de migração obrigatória.');
 // Keep the same four columns, affinities, nullable PK and old job FK. Only
 // the revision parent changes. No business INSERT triggers run during copy.
 const triggers=db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='campaign_job_approvals' ORDER BY name").all();
 db.exec(REVISION_IDENTITY_SQL);
 db.exec(`CREATE TEMP TABLE posta_revision_identity_bindings AS SELECT job,tenant,campaign,revision FROM campaign_job_approvals;
 DROP TABLE campaign_job_approvals;
 CREATE TABLE campaign_job_approvals(job TEXT PRIMARY KEY REFERENCES jobs(id),tenant TEXT NOT NULL,campaign TEXT NOT NULL,revision TEXT NOT NULL REFERENCES campaign_revision_identity(id));
 INSERT INTO campaign_job_approvals SELECT job,tenant,campaign,revision FROM temp.posta_revision_identity_bindings;
 DROP TABLE temp.posta_revision_identity_bindings;`);
 for(const trigger of triggers)db.exec(trigger.sql);
}
