// Experimental, read-only preflight for a future journalled 0008 -> 0009
// transition. It does not authenticate the journal, acquire a host fence,
// create a backup, mutate the database, or authorize migration/production.
// The supplied migration catalogue is trusted caller input, not an attestation.
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_SCHEMA_SQL } from '../migrations/0001-current-schema.mjs';
import { APPROVAL_SCHEMA_SQL } from '../migrations/0002-campaign-approval.mjs';
import { SNS_IDENTITY_SCHEMA_SQL } from '../migrations/0003-sns-event-identity.mjs';
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from '../migrations/0004-maintenance-attribution.mjs';
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from '../migrations/0005-campaign-schedule-intents.mjs';
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from '../migrations/0006-schedule-operation-reconciliation.mjs';
import { QUEUE_RECONCILIATION_SCHEMA_SQL } from '../migrations/0007-queue-reconciliation.mjs';
import { CONSENT_LEDGER_SCHEMA_SQL } from '../consent-ledger.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from './journal-schema.mjs';
import { SUPPRESSION_LOOKUP_SQL } from '../migrations/0009-suppression-lookup.mjs';
import { CONSENT_SUPPRESSION_GUARD_SQL } from '../migrations/0010-consent-suppression-guard.mjs';
import { readAppliedMigrations, validateMigrationHistory } from '../migrations/runner.mjs';
import { maintenanceStatus } from '../maintenance.mjs';

function tokens(sql) {
  const result = [];
  const matcher = /\s+|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z_0-9$]*|\d+(?:\.\d+)?|(?:<=|>=|!=|<>|==|\|\||->>|->)|[(),.;=+*/%<>!-]/gy;
  let offset = 0;
  while (offset < sql.length) {
    matcher.lastIndex = offset;
    const match = matcher.exec(sql);
    if (!match) throw new Error();
    offset = matcher.lastIndex;
    if (!/^\s+$/.test(match[0])) result.push(/^[A-Za-z_]/.test(match[0]) ? match[0].toUpperCase() : match[0]);
  }
  if (result.at(-1) === ';') result.pop();
  return result;
}

function catalogue(db) {
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const rows = db.prepare(`SELECT typeof(type) t,CAST(type AS BLOB) tb,typeof(name) n,CAST(name AS BLOB) nb,
    typeof(tbl_name) o,CAST(tbl_name AS BLOB) ob,typeof(sql) s,CAST(sql AS BLOB) sb FROM main.sqlite_schema`).all();
  const read = (type, bytes) => {
    if (type !== 'text' || !(bytes instanceof Uint8Array) || bytes.includes(0)) throw new Error();
    const value = decode.decode(bytes);
    if (value.includes('\uFEFF')) throw new Error();
    return value;
  };
  const result = [];
  for (const row of rows) {
    const type = read(row.t,row.tb), name = read(row.n,row.nb), owner = read(row.o,row.ob);
    if (name === 'schema_migrations' || owner === 'schema_migrations') continue;
    const sql = row.s === 'null' && type === 'index' && name.startsWith('sqlite_autoindex_') ? null : tokens(read(row.s,row.sb));
    result.push([type,name,owner,sql]);
  }
  return result.sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b),'en'));
}

function inspect({ db, migrations, env }, postflight, target = '0009') {
  if (process.env.NODE_ENV === 'production') throw new Error('Preflight indisponível.');
  try {
    if (!['0009','0010'].includes(target) || !db || db.isTransaction !== true || !Array.isArray(migrations) || migrations.at(-1)?.id !== target || env?.SEND_ENABLED !== 'false' || env?.TEST_SEND_ENABLED !== 'false') throw new Error();
    if (db.prepare('PRAGMA database_list').all().some(row => !['main','temp'].includes(row.name)) || db.prepare('SELECT 1 FROM temp.sqlite_schema LIMIT 1').get()) throw new Error();
    const applied = readAppliedMigrations(db), history = validateMigrationHistory(migrations, applied);
    const previous = target === '0010' ? '0009' : '0008';
    if (applied.length !== migrations.length - (postflight ? 0 : 1) || applied.at(-1)?.id !== (postflight ? target : previous) || !history.orderValid || history.unknownApplied.length || history.checksumMismatches.length || history.metadataMismatches.length) throw new Error();
    const integrity = db.prepare('PRAGMA main.integrity_check').all();
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok' || db.prepare('PRAGMA main.foreign_key_check').all().length) throw new Error();
    if (maintenanceStatus(db).drained !== true) throw new Error();
    const reference = new DatabaseSync(':memory:');
    try {
      reference.exec(CURRENT_SCHEMA_SQL+APPROVAL_SCHEMA_SQL+SNS_IDENTITY_SCHEMA_SQL+MAINTENANCE_ATTRIBUTION_SCHEMA_SQL+CAMPAIGN_SCHEDULE_SCHEMA_SQL+SCHEDULE_OPERATIONS_SCHEMA_SQL+QUEUE_RECONCILIATION_SCHEMA_SQL+CONSENT_LEDGER_SCHEMA_SQL+((target === '0010' || postflight) ? SUPPRESSION_LOOKUP_SQL : '')+((target === '0010' && postflight) ? CONSENT_SUPPRESSION_GUARD_SQL : '')+FRESHNESS_JOURNAL_SCHEMA.head+';'+FRESHNESS_JOURNAL_SCHEMA.log+';');
      if (JSON.stringify(catalogue(db)) !== JSON.stringify(catalogue(reference))) throw new Error();
    } finally { reference.close(); }
    if (db.isTransaction !== true) throw new Error();
    return Object.freeze({ schemaVersion:postflight ? target : previous, targetVersion:target, structuralChecksPassed:true, journalAuthenticated:false, backupVerified:false, fencingProved:false, migrationAuthorized:false });
  } catch { throw new Error('Preflight indisponível.'); }
}

export function inspectJournalledMigrationPreflight(options) { return inspect(options, false); }
export function inspectJournalledMigrationPostflight(options) { return inspect(options, true); }
export function inspectJournalledCandidate0010Preflight(options) { return inspect(options, false, '0010'); }
export function inspectJournalledCandidate0010Postflight(options) { return inspect(options, true, '0010'); }
