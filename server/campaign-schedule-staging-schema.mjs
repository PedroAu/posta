// Installed explicitly on a contained migration copy before the V2 catalogue
// and change-capture seal are created. Importing this constant does not migrate.
export const CAMPAIGN_SCHEDULE_STAGING_SQL = `
CREATE TABLE campaign_schedule_staging(
 intent_id TEXT PRIMARY KEY NOT NULL,
 materialization_id TEXT UNIQUE NOT NULL,
 tenant TEXT NOT NULL,campaign TEXT NOT NULL,revision TEXT NOT NULL,
 authority_generation TEXT NOT NULL,actor TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('building','published','blocked')),
 total INTEGER NOT NULL CHECK(total>0),staged_count INTEGER NOT NULL DEFAULT 0 CHECK(staged_count>=0 AND staged_count<=total),
 cursor TEXT,reason TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 FOREIGN KEY(intent_id) REFERENCES campaign_schedule_intents(id)
);
CREATE TABLE campaign_schedule_staged_jobs(
 job TEXT PRIMARY KEY NOT NULL,intent_id TEXT NOT NULL,tenant TEXT NOT NULL,
 contact TEXT NOT NULL,epoch_id TEXT NOT NULL,purpose_id TEXT NOT NULL,
 UNIQUE(intent_id,contact),FOREIGN KEY(intent_id) REFERENCES campaign_schedule_staging(intent_id)
);
CREATE INDEX campaign_schedule_staged_contact ON campaign_schedule_staged_jobs(tenant,contact,epoch_id,purpose_id);
CREATE VIEW posta_visible_jobs AS
 SELECT j.id,j.tenant,j.campaign,j.contact,j.email,
 CASE WHEN j.status='staged' THEN 'queued' ELSE j.status END AS status,
 j.mode,j.html,j.subject,j.sender,j.reply_to,j.token,j.provider_id,j.error,j.created
 FROM jobs j LEFT JOIN campaign_schedule_staged_jobs b ON b.job=j.id
 LEFT JOIN campaign_schedule_staging h ON h.intent_id=b.intent_id
 WHERE (b.job IS NULL AND j.status!='staged') OR (b.tenant=j.tenant AND b.contact=j.contact AND h.tenant=j.tenant AND h.campaign=j.campaign AND h.state='published' AND EXISTS(SELECT 1 FROM campaign_schedule_materializations m WHERE m.intent_id=h.intent_id AND m.tenant=h.tenant AND m.campaign=h.campaign AND m.revision=h.revision AND m.job_count=h.total) AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit a WHERE a.intent_id=h.intent_id AND a.action='cancel'));
CREATE TRIGGER campaign_schedule_staging_insert_guard BEFORE INSERT ON campaign_schedule_staging
 WHEN NEW.state!='building' OR NEW.staged_count!=0 OR NEW.cursor IS NOT NULL OR NEW.reason IS NOT NULL
 OR EXISTS(SELECT 1 FROM campaign_schedule_staging WHERE intent_id=NEW.intent_id OR materialization_id=NEW.materialization_id)
 OR NOT EXISTS(SELECT 1 FROM campaign_schedule_intents i JOIN campaign_revisions r ON r.id=i.revision AND r.tenant=i.tenant AND r.campaign=i.campaign JOIN campaign_approvals a ON a.revision=r.id AND a.tenant=r.tenant AND a.campaign=r.campaign
 WHERE i.id=NEW.intent_id AND i.tenant=NEW.tenant AND i.campaign=NEW.campaign AND i.revision=NEW.revision AND i.actor=NEW.actor
 AND r.invalidated_at IS NULL AND a.invalidated_at IS NULL AND json_array_length(r.payload,'$.audience.eligible')=NEW.total
 AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit x WHERE x.intent_id=i.id AND x.action='cancel'))
 BEGIN SELECT RAISE(ABORT,'Preparação indisponível'); END;
CREATE TRIGGER campaign_schedule_staging_update_guard BEFORE UPDATE ON campaign_schedule_staging
 WHEN OLD.state!='building' OR NEW.state NOT IN ('building','published','blocked') OR
 NEW.intent_id IS NOT OLD.intent_id OR NEW.materialization_id IS NOT OLD.materialization_id OR NEW.tenant IS NOT OLD.tenant OR NEW.campaign IS NOT OLD.campaign OR NEW.revision IS NOT OLD.revision OR NEW.authority_generation IS NOT OLD.authority_generation OR NEW.actor IS NOT OLD.actor OR NEW.total IS NOT OLD.total OR NEW.created_at IS NOT OLD.created_at OR NEW.staged_count<OLD.staged_count OR NEW.staged_count>OLD.staged_count+256 OR (OLD.cursor IS NOT NULL AND (NEW.cursor IS NULL OR CAST(NEW.cursor AS BLOB)<CAST(OLD.cursor AS BLOB)))
 OR (NEW.state='published' AND (NEW.staged_count!=NEW.total OR NEW.reason IS NOT NULL))
 BEGIN SELECT RAISE(ABORT,'Preparação imutável'); END;
CREATE TRIGGER campaign_schedule_staging_no_delete BEFORE DELETE ON campaign_schedule_staging BEGIN SELECT RAISE(ABORT,'Preparação imutável'); END;
CREATE TRIGGER campaign_schedule_staged_binding_guard BEFORE INSERT ON campaign_schedule_staged_jobs
 WHEN EXISTS(SELECT 1 FROM campaign_schedule_staged_jobs WHERE job=NEW.job OR (intent_id=NEW.intent_id AND contact=NEW.contact)) OR EXISTS(SELECT 1 FROM jobs WHERE id=NEW.job)
 OR NOT EXISTS(SELECT 1 FROM campaign_schedule_staging h JOIN campaign_revision_members m ON m.revision=h.revision AND m.contact=NEW.contact JOIN contacts c ON c.id=m.contact AND c.tenant=h.tenant AND c.email=m.email JOIN intake_subscription_epochs e ON e.tenant=c.tenant AND e.contact=c.id AND e.epoch_id=NEW.epoch_id AND e.purpose_id=NEW.purpose_id AND e.current=1 WHERE h.intent_id=NEW.intent_id AND h.tenant=NEW.tenant AND h.state='building' AND c.status='subscribed' AND c.consent=1 AND NOT EXISTS(SELECT 1 FROM suppressions s WHERE s.tenant=c.tenant AND s.email=c.email COLLATE NOCASE))
 BEGIN SELECT RAISE(ABORT,'Destinatário preparado indisponível'); END;
CREATE TRIGGER campaign_schedule_staged_binding_no_update BEFORE UPDATE ON campaign_schedule_staged_jobs BEGIN SELECT RAISE(ABORT,'Vínculo preparado imutável'); END;
CREATE TRIGGER campaign_schedule_staged_binding_no_delete BEFORE DELETE ON campaign_schedule_staged_jobs BEGIN SELECT RAISE(ABORT,'Vínculo preparado imutável'); END;
CREATE TRIGGER campaign_schedule_staged_job_insert BEFORE INSERT ON jobs WHEN NEW.status='staged' AND NOT EXISTS(
 SELECT 1 FROM campaign_schedule_staged_jobs b JOIN campaign_schedule_staging h ON h.intent_id=b.intent_id JOIN campaign_schedule_intents i ON i.id=h.intent_id JOIN campaign_revision_members m ON m.revision=h.revision AND m.contact=b.contact
 WHERE b.job=NEW.id AND b.tenant=NEW.tenant AND b.contact=NEW.contact AND h.tenant=NEW.tenant AND h.campaign=NEW.campaign AND h.state='building' AND i.mode=NEW.mode AND m.email=NEW.email
 ) BEGIN SELECT RAISE(ABORT,'Job preparado indisponível'); END;
CREATE TRIGGER campaign_schedule_staged_job_claim BEFORE UPDATE OF status ON jobs
 WHEN NEW.status IN ('processing','accepted') AND EXISTS(SELECT 1 FROM campaign_schedule_staged_jobs WHERE job=OLD.id)
 AND NOT EXISTS(SELECT 1 FROM campaign_schedule_staged_jobs b JOIN campaign_schedule_staging h ON h.intent_id=b.intent_id WHERE b.job=OLD.id AND b.tenant=OLD.tenant AND b.contact=OLD.contact AND h.tenant=OLD.tenant AND h.campaign=OLD.campaign AND h.state='published' AND EXISTS(SELECT 1 FROM campaign_schedule_materializations m WHERE m.intent_id=h.intent_id AND m.tenant=h.tenant AND m.campaign=h.campaign AND m.revision=h.revision AND m.job_count=h.total) AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit a WHERE a.intent_id=h.intent_id AND a.action='cancel'))
 BEGIN SELECT RAISE(ABORT,'Fila ainda não publicada'); END;
DROP TRIGGER intake_job_consent_insert_guard;
CREATE TRIGGER intake_job_consent_insert_guard BEFORE INSERT ON intake_job_consent WHEN NOT EXISTS(
 SELECT 1 FROM jobs j JOIN contacts c ON c.tenant=j.tenant AND c.id=j.contact AND c.email=j.email JOIN intake_subscription_epochs e ON e.tenant=j.tenant AND e.contact=j.contact AND e.epoch_id=NEW.epoch_id AND e.purpose_id=NEW.purpose_id AND e.current=1
 WHERE j.id=NEW.job AND j.tenant=NEW.tenant AND j.contact=NEW.contact AND j.mode IN ('smtp','ses') AND c.status='subscribed' AND c.consent=1
 AND (j.status='queued' OR (j.status='staged' AND EXISTS(SELECT 1 FROM campaign_schedule_staged_jobs b JOIN campaign_schedule_staging h ON h.intent_id=b.intent_id WHERE b.job=j.id AND b.tenant=j.tenant AND b.contact=j.contact AND b.epoch_id=NEW.epoch_id AND b.purpose_id=NEW.purpose_id AND h.state='building')))
 AND NOT EXISTS(SELECT 1 FROM suppressions s WHERE s.tenant=j.tenant AND s.email=j.email COLLATE NOCASE)
 ) BEGIN SELECT RAISE(ABORT,'Vínculo indisponível'); END;
`;
