// Experimental building block wired only to the local candidate composition.
// It must not be used for ACK or operational migration. Its candidate checkpoint
// and journal still require independent authority and continuous host fencing.
import { verifyManagedSpoolSchema } from './spool-schema.mjs';
import { initializeManagedSpoolSchema } from './spool-schema.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from './journal-schema.mjs';
import { DatabaseSync } from 'node:sqlite';

const MAX = 9007199254740991;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const TABLE = `CREATE TABLE intake_candidate_receipt_order (
  sequence INTEGER PRIMARY KEY CHECK(sequence>0 AND sequence<=9007199254740991),
  intent_id TEXT NOT NULL UNIQUE REFERENCES intake_spool_intents(id))`;
const INSERT_GUARD = `CREATE TRIGGER intake_candidate_receipt_insert BEFORE INSERT ON intake_candidate_receipt_order
  WHEN NEW.sequence IS NOT (SELECT COALESCE(MAX(sequence),0)+1 FROM intake_candidate_receipt_order)
    OR NOT EXISTS(SELECT 1 FROM intake_spool_intents WHERE id=NEW.intent_id AND state='pending')
  BEGIN SELECT RAISE(ABORT,'Sequência indisponível'); END`;
const UPDATE_GUARD = "CREATE TRIGGER intake_candidate_receipt_update BEFORE UPDATE ON intake_candidate_receipt_order BEGIN SELECT RAISE(ABORT,'Sequência imutável'); END";
const DELETE_GUARD = "CREATE TRIGGER intake_candidate_receipt_delete BEFORE DELETE ON intake_candidate_receipt_order BEGIN SELECT RAISE(ABORT,'Sequência imutável'); END";

function requireTransaction(db) {
  if (!db || db.isTransaction !== true || db.prepare('PRAGMA foreign_keys').get().foreign_keys !== 1) throw new Error('Sequência indisponível.');
}

