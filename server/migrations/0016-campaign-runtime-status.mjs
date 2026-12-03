// Additive migration. Journalled databases need a separately verified
// transition; catalog membership does not authorize operational migration.
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_SCHEMA_SQL } from '../migrations/0001-current-schema.mjs';
import { APPROVAL_SCHEMA_SQL } from '../migrations/0002-campaign-approval.mjs';
import { SNS_IDENTITY_SCHEMA_SQL } from '../migrations/0003-sns-event-identity.mjs';
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from '../migrations/0004-maintenance-attribution.mjs';
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from '../migrations/0005-campaign-schedule-intents.mjs';
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from '../migrations/0006-schedule-operation-reconciliation.mjs';
import { QUEUE_RECONCILIATION_SCHEMA_SQL } from '../migrations/0007-queue-reconciliation.mjs';
import { CONSENT_LEDGER_SCHEMA_SQL } from '../consent-ledger.mjs';
import { SUPPRESSION_LOOKUP_SQL } from './0009-suppression-lookup.mjs';
import { CONSENT_SUPPRESSION_GUARD_SQL } from './0010-consent-suppression-guard.mjs';
import prior from './0015-operational-auth-fingerprint-key.mjs';
import {CAMPAIGN_RUNTIME_STATUS_SCHEMA_SQL} from '../campaign-runtime-status-schema.mjs';
import {AUTH_SESSION_SCHEMA_SQL,AUTH_FINGERPRINT_SCHEMA_SQL} from '../auth-session-schema.mjs';
import {mainCheckpointMigrationCatalogue as catalog} from '../intake/main-checkpoint-migration-catalogue.mjs';
import {CAMPAIGN_REVISION_COMPACT_SQL,CAMPAIGN_REVISION_VALIDATION_SQL} from '../campaign-revision-compact-schema.mjs';
import { CAMPAIGN_SCHEDULE_STAGING_SQL } from '../campaign-schedule-staging-schema.mjs';
import { CAMPAIGN_QUEUE_COUNTERS_SQL } from '../campaign-queue-counters.mjs';
import { CAMPAIGN_SCHEDULE_VALIDATION_SQL } from '../campaign-schedule-validation-schema.mjs';
import { CAMPAIGN_SCHEDULE_PUBLICATION_SQL } from '../campaign-schedule-publication-schema.mjs';


export default {
  id:'0016', name:'campaign-runtime-status', description:'Estado operacional separado e guardas compactas autenticadas da preparação/publicação.', reversible:false,
  preflight(db) {
    prior.validateSchema(db);
    if(db.prepare('SELECT 1 FROM campaign_schedule_publish_scope LIMIT 1').get())throw new Error('Escopo de publicação requer reconciliação antes da migração.');
  },
  up(db) { if(db.isTransaction!==true) throw new Error('Transação obrigatória.'); db.exec(CAMPAIGN_RUNTIME_STATUS_SCHEMA_SQL); },
  validateSchema(db) {
    const reference=new DatabaseSync(':memory:');
    try {
      reference.exec(CURRENT_SCHEMA_SQL+APPROVAL_SCHEMA_SQL+SNS_IDENTITY_SCHEMA_SQL+MAINTENANCE_ATTRIBUTION_SCHEMA_SQL+CAMPAIGN_SCHEDULE_SCHEMA_SQL+SCHEDULE_OPERATIONS_SCHEMA_SQL+QUEUE_RECONCILIATION_SCHEMA_SQL+CONSENT_LEDGER_SCHEMA_SQL+SUPPRESSION_LOOKUP_SQL+CONSENT_SUPPRESSION_GUARD_SQL+CAMPAIGN_SCHEDULE_STAGING_SQL+CAMPAIGN_QUEUE_COUNTERS_SQL+CAMPAIGN_SCHEDULE_VALIDATION_SQL+CAMPAIGN_SCHEDULE_PUBLICATION_SQL+CAMPAIGN_REVISION_COMPACT_SQL+CAMPAIGN_REVISION_VALIDATION_SQL+AUTH_SESSION_SCHEMA_SQL+AUTH_FINGERPRINT_SCHEMA_SQL+CAMPAIGN_RUNTIME_STATUS_SCHEMA_SQL);
      if(JSON.stringify(catalog(db))!==JSON.stringify(catalog(reference))) throw new Error('Schema incompatível com versão 0016.');
    } finally {reference.close();}
  },
};
