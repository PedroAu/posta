// Installed only by the contained, versioned migration; no runtime DDL.
export const CAMPAIGN_QUEUE_CONTROLS_SQL=`
CREATE TABLE campaign_queue_control_state(
 tenant TEXT NOT NULL,campaign TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>=0 AND version<=9007199254740991),
 status TEXT,PRIMARY KEY(tenant,campaign)
);
CREATE TABLE campaign_queue_control_operations(
 operation_id TEXT PRIMARY KEY NOT NULL,tenant TEXT NOT NULL,actor TEXT NOT NULL,campaign TEXT NOT NULL,
 action TEXT NOT NULL CHECK(action IN ('pause','resume','cancel')),fingerprint TEXT NOT NULL,
 version INTEGER NOT NULL,base_digest TEXT NOT NULL,result_fields TEXT NOT NULL,result_keys TEXT NOT NULL,
 result_digest TEXT NOT NULL,result_bytes INTEGER NOT NULL,created_at TEXT NOT NULL,
 cleanup_count INTEGER NOT NULL DEFAULT 0,cleanup_done INTEGER NOT NULL DEFAULT 0 CHECK(cleanup_done IN(0,1))
);
INSERT INTO campaign_queue_control_state(tenant,campaign,version,status)
 SELECT e.tenant,e.id,0,CASE WHEN r.campaign IS NOT NULL THEN r.status ELSE json_extract(e.data,'$.status') END
 FROM entities e LEFT JOIN campaign_runtime_status r ON r.tenant=e.tenant AND r.campaign=e.id WHERE e.kind='campaigns';
CREATE TRIGGER campaign_queue_state_entity_insert AFTER INSERT ON entities WHEN NEW.kind='campaigns'
 BEGIN INSERT INTO campaign_queue_control_state VALUES(NEW.tenant,NEW.id,0,json_extract(NEW.data,'$.status'))
 ON CONFLICT(tenant,campaign) DO UPDATE SET version=version+1,status=excluded.status; END;
CREATE TRIGGER campaign_queue_state_entity_update AFTER UPDATE ON entities WHEN NEW.kind='campaigns'
 BEGIN INSERT INTO campaign_queue_control_state VALUES(NEW.tenant,NEW.id,0,CASE WHEN EXISTS(SELECT 1 FROM campaign_runtime_status WHERE tenant=NEW.tenant AND campaign=NEW.id) THEN (SELECT status FROM campaign_runtime_status WHERE tenant=NEW.tenant AND campaign=NEW.id) ELSE json_extract(NEW.data,'$.status') END)
 ON CONFLICT(tenant,campaign) DO UPDATE SET version=version+1,status=excluded.status; END;
CREATE TRIGGER campaign_queue_state_entity_move AFTER UPDATE ON entities
 WHEN OLD.kind='campaigns' AND (NEW.kind IS NOT OLD.kind OR NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id)
 BEGIN UPDATE campaign_queue_control_state SET version=version+1,status='deleted' WHERE tenant=OLD.tenant AND campaign=OLD.id; END;
CREATE TRIGGER campaign_queue_state_entity_delete AFTER DELETE ON entities WHEN OLD.kind='campaigns'
 BEGIN UPDATE campaign_queue_control_state SET version=version+1,status='deleted' WHERE tenant=OLD.tenant AND campaign=OLD.id; END;
CREATE TRIGGER campaign_queue_state_runtime_insert AFTER INSERT ON campaign_runtime_status
 BEGIN INSERT INTO campaign_queue_control_state VALUES(NEW.tenant,NEW.campaign,0,NEW.status)
 ON CONFLICT(tenant,campaign) DO UPDATE SET version=version+1,status=excluded.status; END;
CREATE TRIGGER campaign_queue_state_runtime_update AFTER UPDATE ON campaign_runtime_status
 BEGIN UPDATE campaign_queue_control_state SET version=version+1,status=NEW.status WHERE tenant=NEW.tenant AND campaign=NEW.campaign; END;
CREATE TRIGGER campaign_queue_state_no_delete BEFORE DELETE ON campaign_queue_control_state BEGIN SELECT RAISE(ABORT,'Versão operacional imutável'); END;
CREATE TRIGGER campaign_queue_operation_no_delete BEFORE DELETE ON campaign_queue_control_operations BEGIN SELECT RAISE(ABORT,'Operação operacional imutável'); END;
CREATE TRIGGER campaign_queue_operation_update BEFORE UPDATE ON campaign_queue_control_operations
 WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.tenant IS NOT OLD.tenant OR NEW.actor IS NOT OLD.actor OR NEW.campaign IS NOT OLD.campaign OR NEW.action IS NOT OLD.action OR NEW.fingerprint IS NOT OLD.fingerprint OR NEW.version IS NOT OLD.version OR NEW.base_digest IS NOT OLD.base_digest OR NEW.result_fields IS NOT OLD.result_fields OR NEW.result_keys IS NOT OLD.result_keys OR NEW.result_digest IS NOT OLD.result_digest OR NEW.result_bytes IS NOT OLD.result_bytes OR NEW.created_at IS NOT OLD.created_at OR NEW.cleanup_count<OLD.cleanup_count OR NEW.cleanup_count>OLD.cleanup_count+128 OR NEW.cleanup_done<OLD.cleanup_done OR OLD.action!='cancel'
 BEGIN SELECT RAISE(ABORT,'Resultado operacional imutável'); END;
CREATE TRIGGER campaign_queue_claim_marker BEFORE UPDATE OF status ON jobs
 WHEN NEW.status='processing' AND OLD.status IN('queued','staged') AND NOT EXISTS(SELECT 1 FROM campaign_queue_control_state WHERE tenant=NEW.tenant AND campaign=NEW.campaign AND status='queued')
 BEGIN SELECT RAISE(ABORT,'Campanha não disponível para claim'); END;
DROP VIEW posta_visible_jobs;
CREATE VIEW posta_visible_jobs AS
 SELECT j.id,j.tenant,j.campaign,j.contact,j.email,
 CASE WHEN j.status IN('queued','staged') AND EXISTS(SELECT 1 FROM campaign_queue_control_state q WHERE q.tenant=j.tenant AND q.campaign=j.campaign AND q.status='cancelled') THEN 'cancelled' WHEN j.status='staged' THEN 'queued' ELSE j.status END AS status,
 j.mode,j.html,j.subject,j.sender,j.reply_to,j.token,j.provider_id,j.error,j.created
 FROM jobs j LEFT JOIN campaign_schedule_staged_jobs b ON b.job=j.id
 LEFT JOIN campaign_schedule_staging h ON h.intent_id=b.intent_id
 WHERE (b.job IS NULL AND j.status!='staged') OR (b.tenant=j.tenant AND b.contact=j.contact AND h.tenant=j.tenant AND h.campaign=j.campaign AND h.state='published' AND EXISTS(SELECT 1 FROM campaign_schedule_materializations m WHERE m.intent_id=h.intent_id AND m.tenant=h.tenant AND m.campaign=h.campaign AND m.revision=h.revision AND m.job_count=h.total) AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit a WHERE a.intent_id=h.intent_id AND a.action='cancel'));
`;
