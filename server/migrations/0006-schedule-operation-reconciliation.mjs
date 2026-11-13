import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_SQL } from "./0001-current-schema.mjs";
import { APPROVAL_SCHEMA_SQL } from "./0002-campaign-approval.mjs";
import { SNS_IDENTITY_SCHEMA_SQL } from "./0003-sns-event-identity.mjs";
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from "./0004-maintenance-attribution.mjs";
import prior, { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from "./0005-campaign-schedule-intents.mjs";
export const SCHEDULE_OPERATIONS_SCHEMA_SQL = `
CREATE TABLE campaign_schedule_operations(
 operation_id TEXT PRIMARY KEY NOT NULL CHECK(length(operation_id)=36),
 tenant TEXT NOT NULL, actor TEXT NOT NULL, campaign TEXT NOT NULL,
 action TEXT NOT NULL CHECK(action IN ('create','cancel')),
 payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
 state TEXT NOT NULL CHECK(state IN ('request','completed','rejected','closed')),
 result TEXT CHECK(result IS NULL OR json_valid(result)),
 created_at TEXT NOT NULL CHECK(length(created_at)=24 AND strftime('%Y-%m-%dT%H:%M:%fZ',created_at,'+0 seconds') IS created_at),
 CHECK((state IN ('request','closed') AND result IS NULL) OR (state IN ('completed','rejected') AND result IS NOT NULL))
);
CREATE TRIGGER schedule_operations_insert_guard BEFORE INSERT ON campaign_schedule_operations WHEN NEW.state NOT IN ('request','closed') OR EXISTS(SELECT 1 FROM campaign_schedule_operations WHERE operation_id=NEW.operation_id) OR NOT EXISTS(SELECT 1 FROM users u JOIN entities e ON e.tenant=u.tenant AND e.kind='campaigns' WHERE u.id=NEW.actor AND u.tenant=NEW.tenant AND e.id=NEW.campaign) BEGIN SELECT RAISE(ABORT,'Operação inválida'); END;
CREATE TRIGGER schedule_operations_update_guard BEFORE UPDATE ON campaign_schedule_operations WHEN OLD.operation_id IS NOT NEW.operation_id OR OLD.tenant IS NOT NEW.tenant OR OLD.actor IS NOT NEW.actor OR OLD.campaign IS NOT NEW.campaign OR OLD.action IS NOT NEW.action OR OLD.payload_hash IS NOT NEW.payload_hash OR OLD.created_at IS NOT NEW.created_at OR OLD.state!='request' OR NEW.state NOT IN ('completed','rejected') BEGIN SELECT RAISE(ABORT,'Operação imutável'); END;
CREATE TRIGGER schedule_operations_delete_guard BEFORE DELETE ON campaign_schedule_operations BEGIN SELECT RAISE(ABORT,'Operação imutável'); END;
`;
function tokens(sql) {
  const result = [];
  const matcher = /\s+|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z_0-9$]*|\d+(?:\.\d+)?|(?:<=|>=|!=|<>|==|\|\||->>|->)|[(),.;=+*/%<>!-]/gy;
  let offset = 0;
  while (offset < sql.length) {
    matcher.lastIndex = offset;
    const match = matcher.exec(sql);
    if (!match) throw new Error("Schema incompatível com versão 0006: DDL não reconhecida");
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
    if (kind !== "text" || !(value instanceof Uint8Array) || value.includes(0)) throw new Error("Schema incompatível com versão 0006: catálogo inválido");
    try { const decoded=decoder.decode(value); if (decoded.includes("\uFEFF")) throw new Error(); return decoded; } catch { throw new Error("Schema incompatível com versão 0006: UTF-8 inválido"); }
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
 id:"0006", name:"schedule-operation-reconciliation", description:"Operações idempotentes e fechamento de pedidos de agendamento.", reversible:false,
 preflight(db) { prior.validateSchema(db); },
 up(db) { db.exec(SCHEDULE_OPERATIONS_SCHEMA_SQL); },
 validateSchema(db) { const reference=new DatabaseSync(":memory:"); try {
  reference.exec(CURRENT_SCHEMA_SQL+APPROVAL_SCHEMA_SQL+SNS_IDENTITY_SCHEMA_SQL+MAINTENANCE_ATTRIBUTION_SCHEMA_SQL+CAMPAIGN_SCHEDULE_SCHEMA_SQL+SCHEDULE_OPERATIONS_SCHEMA_SQL);
  if (JSON.stringify(catalog(db))!==JSON.stringify(catalog(reference))) throw new Error("Schema incompatível com versão 0006");
 } finally { reference.close(); } },
};
