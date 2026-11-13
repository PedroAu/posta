import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_SQL } from "./0001-current-schema.mjs";
import approvalMigration, { APPROVAL_SCHEMA_SQL } from "./0002-campaign-approval.mjs";

// The previous ledger has no authenticated payload binding. It is deliberately
// left untouched; its rows cannot be upgraded from an unverified future retry.
export const SNS_IDENTITY_SCHEMA_SQL = `
CREATE TABLE sns_event_identities(
  topic_arn TEXT NOT NULL, message_id TEXT NOT NULL,
  digest_version INTEGER NOT NULL CHECK(digest_version IN (1,2)),
  digest BLOB NOT NULL CHECK(length(digest)=32),
  mapping_digest BLOB NOT NULL CHECK(length(mapping_digest)=32),
  PRIMARY KEY(topic_arn,message_id)
) WITHOUT ROWID;
CREATE TRIGGER sns_event_identity_no_update BEFORE UPDATE ON sns_event_identities BEGIN SELECT RAISE(ABORT,'Identidade SNS imutável'); END;
CREATE TRIGGER sns_event_identity_no_delete BEFORE DELETE ON sns_event_identities BEGIN SELECT RAISE(ABORT,'Identidade SNS imutável'); END;
CREATE TRIGGER sns_event_identity_no_replace BEFORE INSERT ON sns_event_identities WHEN EXISTS(SELECT 1 FROM sns_event_identities WHERE topic_arn=NEW.topic_arn AND message_id=NEW.message_id) BEGIN SELECT RAISE(ABORT,'Identidade SNS imutável'); END;
`;

function tokens(sql) {
  const result = [];
  const matcher = /\s+|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z_0-9$]*|\d+(?:\.\d+)?|(?:<=|>=|!=|<>|==|\|\||->>|->)|[(),.;=+*/%<>!-]/gy;
  let offset = 0;
  while (offset < sql.length) {
    matcher.lastIndex = offset;
    const match = matcher.exec(sql);
    if (!match) throw new Error("Schema incompatível com versão 0003: DDL não reconhecida");
    offset = matcher.lastIndex;
    if (!/^\s+$/.test(match[0])) result.push(/^[A-Za-z_]/.test(match[0]) ? match[0].toUpperCase() : match[0]);
  }
  if (result.at(-1) === ";") result.pop();
  return result;
}
const catalog = (db) => db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE NOT (type='index' AND sql IS NULL AND substr(name,1,17)='sqlite_autoindex_') AND name != 'schema_migrations' ORDER BY type,name").all().map((row) => ({ type: row.type, name: row.name, tbl_name: row.tbl_name, sql: tokens(row.sql) }));

export default {
  id: "0003", name: "sns-event-identity", description: "Identidade e digest imutáveis para eventos SNS novos.", reversible: false,
  preflight(db) { approvalMigration.validateSchema(db); },
  up(db) { db.exec(SNS_IDENTITY_SCHEMA_SQL); },
  validateSchema(db) {
    const reference = new DatabaseSync(":memory:");
    try {
      reference.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL + SNS_IDENTITY_SCHEMA_SQL);
      if (JSON.stringify(catalog(db)) !== JSON.stringify(catalog(reference))) throw new Error("Schema incompatível com versão 0003");
    } finally { reference.close(); }
  },
};
