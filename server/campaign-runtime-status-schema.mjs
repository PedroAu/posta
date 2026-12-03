// Migration 0016. The historical guards below remain byte-for-byte predicates
// in lazy CASE branches. Only a private, transient checkpoint scope can select
// the compact branch; persisted compact rows alone never grant publication.
import {CAMPAIGN_SCHEDULE_SCHEMA_SQL} from './migrations/0005-campaign-schedule-intents.mjs';
import {APPROVAL_SCHEMA_SQL} from './migrations/0002-campaign-approval.mjs';
import {CAMPAIGN_SCHEDULE_STAGING_SQL} from './campaign-schedule-staging-schema.mjs';
import {CAMPAIGN_SCHEDULE_PUBLICATION_SQL} from './campaign-schedule-publication-schema.mjs';
import {CAMPAIGN_REVISION_VALIDATION_SQL} from './campaign-revision-compact-schema.mjs';
function replaceGuard(source,name,select,condition){
 const start=source.indexOf(`CREATE TRIGGER ${name} `),end=source.indexOf('END;',start);
 if(start<0||end<0)throw new Error('Guarda histórica indisponível.');
 const trigger=source.slice(start,end+4),when=trigger.indexOf('WHEN '),body=trigger.indexOf('BEGIN ',when);
 if(when<0||body<0)throw new Error('Predicado histórico indisponível.');
 return `DROP TRIGGER ${name};\n${trigger.slice(0,when)}WHEN CASE WHEN ${select} THEN (${condition}) ELSE (${trigger.slice(when+5,body).trim()}) END\n${trigger.slice(body)}\n`;
}
const scope='EXISTS(SELECT 1 FROM campaign_schedule_stage_scope WHERE singleton=1)';
const compactJoin=`JOIN campaign_revision_compact c ON c.revision=s.revision AND c.tenant=s.tenant AND c.campaign=s.campaign
 JOIN campaign_revision_compact_state cs ON cs.revision=c.revision AND cs.tenant=c.tenant AND cs.campaign=c.campaign AND cs.approval_id=c.approval_id
 JOIN campaign_revision_validation_active a ON a.revision=c.revision AND a.validation_id=s.validation_id
 JOIN campaign_revision_validations v ON v.id=a.validation_id AND v.revision=c.revision AND v.projection_sha256=c.projection_sha256 AND v.dependency_roots=s.dependency_roots
 JOIN campaign_revision_validation_pages p ON p.validation_id=v.id AND p.position=a.position AND p.complete=1 AND p.validated_count=v.eligible_count AND p.next_cursor IS NULL`;
const staging=replaceGuard(CAMPAIGN_SCHEDULE_STAGING_SQL,'campaign_schedule_staging_insert_guard',scope,`
 NEW.state!='building' OR NEW.staged_count!=0 OR NEW.cursor IS NOT NULL OR NEW.reason IS NOT NULL
 OR EXISTS(SELECT 1 FROM campaign_schedule_staging WHERE intent_id=NEW.intent_id OR materialization_id=NEW.materialization_id)
 OR NOT EXISTS(SELECT 1 FROM campaign_schedule_stage_scope s ${compactJoin}
 JOIN campaign_schedule_intents i ON i.id=s.intent_id AND i.tenant=s.tenant AND i.campaign=s.campaign AND i.revision=s.revision
 WHERE s.singleton=1 AND s.phase='initial' AND s.intent_id=NEW.intent_id AND s.materialization_id=NEW.materialization_id AND s.tenant=NEW.tenant AND s.campaign=NEW.campaign AND s.revision=NEW.revision AND i.actor=NEW.actor
 AND c.invalidated_at IS NULL AND cs.invalidated_at IS NULL AND cs.campaign_status='draft' AND v.eligible_count=NEW.total AND json_extract(c.projection_json,'$.eligibleCount')=NEW.total
 AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit x WHERE x.intent_id=i.id AND x.action='cancel'))`);