// Production-safe transition for a fresh managed spool. A nonempty old spool
// has no provable receipt order: never invent it from clocks, UUIDs or rowid.
// Existing stores require a separately reconciled migration.
export function initializeCandidateReceiptOrder(db) {
  requireTransaction(db);
  verifyManagedSpoolSchema(db);
  if (db.prepare('SELECT 1 FROM intake_spool_intents LIMIT 1').get() || db.prepare('SELECT 1 FROM intake_spool_conflicts LIMIT 1').get() || db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('posta_freshness_head','posta_freshness_log') LIMIT 1").get()) throw new Error('Sequência indisponível.');
  db.exec(`${TABLE};${INSERT_GUARD};${UPDATE_GUARD};${DELETE_GUARD};`);
}

// Must be called in the same owned write transaction that inserts the intent.
// The check rejects gaps, unsequenced old records, duplicate IDs and overflow.
export function appendCandidateReceiptOrder(db, intentId) {
  requireTransaction(db);
  if (typeof intentId !== 'string' || !ID.test(intentId)) throw new Error('Sequência indisponível.');
  const row=db.prepare(`SELECT (SELECT COUNT(*) FROM intake_spool_intents) intents,
    (SELECT COUNT(*) FROM intake_candidate_receipt_order) ordered,
    (SELECT COALESCE(MAX(sequence),0) FROM intake_candidate_receipt_order) last,
    (SELECT COUNT(*) FROM intake_spool_intents i WHERE NOT EXISTS(SELECT 1 FROM intake_candidate_receipt_order o WHERE o.intent_id=i.id) AND i.id=?) candidate`).get(intentId);
  if (![row.intents,row.ordered,row.last,row.candidate].every(Number.isSafeInteger) || row.intents !== row.ordered+1 || row.ordered !== row.last || row.last >= MAX || row.candidate !== 1) throw new Error('Sequência indisponível.');
  db.prepare('INSERT INTO intake_candidate_receipt_order(sequence,intent_id) VALUES(?,?)').run(row.last+1,intentId);
}

export function listCandidatePendingInReceiptOrder(db, { installationId, tenantId, limit }) {
  requireTransaction(db);
  if (![installationId,tenantId].every(value=>typeof value==='string' && ID.test(value)) || !Number.isSafeInteger(limit) || limit<1 || limit>100) throw new Error('Sequência indisponível.');
  const state=db.prepare(`SELECT (SELECT COUNT(*) FROM intake_spool_intents) intents,
    (SELECT COUNT(*) FROM intake_candidate_receipt_order) ordered,
    (SELECT COALESCE(MAX(sequence),0) FROM intake_candidate_receipt_order) last,
    (SELECT COUNT(*) FROM intake_candidate_receipt_order o LEFT JOIN intake_spool_intents i ON i.id=o.intent_id WHERE i.id IS NULL) missing`).get();
  if (![state.intents,state.ordered,state.last,state.missing].every(Number.isSafeInteger) || state.intents!==state.ordered || state.ordered!==state.last || state.missing!==0) throw new Error('Sequência indisponível.');
  return db.prepare("SELECT i.id,i.kind,o.sequence FROM intake_candidate_receipt_order o JOIN intake_spool_intents i ON i.id=o.intent_id WHERE i.installation=? AND i.tenant=? AND i.state='pending' ORDER BY o.sequence LIMIT ?").all(installationId,tenantId,limit).map(row=>({ ...row }));
}

// Exact catalog comparison is deliberately limited to a fresh candidate
// schema, optionally with a complete experimental journal. The existing
// recovery barrier is not yet supported in this candidate version.
export function verifyCandidateReceiptOrderSchema(db) {
  requireTransaction(db);
  if (db.prepare('PRAGMA database_list').all().some(row=>!['main','temp'].includes(row.name)) || db.prepare('SELECT 1 FROM temp.sqlite_schema LIMIT 1').get()) throw new Error('Sequência indisponível.');
  const getCatalog = connection => connection.prepare(`SELECT typeof(type) tt,CAST(type AS BLOB) tv,typeof(name) nt,CAST(name AS BLOB) nv,
    typeof(tbl_name) bt,CAST(tbl_name AS BLOB) bv,typeof(sql) st,CAST(sql AS BLOB) sv FROM main.sqlite_schema`).all().map(row=>{
    const read=(type,bytes)=>{
      if(type!=='text' || !(bytes instanceof Uint8Array) || bytes.includes(0)) throw new Error('Sequência indisponível.');
      const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
      if(text.includes('\uFEFF') || !Buffer.from(text,'utf8').equals(Buffer.from(bytes))) throw new Error('Sequência indisponível.');
      return Buffer.from(bytes).toString('hex');
    };
    return [read(row.tt,row.tv),read(row.nt,row.nv),read(row.bt,row.bv),row.st==='null' && row.sv===null ? null : read(row.st,row.sv)];
  }).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b),'en'));
  const hasHead=!!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='posta_freshness_head' AND type='table'").get();
  const hasLog=!!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='posta_freshness_log' AND type='table'").get();
  if(hasHead!==hasLog) throw new Error('Sequência indisponível.');
  const reference=new DatabaseSync(':memory:');
  try {
    reference.exec('PRAGMA foreign_keys=ON; BEGIN');
    initializeManagedSpoolSchema(reference); initializeCandidateReceiptOrder(reference);
    if(hasHead) reference.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
    if(JSON.stringify(getCatalog(db))!==JSON.stringify(getCatalog(reference))) throw new Error('Sequência indisponível.');
  } finally { if(reference.isTransaction) reference.exec('ROLLBACK'); reference.close(); }
  const state=db.prepare(`SELECT (SELECT COUNT(*) FROM intake_spool_intents) intents,
    (SELECT COUNT(*) FROM intake_candidate_receipt_order) ordered,
    (SELECT COALESCE(MAX(sequence),0) FROM intake_candidate_receipt_order) last,
    (SELECT COUNT(*) FROM intake_candidate_receipt_order o LEFT JOIN intake_spool_intents i ON i.id=o.intent_id WHERE i.id IS NULL) missing`).get();
  if(![state.intents,state.ordered,state.last,state.missing].every(Number.isSafeInteger) || state.intents!==state.ordered || state.ordered!==state.last || state.missing!==0) throw new Error('Sequência indisponível.');
}
