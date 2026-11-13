import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_SQL } from "./0001-current-schema.mjs";
import { APPROVAL_SCHEMA_SQL } from "./0002-campaign-approval.mjs";
import { SNS_IDENTITY_SCHEMA_SQL } from "./0003-sns-event-identity.mjs";
import prior, { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from "./0004-maintenance-attribution.mjs";
// Additive intent and immutable audit storage. No worker consumes these rows.
export const CAMPAIGN_SCHEDULE_SCHEMA_SQL = `
CREATE TABLE campaign_schedule_intents(
  id TEXT PRIMARY KEY NOT NULL,
  tenant TEXT NOT NULL,
  campaign TEXT NOT NULL,
  revision TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('ses','smtp')),
  due_at TEXT NOT NULL CHECK(length(due_at)=24 AND substr(due_at,12,2) BETWEEN '00' AND '23' AND strftime('%Y-%m-%dT%H:%M:%fZ',due_at,'+0 seconds') IS due_at),
  input_offset TEXT NOT NULL CHECK(input_offset='Z' OR (length(input_offset)=6 AND input_offset GLOB '[+-][0-9][0-9]:[0-9][0-9]' AND substr(input_offset,2,2) BETWEEN '00' AND '23' AND substr(input_offset,5,2) BETWEEN '00' AND '59')),
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK(length(created_at)=24 AND substr(created_at,12,2) BETWEEN '00' AND '23' AND strftime('%Y-%m-%dT%H:%M:%fZ',created_at,'+0 seconds') IS created_at AND due_at>created_at)
);
CREATE TABLE campaign_schedule_audit(
  id TEXT PRIMARY KEY NOT NULL,
  intent_id TEXT NOT NULL,
  tenant TEXT NOT NULL,
  campaign TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('create','cancel')),
  created_at TEXT NOT NULL CHECK(length(created_at)=24 AND substr(created_at,12,2) BETWEEN '00' AND '23' AND strftime('%Y-%m-%dT%H:%M:%fZ',created_at,'+0 seconds') IS created_at),
  FOREIGN KEY(intent_id) REFERENCES campaign_schedule_intents(id)
);
CREATE TRIGGER campaign_schedule_intents_no_replace BEFORE INSERT ON campaign_schedule_intents WHEN EXISTS(SELECT 1 FROM campaign_schedule_intents WHERE id=NEW.id OR (tenant=NEW.tenant AND campaign=NEW.campaign AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit a WHERE a.intent_id=campaign_schedule_intents.id AND a.action='cancel'))) BEGIN SELECT RAISE(ABORT,'Intenção existente'); END;
CREATE TRIGGER campaign_schedule_intents_scope BEFORE INSERT ON campaign_schedule_intents WHEN NOT EXISTS(
  SELECT 1 FROM users u
  JOIN entities e ON e.tenant=u.tenant AND e.kind='campaigns' AND e.id=NEW.campaign
  JOIN campaign_revisions r ON r.tenant=e.tenant AND r.campaign=e.id AND r.id=NEW.revision
  JOIN campaign_approvals a ON a.tenant=r.tenant AND a.campaign=r.campaign AND a.revision=r.id
  WHERE u.id=NEW.actor AND u.tenant=NEW.tenant AND json_extract(e.data,'$.status')='draft'
    AND r.invalidated_at IS NULL AND a.invalidated_at IS NULL
    AND r.window_start<=NEW.due_at AND NEW.due_at<r.window_end
) BEGIN SELECT RAISE(ABORT,'Escopo de intenção inválido'); END;
CREATE TRIGGER campaign_schedule_audit_no_replace BEFORE INSERT ON campaign_schedule_audit WHEN EXISTS(SELECT 1 FROM campaign_schedule_audit WHERE id=NEW.id OR (intent_id=NEW.intent_id AND action=NEW.action)) BEGIN SELECT RAISE(ABORT,'Auditoria existente'); END;
CREATE TRIGGER campaign_schedule_audit_scope BEFORE INSERT ON campaign_schedule_audit WHEN NOT EXISTS(SELECT 1 FROM campaign_schedule_intents i WHERE i.id=NEW.intent_id AND i.tenant=NEW.tenant AND i.campaign=NEW.campaign AND EXISTS(SELECT 1 FROM users u WHERE u.id=NEW.actor AND u.tenant=NEW.tenant) AND ((NEW.action='create' AND i.actor=NEW.actor AND i.created_at=NEW.created_at) OR (NEW.action='cancel' AND NEW.created_at>=i.created_at AND EXISTS(SELECT 1 FROM campaign_schedule_audit a WHERE a.intent_id=i.id AND a.action='create')))) BEGIN SELECT RAISE(ABORT,'Escopo de auditoria inválido'); END;
CREATE TRIGGER campaign_schedule_intents_no_update BEFORE UPDATE ON campaign_schedule_intents BEGIN SELECT RAISE(ABORT,'Intenção imutável'); END;
CREATE TRIGGER campaign_schedule_intents_no_delete BEFORE DELETE ON campaign_schedule_intents BEGIN SELECT RAISE(ABORT,'Intenção imutável'); END;
CREATE TRIGGER campaign_schedule_audit_no_update BEFORE UPDATE ON campaign_schedule_audit BEGIN SELECT RAISE(ABORT,'Auditoria imutável'); END;
CREATE TRIGGER campaign_schedule_audit_no_delete BEFORE DELETE ON campaign_schedule_audit BEGIN SELECT RAISE(ABORT,'Auditoria imutável'); END;
`;

function tokens(sql) {
  const result = [];
  const matcher = /\s+|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z_0-9$]*|\d+(?:\.\d+)?|(?:<=|>=|!=|<>|==|\|\||->>|->)|[(),.;=+*/%<>!-]/gy;
  let offset = 0;
  while (offset < sql.length) {
    matcher.lastIndex = offset;
    const match = matcher.exec(sql);
    if (!match) throw new Error("Schema incompatível com versão 0005: DDL não reconhecida");
    offset = matcher.lastIndex;
    if (!/^\s+$/.test(match[0])) result.push(/^[A-Za-z_]/.test(match[0]) ? match[0].toUpperCase() : match[0]);
  }
  if (result.at(-1) === ";") result.pop();
  return result;
}
// Read raw bytes before any SQLite TEXT conversion, filtering or ordering. A
// corrupt suffix or invalid UTF-8 must never disappear in the JS driver.
const catalog = (db) => {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const read = (kind, value) => {
    if (kind !== "text" || !(value instanceof Uint8Array) || value.includes(0)) throw new Error("Schema incompatível com versão 0005: catálogo inválido");
    try { return decoder.decode(value); } catch { throw new Error("Schema incompatível com versão 0005: UTF-8 inválido"); }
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
  id: "0005", name: "campaign-schedule-intents", description: "Intenções de agendamento e auditoria imutável sem envio.", reversible: false,
  preflight(db) { prior.validateSchema(db); },
  up(db) { db.exec(CAMPAIGN_SCHEDULE_SCHEMA_SQL); },
  validateSchema(db) {
    const reference = new DatabaseSync(":memory:");
    try {
      reference.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL + SNS_IDENTITY_SCHEMA_SQL + MAINTENANCE_ATTRIBUTION_SCHEMA_SQL + CAMPAIGN_SCHEDULE_SCHEMA_SQL);
      if (JSON.stringify(catalog(db)) !== JSON.stringify(catalog(reference))) throw new Error("Schema incompatível com versão 0005");
    } finally { reference.close(); }
  },
};