const membershipLegacy=/CREATE TRIGGER approval_job_membership BEFORE INSERT ON campaign_job_approvals BEGIN\s+SELECT CASE WHEN ([\s\S]+?)\s+THEN RAISE\(ABORT,'Job fora do público aprovado'\) END;\s*END;/.exec(APPROVAL_SCHEMA_SQL)?.[1];
if(!membershipLegacy)throw new Error('Guarda histórica de aprovação indisponível.');
const membership=replaceGuard(`CREATE TRIGGER approval_job_membership BEFORE INSERT ON campaign_job_approvals WHEN ${membershipLegacy} BEGIN SELECT RAISE(ABORT,'Job fora do público aprovado'); END;`,'approval_job_membership',scope,`
 NOT EXISTS(SELECT 1 FROM campaign_schedule_stage_scope s ${compactJoin}
 JOIN campaign_schedule_staging h ON h.intent_id=s.intent_id AND h.materialization_id=s.materialization_id AND h.tenant=s.tenant AND h.campaign=s.campaign AND h.revision=s.revision
 JOIN campaign_schedule_staged_jobs b ON b.intent_id=h.intent_id AND b.tenant=h.tenant
 JOIN jobs j ON j.id=b.job AND j.tenant=b.tenant AND j.contact=b.contact AND j.campaign=h.campaign
 JOIN campaign_revision_members m ON m.revision=c.revision AND m.contact=j.contact AND m.email=j.email
 WHERE s.singleton=1 AND j.id=NEW.job AND j.tenant=NEW.tenant AND j.campaign=NEW.campaign AND c.revision=NEW.revision AND h.state='building' AND j.status='staged'
 AND c.invalidated_at IS NULL AND cs.invalidated_at IS NULL AND cs.campaign_status='draft'
 AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit x WHERE x.intent_id=h.intent_id AND x.action='cancel'))`);
const runtimeSelect='EXISTS(SELECT 1 FROM campaign_runtime_status WHERE tenant=NEW.tenant AND campaign=NEW.campaign)';
const intentGuard=replaceGuard(CAMPAIGN_SCHEDULE_SCHEMA_SQL,'campaign_schedule_intents_scope',runtimeSelect,'1');
const stateGuard=replaceGuard(CAMPAIGN_REVISION_VALIDATION_SQL,'compact_state_update_guard',runtimeSelect,`
 NEW.revision IS NOT OLD.revision OR NEW.tenant IS NOT OLD.tenant OR NEW.campaign IS NOT OLD.campaign OR NEW.approval_id IS NOT OLD.approval_id
 OR NOT EXISTS(SELECT 1 FROM campaign_revision_compact c JOIN campaign_runtime_status r ON r.tenant=c.tenant AND r.campaign=c.campaign WHERE c.revision=NEW.revision AND NEW.invalidated_at IS c.invalidated_at AND NEW.invalidation_reason IS c.invalidation_reason AND (c.invalidated_at IS NOT NULL OR NEW.campaign_status IS r.status))`);
const publishedCounters=`SELECT 1 FROM campaign_schedule_validations v JOIN campaign_schedule_publish_scope s ON s.singleton=1 AND s.intent_id=v.intent_id AND s.materialization_id=v.materialization_id AND s.dependency_roots=v.dependency_roots
 JOIN campaign_schedule_staging h ON h.intent_id=v.intent_id AND h.materialization_id=v.materialization_id
 JOIN campaign_queue_intent_counts c ON c.intent_id=v.intent_id
 JOIN campaign_queue_campaign_counts q ON q.tenant=v.tenant AND q.campaign=v.campaign AND q.mode=NEW.mode
 JOIN campaign_schedule_intents i ON i.id=v.intent_id AND i.tenant=v.tenant AND i.campaign=v.campaign AND i.revision=v.revision AND i.mode=NEW.mode
 JOIN campaign_runtime_status r ON r.tenant=v.tenant AND r.campaign=v.campaign AND r.revision=v.revision AND r.materialization_id=v.materialization_id AND r.authority_generation=h.authority_generation
 WHERE v.intent_id=NEW.intent_id AND v.tenant=NEW.tenant AND v.campaign=NEW.campaign AND v.revision=NEW.revision AND v.state='active'
 AND h.state='published' AND h.authority_generation=v.authority_generation AND h.staged_count=h.total AND v.eligible_count=h.total AND v.validated_count=h.total
 AND c.total=h.total AND c.matching_mode=h.total AND c.fully_bound=h.total AND c.staged=h.total AND q.total=h.total AND q.staged=h.total AND NEW.job_count=h.total
 AND r.status='queued' AND r.approval_revision=i.revision AND r.send_mode=i.mode AND length(s.global_root)=64 AND length(s.nonce)=36
 AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit x WHERE x.intent_id=i.id AND x.action='cancel')`;
