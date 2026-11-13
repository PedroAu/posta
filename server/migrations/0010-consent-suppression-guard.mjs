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
import prior, { SUPPRESSION_LOOKUP_SQL } from '../migrations/0009-suppression-lookup.mjs';

export const CONSENT_SUPPRESSION_GUARD_SQL = `CREATE TRIGGER intake_job_consent_suppression_nocase BEFORE INSERT ON intake_job_consent
WHEN EXISTS(SELECT 1 FROM jobs j JOIN suppressions s ON s.tenant=j.tenant AND s.email=j.email COLLATE NOCASE
  WHERE j.id=NEW.job AND j.tenant=NEW.tenant)
BEGIN SELECT RAISE(ABORT,'Vínculo indisponível'); END;`;

// Compare raw SQLite catalog bytes so NUL/invalid UTF-8 cannot be lost through
// driver conversion. The migration ledger is verified separately by the runner.
function catalog(db) {
  const decoder = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true });
  const rows = db.prepare(`SELECT typeof(type) tt,CAST(type AS BLOB) tv,typeof(name) nt,CAST(name AS BLOB) nv,
    typeof(tbl_name) bt,CAST(tbl_name AS BLOB) bv,typeof(sql) st,CAST(sql AS BLOB) sv FROM main.sqlite_schema`).all();
  const read = (type, bytes) => {
    if (type !== 'text' || !(bytes instanceof Uint8Array) || bytes.includes(0)) throw new Error('Catálogo indisponível.');
    const value=decoder.decode(bytes);
    if (value.includes('\uFEFF')) throw new Error('Catálogo indisponível.');
    return value;
  };
  function tokens(sql) {
    const result=[], matcher=/\s+|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z_0-9$]*|\d+(?:\.\d+)?|(?:<=|>=|!=|<>|==|\|\||->>|->)|[(),.;=+*/%<>!-]/gy;
    let offset=0;
    while (offset<sql.length) { matcher.lastIndex=offset; const match=matcher.exec(sql); if(!match) throw new Error('Catálogo indisponível.'); offset=matcher.lastIndex; if(!/^\s+$/.test(match[0])) result.push(/^[A-Za-z_]/.test(match[0]) ? match[0].toUpperCase() : match[0]); }
    if(result.at(-1)===';') result.pop();
    return result;
  }
  return rows.map(row => {
    const type=read(row.tt,row.tv), name=read(row.nt,row.nv), table=read(row.bt,row.bv);
    const sql=row.st==='null' && type==='index' && name.startsWith('sqlite_autoindex_') ? null : tokens(read(row.st,row.sv));
    return {name,table,type,sql};
  }).filter(row => row.name !== 'schema_migrations' && row.table !== 'schema_migrations')
    .sort((a,b) => a.type.localeCompare(b.type,'en') || a.name.localeCompare(b.name,'en'));
}

export default {
  id:'0010', name:'consent-suppression-guard', description:'Impede vínculo de job para endereço suprimido sem distinção de caixa ASCII.', reversible:false,
  preflight(db) { prior.validateSchema(db); },
  up(db) { if (db.isTransaction !== true) throw new Error('Transação obrigatória.'); db.exec(CONSENT_SUPPRESSION_GUARD_SQL); },
  validateSchema(db) {
    const reference = new DatabaseSync(':memory:');
    try {
      reference.exec(CURRENT_SCHEMA_SQL+APPROVAL_SCHEMA_SQL+SNS_IDENTITY_SCHEMA_SQL+MAINTENANCE_ATTRIBUTION_SCHEMA_SQL+CAMPAIGN_SCHEDULE_SCHEMA_SQL+SCHEDULE_OPERATIONS_SCHEMA_SQL+QUEUE_RECONCILIATION_SCHEMA_SQL+CONSENT_LEDGER_SCHEMA_SQL+SUPPRESSION_LOOKUP_SQL+CONSENT_SUPPRESSION_GUARD_SQL);
      if (JSON.stringify(catalog(db)) !== JSON.stringify(catalog(reference))) throw new Error('Schema incompatível com versão 0010.');
    } finally { reference.close(); }
  },
};
