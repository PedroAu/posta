import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_SQL } from "./0001-current-schema.mjs";
import { APPROVAL_SCHEMA_SQL } from "./0002-campaign-approval.mjs";
import snsMigration, { SNS_IDENTITY_SCHEMA_SQL } from "./0003-sns-event-identity.mjs";

// Additive audit schema only: no lease admission, worker, HTTP, or resume path
// consumes these tables yet. Existing leases and jobs are never backfilled.
export const MAINTENANCE_ATTRIBUTION_SCHEMA_SQL = `
CREATE TABLE maintenance_operations(
  operation_id TEXT PRIMARY KEY NOT NULL CHECK(length(operation_id)=36 AND substr(operation_id,9,1)='-' AND substr(operation_id,14,1)='-' AND substr(operation_id,19,1)='-' AND substr(operation_id,24,1)='-' AND length(replace(operation_id,'-',''))=32 AND replace(operation_id,'-','') NOT GLOB '*[^0-9a-f]*'),
  lease_key TEXT NOT NULL UNIQUE CHECK(lease_key='posta_maintenance_lease:'||operation_id),
  kind TEXT NOT NULL CHECK(kind IN ('startup','http','worker')),
  installation_id TEXT NOT NULL CHECK(length(installation_id) BETWEEN 1 AND 256),
  instance_id TEXT NOT NULL CHECK(length(instance_id) BETWEEN 1 AND 256),
  host_id TEXT NOT NULL CHECK(length(host_id) BETWEEN 1 AND 256),
  boot_id TEXT NOT NULL CHECK(length(boot_id) BETWEEN 1 AND 256),
  started_at TEXT NOT NULL CHECK(length(started_at)=24 AND substr(started_at,12,2) BETWEEN '00' AND '23' AND strftime('%Y-%m-%dT%H:%M:%fZ',started_at,'+0 seconds') IS started_at),
  ended_at TEXT CHECK(ended_at IS NULL OR (length(ended_at)=24 AND substr(ended_at,12,2) BETWEEN '00' AND '23' AND strftime('%Y-%m-%dT%H:%M:%fZ',ended_at,'+0 seconds') IS ended_at AND ended_at>=started_at)),
  state TEXT NOT NULL CHECK((state='open' AND ended_at IS NULL) OR (state='closed' AND ended_at IS NOT NULL))
);
CREATE TABLE maintenance_send_attempts(
  attempt_id TEXT PRIMARY KEY NOT NULL CHECK(length(attempt_id)=36 AND substr(attempt_id,9,1)='-' AND substr(attempt_id,14,1)='-' AND substr(attempt_id,19,1)='-' AND substr(attempt_id,24,1)='-' AND length(replace(attempt_id,'-',''))=32 AND replace(attempt_id,'-','') NOT GLOB '*[^0-9a-f]*'),
  operation_id TEXT NOT NULL REFERENCES maintenance_operations(operation_id),
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  job_id TEXT NOT NULL REFERENCES jobs(id),
  channel TEXT NOT NULL CHECK(channel IN ('worker','ses-test')),
  started_at TEXT NOT NULL CHECK(length(started_at)=24 AND substr(started_at,12,2) BETWEEN '00' AND '23' AND strftime('%Y-%m-%dT%H:%M:%fZ',started_at,'+0 seconds') IS started_at),
  finished_at TEXT CHECK(finished_at IS NULL OR (length(finished_at)=24 AND substr(finished_at,12,2) BETWEEN '00' AND '23' AND strftime('%Y-%m-%dT%H:%M:%fZ',finished_at,'+0 seconds') IS finished_at AND finished_at>=started_at)),
  state TEXT NOT NULL CHECK(state IN ('prepared','accepted','uncertain','not_started')),
  provider_id TEXT,
  CHECK((state='prepared' AND finished_at IS NULL AND provider_id IS NULL) OR
        (state='accepted' AND finished_at IS NOT NULL AND provider_id IS NOT NULL AND length(provider_id) BETWEEN 1 AND 512) OR
        (state IN ('uncertain','not_started') AND finished_at IS NOT NULL AND provider_id IS NULL))
);
CREATE INDEX maintenance_attempt_job ON maintenance_send_attempts(tenant_id,job_id);
CREATE INDEX maintenance_attempt_operation ON maintenance_send_attempts(operation_id,state);
CREATE UNIQUE INDEX maintenance_one_prepared_job ON maintenance_send_attempts(tenant_id,job_id) WHERE state='prepared';
CREATE TRIGGER maintenance_operation_insert_guard BEFORE INSERT ON maintenance_operations WHEN EXISTS(SELECT 1 FROM maintenance_operations WHERE operation_id=NEW.operation_id OR lease_key=NEW.lease_key) BEGIN SELECT RAISE(ABORT,'Operação existente'); END;
CREATE TRIGGER maintenance_operation_update_guard BEFORE UPDATE ON maintenance_operations WHEN OLD.operation_id IS NOT NEW.operation_id OR OLD.lease_key IS NOT NEW.lease_key OR OLD.kind IS NOT NEW.kind OR OLD.installation_id IS NOT NEW.installation_id OR OLD.instance_id IS NOT NEW.instance_id OR OLD.host_id IS NOT NEW.host_id OR OLD.boot_id IS NOT NEW.boot_id OR OLD.started_at IS NOT NEW.started_at OR OLD.state!='open' OR NEW.state!='closed' OR EXISTS(SELECT 1 FROM maintenance_send_attempts WHERE operation_id=OLD.operation_id AND state='prepared') BEGIN SELECT RAISE(ABORT,'Operação imutável ou pendente'); END;
CREATE TRIGGER maintenance_operation_delete_guard BEFORE DELETE ON maintenance_operations BEGIN SELECT RAISE(ABORT,'Operação histórica imutável'); END;
CREATE TRIGGER maintenance_attempt_insert_guard BEFORE INSERT ON maintenance_send_attempts WHEN NEW.state!='prepared' OR EXISTS(SELECT 1 FROM maintenance_send_attempts WHERE attempt_id=NEW.attempt_id OR (tenant_id=NEW.tenant_id AND job_id=NEW.job_id AND state IN ('prepared','uncertain'))) OR NOT EXISTS(SELECT 1 FROM jobs j JOIN tenants t ON t.id=j.tenant JOIN maintenance_operations o ON o.operation_id=NEW.operation_id WHERE j.id=NEW.job_id AND j.tenant=NEW.tenant_id AND o.state='open' AND ((NEW.channel='worker' AND o.kind='worker' AND j.mode!='ses-test') OR (NEW.channel='ses-test' AND o.kind='http' AND j.mode='ses-test'))) BEGIN SELECT RAISE(ABORT,'Tentativa inválida ou bloqueada'); END;
CREATE TRIGGER maintenance_attempt_update_guard BEFORE UPDATE ON maintenance_send_attempts WHEN OLD.attempt_id IS NOT NEW.attempt_id OR OLD.operation_id IS NOT NEW.operation_id OR OLD.tenant_id IS NOT NEW.tenant_id OR OLD.job_id IS NOT NEW.job_id OR OLD.channel IS NOT NEW.channel OR OLD.started_at IS NOT NEW.started_at OR OLD.state!='prepared' OR NEW.state NOT IN ('accepted','uncertain','not_started') OR NOT EXISTS(SELECT 1 FROM jobs j JOIN tenants t ON t.id=j.tenant JOIN maintenance_operations o ON o.operation_id=NEW.operation_id WHERE j.id=NEW.job_id AND j.tenant=NEW.tenant_id AND o.state='open' AND ((NEW.channel='worker' AND o.kind='worker' AND j.mode!='ses-test') OR (NEW.channel='ses-test' AND o.kind='http' AND j.mode='ses-test'))) BEGIN SELECT RAISE(ABORT,'Tentativa imutável ou inválida'); END;
CREATE TRIGGER maintenance_attempt_delete_guard BEFORE DELETE ON maintenance_send_attempts BEGIN SELECT RAISE(ABORT,'Tentativa histórica imutável'); END;
CREATE TRIGGER maintenance_job_update_guard BEFORE UPDATE OF id,tenant,mode ON jobs WHEN EXISTS(SELECT 1 FROM maintenance_send_attempts WHERE job_id=OLD.id) AND (OLD.id IS NOT NEW.id OR OLD.tenant IS NOT NEW.tenant OR OLD.mode IS NOT NEW.mode) BEGIN SELECT RAISE(ABORT,'Job vinculado a tentativa'); END;
CREATE TRIGGER maintenance_job_update_collision_guard BEFORE UPDATE ON jobs WHEN EXISTS(SELECT 1 FROM jobs j JOIN maintenance_send_attempts a ON a.job_id=j.id WHERE j.id!=OLD.id AND (j.id=NEW.id OR (j.campaign=NEW.campaign AND j.contact=NEW.contact AND j.mode=NEW.mode) OR j.token=NEW.token)) BEGIN SELECT RAISE(ABORT,'Colisão com job vinculado a tentativa'); END;
CREATE TRIGGER maintenance_job_delete_guard BEFORE DELETE ON jobs WHEN EXISTS(SELECT 1 FROM maintenance_send_attempts WHERE job_id=OLD.id) BEGIN SELECT RAISE(ABORT,'Job vinculado a tentativa'); END;
CREATE TRIGGER maintenance_job_insert_guard BEFORE INSERT ON jobs WHEN EXISTS(SELECT 1 FROM jobs j JOIN maintenance_send_attempts a ON a.job_id=j.id WHERE j.id=NEW.id OR (j.campaign=NEW.campaign AND j.contact=NEW.contact AND j.mode=NEW.mode) OR j.token=NEW.token) BEGIN SELECT RAISE(ABORT,'Job vinculado a tentativa'); END;
CREATE TRIGGER maintenance_tenant_update_guard BEFORE UPDATE OF id ON tenants WHEN OLD.id IS NOT NEW.id AND EXISTS(SELECT 1 FROM maintenance_send_attempts WHERE tenant_id IN (OLD.id,NEW.id)) BEGIN SELECT RAISE(ABORT,'Tenant vinculado a tentativa'); END;
CREATE TRIGGER maintenance_tenant_delete_guard BEFORE DELETE ON tenants WHEN EXISTS(SELECT 1 FROM maintenance_send_attempts WHERE tenant_id=OLD.id) BEGIN SELECT RAISE(ABORT,'Tenant vinculado a tentativa'); END;
CREATE TRIGGER maintenance_tenant_insert_guard BEFORE INSERT ON tenants WHEN EXISTS(SELECT 1 FROM maintenance_send_attempts WHERE tenant_id=NEW.id) BEGIN SELECT RAISE(ABORT,'Tenant vinculado a tentativa'); END;
`;

