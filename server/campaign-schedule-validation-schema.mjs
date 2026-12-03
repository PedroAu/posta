// Applied only by the explicit additive migration, before installing V2 capture.
// These rows record checked baselines; their JSON never grants authority by
// itself. Runtime reads require the authenticated primary leaf/current root.
export const CAMPAIGN_SCHEDULE_VALIDATION_SQL = `
CREATE TABLE campaign_schedule_validations(
 intent_id TEXT PRIMARY KEY NOT NULL,
 tenant TEXT NOT NULL,campaign TEXT NOT NULL,revision TEXT NOT NULL,
 materialization_id TEXT NOT NULL,authority_generation TEXT NOT NULL,
 dependency_roots TEXT NOT NULL CHECK(json_valid(dependency_roots)),
 content_json TEXT NOT NULL CHECK(json_valid(content_json)),
 settings_json TEXT NOT NULL CHECK(json_valid(settings_json)),
 purpose_id TEXT NOT NULL,window_start TEXT NOT NULL,window_end TEXT NOT NULL,
 eligible_count INTEGER NOT NULL CHECK(eligible_count>0),
 round INTEGER NOT NULL CHECK(round>=0),
 state TEXT NOT NULL CHECK(state IN ('validating','active')),
 target_count INTEGER NOT NULL CHECK(target_count>=0 AND target_count<=eligible_count),
 validated_count INTEGER NOT NULL CHECK(validated_count>=0 AND validated_count<=target_count),
 cursor TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 FOREIGN KEY(intent_id) REFERENCES campaign_schedule_staging(intent_id)
);
CREATE TRIGGER campaign_schedule_validation_insert BEFORE INSERT ON campaign_schedule_validations
 WHEN EXISTS(SELECT 1 FROM campaign_schedule_validations WHERE intent_id=NEW.intent_id)
 OR NEW.round!=0 OR NEW.state!='validating' OR NEW.validated_count!=0 OR NEW.cursor IS NOT NULL
 OR NOT EXISTS(SELECT 1 FROM campaign_schedule_staging h WHERE h.intent_id=NEW.intent_id AND h.tenant=NEW.tenant AND h.campaign=NEW.campaign AND h.revision=NEW.revision AND h.materialization_id=NEW.materialization_id AND h.authority_generation=NEW.authority_generation AND h.state='building' AND h.total=NEW.eligible_count AND h.staged_count=NEW.target_count)
 BEGIN SELECT RAISE(ABORT,'Validação preparada indisponível'); END;
CREATE TRIGGER campaign_schedule_validation_update BEFORE UPDATE ON campaign_schedule_validations
 WHEN NEW.intent_id IS NOT OLD.intent_id OR NEW.tenant IS NOT OLD.tenant OR NEW.campaign IS NOT OLD.campaign OR NEW.revision IS NOT OLD.revision OR NEW.materialization_id IS NOT OLD.materialization_id OR NEW.authority_generation IS NOT OLD.authority_generation
 OR NEW.content_json IS NOT OLD.content_json OR NEW.settings_json IS NOT OLD.settings_json OR NEW.purpose_id IS NOT OLD.purpose_id OR NEW.window_start IS NOT OLD.window_start OR NEW.window_end IS NOT OLD.window_end OR NEW.eligible_count IS NOT OLD.eligible_count OR NEW.created_at IS NOT OLD.created_at
 OR NOT EXISTS(SELECT 1 FROM campaign_schedule_staging h WHERE h.intent_id=NEW.intent_id AND h.state='building')
 OR NOT (
  (NEW.round=OLD.round AND NEW.dependency_roots IS OLD.dependency_roots AND NEW.validated_count>=OLD.validated_count AND NEW.validated_count<=OLD.validated_count+128 AND ((OLD.state='validating' AND NEW.target_count=OLD.target_count AND (NEW.state='validating' OR NEW.validated_count=NEW.target_count)) OR (OLD.state='active' AND NEW.state='active' AND NEW.target_count=(SELECT staged_count FROM campaign_schedule_staging WHERE intent_id=NEW.intent_id) AND NEW.validated_count=NEW.target_count)))
  OR (NEW.round=OLD.round+1 AND NEW.state='validating' AND NEW.validated_count=0 AND NEW.cursor IS NULL AND NEW.target_count=(SELECT staged_count FROM campaign_schedule_staging WHERE intent_id=NEW.intent_id))
 ) BEGIN SELECT RAISE(ABORT,'Validação preparada imutável'); END;
CREATE TRIGGER campaign_schedule_validation_delete BEFORE DELETE ON campaign_schedule_validations BEGIN SELECT RAISE(ABORT,'Validação preparada imutável'); END;
CREATE INDEX campaign_schedule_validation_scope ON campaign_schedule_validations(tenant,intent_id);
CREATE TABLE campaign_schedule_publish_scope(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),intent_id TEXT NOT NULL,
 materialization_id TEXT NOT NULL,global_root TEXT NOT NULL,dependency_roots TEXT NOT NULL,nonce TEXT NOT NULL
);
CREATE TRIGGER campaign_schedule_publish_scope_no_update BEFORE UPDATE ON campaign_schedule_publish_scope BEGIN SELECT RAISE(ABORT,'Escopo de publicação imutável'); END;

`;
