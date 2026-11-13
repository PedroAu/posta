import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_SQL } from "./0001-current-schema.mjs";
import { APPROVAL_SCHEMA_SQL } from "./0002-campaign-approval.mjs";
import { SNS_IDENTITY_SCHEMA_SQL } from "./0003-sns-event-identity.mjs";
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from "./0004-maintenance-attribution.mjs";
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from "./0005-campaign-schedule-intents.mjs";
import prior, { SCHEDULE_OPERATIONS_SCHEMA_SQL } from "./0006-schedule-operation-reconciliation.mjs";
export const QUEUE_RECONCILIATION_SCHEMA_SQL = `
CREATE TABLE queue_reconciliation_decisions (
 id TEXT PRIMARY KEY NOT NULL, tenant TEXT NOT NULL, campaign TEXT NOT NULL,
 job TEXT NOT NULL UNIQUE, actor TEXT NOT NULL,
 decision TEXT NOT NULL CHECK(decision='closed_without_retry'),
 evidence TEXT NOT NULL CHECK(evidence IN ('provider_reviewed','provider_unavailable')),
 reason TEXT NOT NULL CHECK(reason IN ('no_further_action','unable_to_confirm')),
 created_at TEXT NOT NULL CHECK(length(created_at)=24 AND strftime('%Y-%m-%dT%H:%M:%fZ',created_at,'+0 seconds') IS created_at),
 FOREIGN KEY(job) REFERENCES jobs(id), FOREIGN KEY(actor) REFERENCES users(id)
);
CREATE TRIGGER queue_reconciliation_insert_guard BEFORE INSERT ON queue_reconciliation_decisions
 WHEN EXISTS(SELECT 1 FROM queue_reconciliation_decisions WHERE id=NEW.id OR job=NEW.job) OR NOT EXISTS(SELECT 1 FROM jobs j JOIN users u ON u.id=NEW.actor AND u.tenant=j.tenant WHERE j.id=NEW.job AND j.tenant=NEW.tenant AND j.campaign=NEW.campaign AND j.status='failed' AND j.mode IN ('ses','smtp','ses-test'))
 BEGIN SELECT RAISE(ABORT,'Reconciliação indisponível'); END;
CREATE TRIGGER queue_reconciliation_update_guard BEFORE UPDATE ON queue_reconciliation_decisions BEGIN SELECT RAISE(ABORT,'Decisão imutável'); END;
CREATE TRIGGER queue_reconciliation_delete_guard BEFORE DELETE ON queue_reconciliation_decisions BEGIN SELECT RAISE(ABORT,'Decisão imutável'); END;
`;
function tokens(sql) {
  const result = [];
  const matcher = /\s+|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z_0-9$]*|\d+(?:\.\d+)?|(?:<=|>=|!=|<>|==|\|\||->>|->)|[(),.;=+*/%<>!-]/gy;
  let offset = 0;
  while (offset < sql.length) {
    matcher.lastIndex = offset;
    const match = matcher.exec(sql);
    if (!match) throw new Error("Schema incompatível com versão 0007: DDL não reconhecida");
    offset = matcher.lastIndex;
    if (!/^\s+$/.test(match[0])) result.push(/^[A-Za-z_]/.test(match[0]) ? match[0].toUpperCase() : match[0]);
  }
  if (result.at(-1) === ";") result.pop();
  return result;
}
// Read raw bytes before any SQLite TEXT conversion, filtering or ordering. A
// corrupt suffix or invalid UTF-8 must never disappear in the JS driver.
const catalog = (db) => {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const read = (kind, value) => {
    if (kind !== "text" || !(value instanceof Uint8Array) || value.includes(0)) throw new Error("Schema incompatível com versão 0007: catálogo inválido");
    try { const decoded=decoder.decode(value); if (decoded.includes("\uFEFF")) throw new Error(); return decoded; } catch { throw new Error("Schema incompatível com versão 0007: UTF-8 inválido"); }
  };
  const rows = db.prepare(`SELECT typeof(type) AS type_kind,CAST(type AS BLOB) AS type_bytes,
    typeof(name) AS name_kind,CAST(name AS BLOB) AS name_bytes,
    typeof(tbl_name) AS table_kind,CAST(tbl_name AS BLOB) AS table_bytes,
    typeof(sql) AS sql_kind,CAST(sql AS BLOB) AS sql_bytes FROM main.sqlite_schema`).all();
  const result=[];
  for (const row of rows) {
    const type=read(row.type_kind,row.type_bytes), name=read(row.name_kind,row.name_bytes), tbl_name=read(row.table_kind,row.table_bytes);
    const sql = row.sql_kind === "null" && type === "index" && name.startsWith("sqlite_autoindex_") ? null : tokens(read(row.sql_kind,row.sql_bytes));
    if (name === "schema_migrations" || tbl_name === "schema_migrations") continue;
    result.push({type,name,tbl_name,sql});
  }
  return result.sort((a,b) => a.type.localeCompare(b.type,"en") || a.name.localeCompare(b.name,"en"));
};

export default {
 id:"0007", name:"queue-reconciliation", description:"Decisões de encerramento de resultados incertos.", reversible:false,
 preflight(db) { prior.validateSchema(db); },
 up(db) { db.exec(QUEUE_RECONCILIATION_SCHEMA_SQL); },
 validateSchema(db) { const reference=new DatabaseSync(":memory:"); try {
  reference.exec(CURRENT_SCHEMA_SQL+APPROVAL_SCHEMA_SQL+SNS_IDENTITY_SCHEMA_SQL+MAINTENANCE_ATTRIBUTION_SCHEMA_SQL+CAMPAIGN_SCHEDULE_SCHEMA_SQL+SCHEDULE_OPERATIONS_SCHEMA_SQL+QUEUE_RECONCILIATION_SCHEMA_SQL);
  if (JSON.stringify(catalog(db))!==JSON.stringify(catalog(reference))) throw new Error("Schema incompatível com versão 0007");
 } finally { reference.close(); } },
};
