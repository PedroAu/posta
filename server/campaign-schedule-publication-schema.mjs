import { CONSENT_LEDGER_SCHEMA_SQL } from './consent-ledger.mjs';
// Preserve the complete historical guard for legacy publications. CASE makes
// the expensive historical branch lazy; V2 requires its transient private
// scope and root-covered counters instead of caller-provided recipient counts.
const prior=/CREATE TRIGGER campaign_schedule_materialization_scope BEFORE INSERT ON campaign_schedule_materializations WHEN ([^\n]+) BEGIN SELECT RAISE\(ABORT,'Materialização inválida'\); END;/.exec(CONSENT_LEDGER_SCHEMA_SQL)?.[1];
const split=prior?.indexOf(' OR NEW.job_count!=');
if(!prior || split<0)throw new Error('Contrato histórico de materialização indisponível.');
const common=prior.slice(0,split);
export const CAMPAIGN_SCHEDULE_PUBLICATION_SQL=`
DROP TRIGGER campaign_schedule_materialization_scope;
CREATE TRIGGER campaign_schedule_materialization_scope BEFORE INSERT ON campaign_schedule_materializations
 WHEN CASE WHEN EXISTS(SELECT 1 FROM campaign_schedule_validations WHERE intent_id=NEW.intent_id) THEN 0 ELSE (${prior}) END
 BEGIN SELECT RAISE(ABORT,'Materialização inválida'); END;
CREATE TRIGGER campaign_schedule_materialization_v2_scope BEFORE INSERT ON campaign_schedule_materializations
 WHEN EXISTS(SELECT 1 FROM campaign_schedule_validations WHERE intent_id=NEW.intent_id) AND ((${common}) OR NOT EXISTS(
  SELECT 1 FROM campaign_schedule_validations v JOIN campaign_schedule_publish_scope s ON s.singleton=1 AND s.intent_id=v.intent_id AND s.materialization_id=v.materialization_id AND s.dependency_roots=v.dependency_roots
  JOIN campaign_schedule_staging h ON h.intent_id=v.intent_id AND h.materialization_id=v.materialization_id
  JOIN campaign_queue_intent_counts c ON c.intent_id=v.intent_id
  JOIN campaign_queue_campaign_counts q ON q.tenant=v.tenant AND q.campaign=v.campaign AND q.mode=NEW.mode
  WHERE v.intent_id=NEW.intent_id AND v.tenant=NEW.tenant AND v.campaign=NEW.campaign AND v.revision=NEW.revision AND v.state='active'
   AND h.state='published' AND h.authority_generation=v.authority_generation AND h.staged_count=h.total AND v.eligible_count=h.total AND v.validated_count=h.total
   AND c.total=h.total AND c.matching_mode=h.total AND c.fully_bound=h.total AND c.staged=h.total AND q.total=h.total AND q.staged=h.total
   AND NEW.job_count=h.total AND length(s.global_root)=64 AND length(s.nonce)=36
 )) BEGIN SELECT RAISE(ABORT,'Publicação autenticada indisponível'); END;
`;