const publication=replaceGuard(CAMPAIGN_SCHEDULE_PUBLICATION_SQL,'campaign_schedule_materialization_v2_scope',runtimeSelect,`
 EXISTS(SELECT 1 FROM campaign_schedule_materializations WHERE intent_id=NEW.intent_id) OR NOT EXISTS(${publishedCounters})`);
export const CAMPAIGN_RUNTIME_STATUS_SCHEMA_SQL=`
CREATE TABLE campaign_schedule_stage_scope(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),intent_id TEXT NOT NULL,materialization_id TEXT NOT NULL,tenant TEXT NOT NULL,campaign TEXT NOT NULL,revision TEXT NOT NULL,
 phase TEXT NOT NULL CHECK(phase IN('initial','batch')),global_root TEXT NOT NULL CHECK(length(global_root)=64),dependency_roots TEXT NOT NULL CHECK(json_valid(dependency_roots)),validation_id TEXT NOT NULL,nonce TEXT NOT NULL CHECK(length(nonce)=36)
);
CREATE TRIGGER campaign_schedule_stage_scope_no_update BEFORE UPDATE ON campaign_schedule_stage_scope BEGIN SELECT RAISE(ABORT,'Escopo de preparação imutável'); END;
CREATE TABLE campaign_runtime_status(
 tenant TEXT NOT NULL,campaign TEXT NOT NULL,revision TEXT NOT NULL,materialization_id TEXT NOT NULL UNIQUE,authority_generation TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>=0),
 status TEXT NOT NULL CHECK(status IN('queued','paused','cancelled','sent','failed','suppressed')),scheduled_at TEXT CHECK(scheduled_at IS NULL),send_mode TEXT NOT NULL CHECK(send_mode IN('ses','smtp')),approval_revision TEXT NOT NULL,
 base_version_hash TEXT NOT NULL CHECK(length(base_version_hash)=64),overrides_json TEXT NOT NULL CHECK(json_valid(overrides_json) AND json_type(overrides_json)='object'),updated_at TEXT NOT NULL,
 PRIMARY KEY(tenant,campaign),FOREIGN KEY(revision) REFERENCES campaign_revision_compact(revision)
);
CREATE TRIGGER campaign_runtime_insert_guard BEFORE INSERT ON campaign_runtime_status WHEN
 EXISTS(SELECT 1 FROM campaign_runtime_status WHERE campaign=NEW.campaign OR materialization_id=NEW.materialization_id)
 OR NEW.status!='queued' OR NEW.version!=0 OR NEW.overrides_json!='{}' OR NEW.approval_revision!=NEW.revision
 OR NOT EXISTS(SELECT 1 FROM campaign_schedule_publish_scope s JOIN campaign_schedule_staging h ON h.intent_id=s.intent_id AND h.materialization_id=s.materialization_id
 JOIN campaign_schedule_validations v ON v.intent_id=h.intent_id AND v.materialization_id=h.materialization_id AND v.dependency_roots=s.dependency_roots
 JOIN campaign_schedule_intents i ON i.id=h.intent_id AND i.tenant=h.tenant AND i.campaign=h.campaign AND i.revision=h.revision
 JOIN campaign_revision_compact c ON c.revision=h.revision AND c.tenant=h.tenant AND c.campaign=h.campaign
 JOIN campaign_revision_compact_state cs ON cs.revision=c.revision AND cs.tenant=c.tenant AND cs.campaign=c.campaign AND cs.approval_id=c.approval_id
 JOIN campaign_revision_validation_active a ON a.revision=c.revision
 JOIN campaign_revision_validations cv ON cv.id=a.validation_id AND cv.revision=c.revision AND cv.projection_sha256=c.projection_sha256 AND cv.dependency_roots=s.dependency_roots
 JOIN campaign_revision_validation_pages p ON p.validation_id=cv.id AND p.position=a.position AND p.complete=1 AND p.validated_count=cv.eligible_count
 WHERE s.singleton=1 AND h.tenant=NEW.tenant AND h.campaign=NEW.campaign AND h.revision=NEW.revision AND h.materialization_id=NEW.materialization_id AND h.authority_generation=NEW.authority_generation AND h.state='published' AND h.staged_count=h.total
 AND v.state='active' AND v.validated_count=h.total AND v.eligible_count=h.total AND i.mode=NEW.send_mode AND c.invalidated_at IS NULL AND cs.invalidated_at IS NULL AND cs.campaign_status='draft'
 AND NEW.base_version_hash=json_extract(c.projection_json,'$.versionHash') AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit x WHERE x.intent_id=i.id AND x.action='cancel'))
 BEGIN SELECT RAISE(ABORT,'Publicação compacta indisponível'); END;
CREATE TRIGGER campaign_runtime_update_guard BEFORE UPDATE ON campaign_runtime_status WHEN
 NEW.tenant IS NOT OLD.tenant OR NEW.campaign IS NOT OLD.campaign OR NEW.revision IS NOT OLD.revision OR NEW.materialization_id IS NOT OLD.materialization_id OR NEW.authority_generation IS NOT OLD.authority_generation OR NEW.version!=OLD.version+1 OR NEW.send_mode IS NOT OLD.send_mode OR NEW.approval_revision IS NOT OLD.approval_revision OR NEW.base_version_hash IS NOT OLD.base_version_hash
 OR (OLD.status IN('cancelled','sent','failed','suppressed') AND NEW.status!=OLD.status)
 OR EXISTS(SELECT 1 FROM json_each(NEW.overrides_json) WHERE key NOT IN('queueRevision','queueUpdatedAt','queueUpdatedBy','pauseReason','error','sentAt'))
 OR NOT EXISTS(SELECT 1 FROM campaign_schedule_staging h JOIN campaign_schedule_materializations m ON m.intent_id=h.intent_id WHERE h.materialization_id=OLD.materialization_id AND h.tenant=OLD.tenant AND h.campaign=OLD.campaign AND h.revision=OLD.revision AND h.state='published' AND m.tenant=h.tenant AND m.campaign=h.campaign AND m.revision=h.revision AND m.job_count=h.total)
 BEGIN SELECT RAISE(ABORT,'Estado operacional imutável'); END;
CREATE TRIGGER campaign_runtime_no_delete BEFORE DELETE ON campaign_runtime_status BEGIN SELECT RAISE(ABORT,'Histórico operacional persistente'); END;
CREATE TRIGGER campaign_runtime_entity_insert BEFORE INSERT ON entities WHEN EXISTS(SELECT 1 FROM campaign_runtime_status WHERE campaign=NEW.id) BEGIN SELECT RAISE(ABORT,'Duplique a campanha publicada para editar'); END;
CREATE TRIGGER campaign_runtime_entity_update BEFORE UPDATE ON entities WHEN EXISTS(SELECT 1 FROM campaign_runtime_status WHERE campaign=OLD.id OR campaign=NEW.id) BEGIN SELECT RAISE(ABORT,'Duplique a campanha publicada para editar'); END;
CREATE TRIGGER campaign_runtime_entity_delete BEFORE DELETE ON entities WHEN EXISTS(SELECT 1 FROM campaign_runtime_status WHERE campaign=OLD.id) BEGIN SELECT RAISE(ABORT,'Histórico operacional persistente'); END;
${stateGuard}
${intentGuard}
CREATE TRIGGER campaign_runtime_compact_insert AFTER INSERT ON campaign_runtime_status BEGIN UPDATE campaign_revision_compact_state SET campaign_status=NEW.status WHERE tenant=NEW.tenant AND campaign=NEW.campaign AND invalidated_at IS NULL; END;
CREATE TRIGGER campaign_runtime_compact_update AFTER UPDATE OF status ON campaign_runtime_status BEGIN UPDATE campaign_revision_compact_state SET campaign_status=NEW.status WHERE tenant=NEW.tenant AND campaign=NEW.campaign AND invalidated_at IS NULL; END;
${staging}
${membership}
${publication}
`;