function tokens(sql) {
  const result = [];
  const matcher = /\s+|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z_0-9$]*|\d+(?:\.\d+)?|(?:<=|>=|!=|<>|==|\|\||->>|->)|[(),.;=+*/%<>!-]/gy;
  let offset = 0;
  while (offset < sql.length) {
    matcher.lastIndex = offset;
    const match = matcher.exec(sql);
    if (!match) throw new Error("Schema incompatível com versão 0004: DDL não reconhecida");
    offset = matcher.lastIndex;
    if (!/^\s+$/.test(match[0])) result.push(/^[A-Za-z_]/.test(match[0]) ? match[0].toUpperCase() : match[0]);
  }
  if (result.at(-1) === ";") result.pop();
  return result;
}
const catalog = (db) => db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE NOT (type='index' AND sql IS NULL AND substr(name,1,17)='sqlite_autoindex_') AND name != 'schema_migrations' ORDER BY type,name").all().map((row) => ({ type: row.type, name: row.name, tbl_name: row.tbl_name, sql: tokens(row.sql) }));

export default {
  id: "0004", name: "maintenance-attribution", description: "Identidade imutável de operações e tentativas de manutenção.", reversible: false,
  preflight(db) { snsMigration.validateSchema(db); },
  up(db) { db.exec(MAINTENANCE_ATTRIBUTION_SCHEMA_SQL); },
  validateSchema(db) {
    const reference = new DatabaseSync(":memory:");
    try {
      reference.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL + SNS_IDENTITY_SCHEMA_SQL + MAINTENANCE_ATTRIBUTION_SCHEMA_SQL);
      if (JSON.stringify(catalog(db)) !== JSON.stringify(catalog(reference))) throw new Error("Schema incompatível com versão 0004");
    } finally { reference.close(); }
  },
};
