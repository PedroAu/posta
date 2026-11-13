import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_SQL, assertBaselineCompatible } from "./0001-current-schema.mjs";

export const APPROVAL_SCHEMA_SQL = `
CREATE TABLE campaign_revisions(
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL, campaign TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL,
  version_hash TEXT NOT NULL, audience_hash TEXT NOT NULL,
  payload TEXT NOT NULL, window_start TEXT NOT NULL, window_end TEXT NOT NULL, invalidated_at TEXT, invalidation_reason TEXT,
  content_json TEXT GENERATED ALWAYS AS (json_extract(payload,'$.content')) STORED,
  settings_json TEXT GENERATED ALWAYS AS (json_extract(payload,'$.settings')) STORED
);
CREATE TABLE campaign_revision_members(
  revision TEXT NOT NULL, contact TEXT NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL,
  PRIMARY KEY(revision,contact), UNIQUE(revision,email)
);
CREATE TRIGGER approval_members_populate AFTER INSERT ON campaign_revisions BEGIN
  INSERT INTO campaign_revision_members(revision,contact,email,name)
  SELECT NEW.id,json_extract(value,'$.id'),json_extract(value,'$.email'),json_extract(value,'$.name')
  FROM json_each(NEW.payload,'$.audience.eligible');
END;
CREATE TRIGGER approval_members_insert_lock BEFORE INSERT ON campaign_revision_members
WHEN EXISTS(SELECT 1 FROM campaign_approvals WHERE revision=NEW.revision) OR EXISTS(SELECT 1 FROM campaign_revision_members WHERE revision=NEW.revision AND (contact=NEW.contact OR email=NEW.email))
BEGIN SELECT RAISE(ABORT,'Público aprovado imutável'); END;
CREATE TRIGGER approval_members_no_update BEFORE UPDATE ON campaign_revision_members BEGIN SELECT RAISE(ABORT,'Público imutável'); END;
CREATE TRIGGER approval_members_no_delete BEFORE DELETE ON campaign_revision_members BEGIN SELECT RAISE(ABORT,'Público imutável'); END;
CREATE TABLE campaign_approvals(
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL, campaign TEXT NOT NULL,
  revision TEXT NOT NULL UNIQUE REFERENCES campaign_revisions(id),
  actor TEXT NOT NULL, approved_at TEXT NOT NULL,
  invalidated_at TEXT, invalidation_reason TEXT
);
CREATE TABLE campaign_job_approvals(
  job TEXT PRIMARY KEY REFERENCES jobs(id),
  tenant TEXT NOT NULL, campaign TEXT NOT NULL,
  revision TEXT NOT NULL REFERENCES campaign_revisions(id)
);
CREATE TRIGGER approval_members_validate BEFORE INSERT ON campaign_approvals BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM campaign_revisions r WHERE r.id=NEW.revision AND r.tenant=NEW.tenant AND r.campaign=NEW.campaign AND r.invalidated_at IS NULL)
    OR (SELECT COUNT(*) FROM campaign_revision_members WHERE revision=NEW.revision) != (SELECT json_array_length(payload,'$.audience.eligible') FROM campaign_revisions WHERE id=NEW.revision)
    OR EXISTS(SELECT 1 FROM campaign_revisions r, json_each(r.payload,'$.audience.eligible') a WHERE r.id=NEW.revision AND NOT EXISTS(SELECT 1 FROM campaign_revision_members m WHERE m.revision=r.id AND m.contact=json_extract(a.value,'$.id') AND m.email=json_extract(a.value,'$.email') AND m.name=json_extract(a.value,'$.name')))
  THEN RAISE(ABORT,'Público da revisão divergente') END;
END;
CREATE TRIGGER approval_job_membership BEFORE INSERT ON campaign_job_approvals BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM jobs j JOIN campaign_revision_members m ON m.revision=NEW.revision AND m.contact=j.contact AND m.email=j.email JOIN campaign_revisions r ON r.id=m.revision AND r.tenant=NEW.tenant AND r.campaign=NEW.campaign AND r.invalidated_at IS NULL JOIN campaign_approvals a ON a.revision=r.id AND a.tenant=r.tenant AND a.campaign=r.campaign AND a.invalidated_at IS NULL WHERE j.id=NEW.job AND j.tenant=NEW.tenant AND j.campaign=NEW.campaign)
 THEN RAISE(ABORT,'Job fora do público aprovado') END;
END;
CREATE TRIGGER approval_revision_immutable BEFORE UPDATE ON campaign_revisions
WHEN NEW.id IS NOT OLD.id OR NEW.tenant IS NOT OLD.tenant OR NEW.campaign IS NOT OLD.campaign OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at OR NEW.version_hash IS NOT OLD.version_hash OR NEW.audience_hash IS NOT OLD.audience_hash OR NEW.payload IS NOT OLD.payload OR NEW.window_start IS NOT OLD.window_start OR NEW.window_end IS NOT OLD.window_end OR (OLD.invalidated_at IS NOT NULL AND (NEW.invalidated_at IS NOT OLD.invalidated_at OR NEW.invalidation_reason IS NOT OLD.invalidation_reason)) BEGIN
  SELECT RAISE(ABORT,'Revisão imutável');
END;
CREATE TRIGGER approval_record_immutable BEFORE UPDATE ON campaign_approvals
WHEN NEW.id IS NOT OLD.id OR NEW.tenant IS NOT OLD.tenant OR NEW.campaign IS NOT OLD.campaign OR NEW.revision IS NOT OLD.revision OR NEW.actor IS NOT OLD.actor OR NEW.approved_at IS NOT OLD.approved_at OR (OLD.invalidated_at IS NOT NULL AND (NEW.invalidated_at IS NOT OLD.invalidated_at OR NEW.invalidation_reason IS NOT OLD.invalidation_reason)) BEGIN
  SELECT RAISE(ABORT,'Aprovação imutável');
END;
CREATE TRIGGER approval_revision_no_delete BEFORE DELETE ON campaign_revisions BEGIN SELECT RAISE(ABORT,'Histórico imutável'); END;
CREATE TRIGGER approval_record_no_delete BEFORE DELETE ON campaign_approvals BEGIN SELECT RAISE(ABORT,'Histórico imutável'); END;
CREATE TRIGGER approval_revision_no_replace BEFORE INSERT ON campaign_revisions WHEN EXISTS(SELECT 1 FROM campaign_revisions WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'Histórico imutável'); END;
CREATE TRIGGER approval_record_no_replace BEFORE INSERT ON campaign_approvals WHEN EXISTS(SELECT 1 FROM campaign_approvals WHERE id=NEW.id OR revision=NEW.revision) BEGIN SELECT RAISE(ABORT,'Histórico imutável'); END;
CREATE TRIGGER approval_job_no_replace BEFORE INSERT ON campaign_job_approvals WHEN EXISTS(SELECT 1 FROM campaign_job_approvals WHERE job=NEW.job) BEGIN SELECT RAISE(ABORT,'Vínculo imutável'); END;
CREATE TRIGGER approval_job_no_update BEFORE UPDATE ON campaign_job_approvals BEGIN SELECT RAISE(ABORT,'Vínculo imutável'); END;
CREATE TRIGGER approval_job_no_delete BEFORE DELETE ON campaign_job_approvals BEGIN SELECT RAISE(ABORT,'Vínculo imutável'); END;
CREATE TRIGGER approval_job_content_immutable BEFORE UPDATE ON jobs
WHEN EXISTS(SELECT 1 FROM campaign_job_approvals WHERE job=OLD.id) AND (NEW.id IS NOT OLD.id OR NEW.tenant IS NOT OLD.tenant OR NEW.campaign IS NOT OLD.campaign OR NEW.contact IS NOT OLD.contact OR NEW.email IS NOT OLD.email OR NEW.mode IS NOT OLD.mode OR NEW.html IS NOT OLD.html OR NEW.subject IS NOT OLD.subject OR NEW.sender IS NOT OLD.sender OR NEW.reply_to IS NOT OLD.reply_to OR NEW.token IS NOT OLD.token OR NEW.created IS NOT OLD.created) BEGIN SELECT RAISE(ABORT,'Job aprovado imutável'); END;
-- UPDATE OR REPLACE can evict a different approved row without firing its
-- DELETE trigger when recursive_triggers is disabled. Check each unique key.
CREATE TRIGGER approval_job_no_update_collision BEFORE UPDATE ON jobs
WHEN (NEW.id IS NOT OLD.id AND EXISTS(SELECT 1 FROM campaign_job_approvals WHERE job=NEW.id)) OR EXISTS(SELECT 1 FROM jobs j JOIN campaign_job_approvals b ON b.job=j.id WHERE j.id IS NOT OLD.id AND (j.id=NEW.id OR j.token=NEW.token OR (j.campaign=NEW.campaign AND j.contact=NEW.contact AND j.mode=NEW.mode))) BEGIN SELECT RAISE(ABORT,'Job aprovado imutável'); END;
CREATE TRIGGER approval_job_no_delete_content BEFORE DELETE ON jobs
WHEN EXISTS(SELECT 1 FROM campaign_job_approvals WHERE job=OLD.id) BEGIN SELECT RAISE(ABORT,'Job aprovado imutável'); END;
-- REPLACE can silently delete the conflicting row without invoking DELETE
-- triggers. Guard every unique key that can evict an approved job.
CREATE TRIGGER approval_job_no_replace_content BEFORE INSERT ON jobs
WHEN EXISTS(SELECT 1 FROM campaign_job_approvals WHERE job=NEW.id) OR EXISTS(SELECT 1 FROM jobs j JOIN campaign_job_approvals b ON b.job=j.id WHERE j.token=NEW.token OR (j.campaign=NEW.campaign AND j.contact=NEW.contact AND j.mode=NEW.mode)) BEGIN SELECT RAISE(ABORT,'Job aprovado imutável'); END;
-- An INSERT OR REPLACE of an existing campaign does not fire UPDATE or,
-- unless recursive_triggers is enabled, DELETE. IDs are globally unique.
CREATE TRIGGER approval_campaign_insert AFTER INSERT ON entities BEGIN
  UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='campaign_replaced' WHERE campaign=NEW.id AND invalidated_at IS NULL;
  UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='campaign_replaced' WHERE campaign=NEW.id AND invalidated_at IS NULL;
END;
-- UPDATE OR REPLACE can evict a different campaign without firing its DELETE
-- trigger when recursive_triggers is OFF. Capture the owner before eviction.
CREATE TRIGGER approval_campaign_before_update_collision BEFORE UPDATE ON entities BEGIN
  UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='campaign_replaced' WHERE (tenant,campaign) IN (SELECT tenant,id FROM entities WHERE id=NEW.id AND id IS NOT OLD.id AND kind='campaigns') AND invalidated_at IS NULL;
  UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='campaign_replaced' WHERE (tenant,campaign) IN (SELECT tenant,id FROM entities WHERE id=NEW.id AND id IS NOT OLD.id AND kind='campaigns') AND invalidated_at IS NULL;
END;
CREATE TRIGGER approval_campaign_update AFTER UPDATE OF data,tenant,id,kind ON entities
WHEN (OLD.kind='campaigns' OR NEW.kind='campaigns') AND (OLD.tenant IS NOT NEW.tenant OR OLD.id IS NOT NEW.id OR OLD.kind IS NOT NEW.kind OR json_remove(OLD.data,'$.id','$.created','$.status','$.scheduledAt','$.sendMode','$.approvalRevision','$.queueRevision','$.queueUpdatedAt','$.queueUpdatedBy','$.pauseReason','$.error','$.sentAt') IS NOT json_remove(NEW.data,'$.id','$.created','$.status','$.scheduledAt','$.sendMode','$.approvalRevision','$.queueRevision','$.queueUpdatedAt','$.queueUpdatedBy','$.pauseReason','$.error','$.sentAt')) BEGIN
  UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='campaign_changed' WHERE tenant=OLD.tenant AND campaign=OLD.id AND invalidated_at IS NULL;
  UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='campaign_changed' WHERE tenant=OLD.tenant AND campaign=OLD.id AND invalidated_at IS NULL;
  UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='campaign_changed' WHERE tenant=NEW.tenant AND campaign=NEW.id AND invalidated_at IS NULL;
  UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='campaign_changed' WHERE tenant=NEW.tenant AND campaign=NEW.id AND invalidated_at IS NULL;
END;
CREATE TRIGGER approval_campaign_delete AFTER DELETE ON entities WHEN OLD.kind='campaigns' BEGIN
  UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='campaign_deleted' WHERE tenant=OLD.tenant AND campaign=OLD.id AND invalidated_at IS NULL;
  UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='campaign_deleted' WHERE tenant=OLD.tenant AND campaign=OLD.id AND invalidated_at IS NULL;
END;
-- A contact REPLACE may evict a same-id row owned by another tenant without
-- firing DELETE; invalidate that prior tenant before the eviction occurs.
CREATE TRIGGER approval_contacts_before_insert BEFORE INSERT ON contacts BEGIN
  UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='audience_changed' WHERE tenant IN (SELECT tenant FROM contacts WHERE id=NEW.id OR (tenant=NEW.tenant AND email=NEW.email)) AND invalidated_at IS NULL;
  UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='audience_changed' WHERE tenant IN (SELECT tenant FROM contacts WHERE id=NEW.id OR (tenant=NEW.tenant AND email=NEW.email)) AND invalidated_at IS NULL;
END;
-- UPDATE OR REPLACE can implicitly delete a *different* contact without
-- invoking DELETE triggers. Capture every tenant owning a colliding key while
-- those rows still exist, regardless of recursive_triggers or foreign_keys.
CREATE TRIGGER approval_contacts_before_update_collision BEFORE UPDATE ON contacts BEGIN
  UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='audience_changed' WHERE tenant IN (SELECT tenant FROM contacts WHERE id IS NOT OLD.id AND (id=NEW.id OR (tenant=NEW.tenant AND email=NEW.email))) AND invalidated_at IS NULL;
  UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='audience_changed' WHERE tenant IN (SELECT tenant FROM contacts WHERE id IS NOT OLD.id AND (id=NEW.id OR (tenant=NEW.tenant AND email=NEW.email))) AND invalidated_at IS NULL;
END;
${["contacts", "suppressions"].flatMap((table) => ["INSERT", "UPDATE", "DELETE"].map((action) => {
  const tenant = action === "INSERT" ? "NEW.tenant" : "OLD.tenant";
  return `CREATE TRIGGER approval_${table}_${action.toLowerCase()} AFTER ${action} ON ${table} BEGIN
    UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='audience_changed' WHERE tenant=${tenant} AND invalidated_at IS NULL;
    UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='audience_changed' WHERE tenant=${tenant} AND invalidated_at IS NULL;
  ${action === "UPDATE" ? `UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='audience_changed' WHERE tenant=NEW.tenant AND invalidated_at IS NULL;
  UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='audience_changed' WHERE tenant=NEW.tenant AND invalidated_at IS NULL;` : ""}
  END;`;
})).join("\n")}
CREATE TRIGGER approval_tenant_settings AFTER UPDATE OF settings ON tenants WHEN OLD.settings != NEW.settings BEGIN
  UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='settings_changed' WHERE tenant=OLD.id AND invalidated_at IS NULL;
  UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='settings_changed' WHERE tenant=OLD.id AND invalidated_at IS NULL;
END;
-- A tenant id change can evict the destination tenant on UPDATE OR REPLACE.
-- Invalidate both identities before the implicit delete, independent of FK and
-- recursive trigger settings; the source tenant changes identity even without
-- a collision.
CREATE TRIGGER approval_tenant_before_update_id BEFORE UPDATE OF id ON tenants WHEN OLD.id IS NOT NEW.id BEGIN
  UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='settings_changed' WHERE tenant IN (OLD.id,NEW.id) AND invalidated_at IS NULL;
  UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='settings_changed' WHERE tenant IN (OLD.id,NEW.id) AND invalidated_at IS NULL;
END;
CREATE TRIGGER approval_tenant_before_insert BEFORE INSERT ON tenants BEGIN
  UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='settings_changed' WHERE tenant=NEW.id AND EXISTS(SELECT 1 FROM tenants WHERE id=NEW.id) AND invalidated_at IS NULL;
  UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='settings_changed' WHERE tenant=NEW.id AND EXISTS(SELECT 1 FROM tenants WHERE id=NEW.id) AND invalidated_at IS NULL;
END;
CREATE TRIGGER approval_tenant_delete BEFORE DELETE ON tenants BEGIN
  UPDATE campaign_revisions SET invalidated_at=datetime('now'),invalidation_reason='settings_changed' WHERE tenant=OLD.id AND invalidated_at IS NULL;
  UPDATE campaign_approvals SET invalidated_at=datetime('now'),invalidation_reason='settings_changed' WHERE tenant=OLD.id AND invalidated_at IS NULL;
END;
`;

function contract(db) {
  return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE NOT (type='index' AND sql IS NULL AND substr(name,1,17)='sqlite_autoindex_') AND name != 'schema_migrations' ORDER BY type,name").all();
}

// Ignore SQL formatting only between tokens. String literals and quoted names
// remain byte-for-byte significant: lowercasing or collapsing their whitespace
// can turn a different trigger predicate into an apparently compatible one.
function sqlTokens(sql) {
  const tokens = [];
  const matcher = /\s+|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z_0-9$]*|\d+(?:\.\d+)?|(?:<=|>=|!=|<>|==|\|\||->>|->)|[(),.;=+*/%<>!-]/gy;
  let offset = 0;
  while (offset < sql.length) {
    matcher.lastIndex = offset;
    const match = matcher.exec(sql);
    if (!match) throw new Error("Schema incompatível com versão 0002: DDL não reconhecida");
    const token = match[0];
    offset = matcher.lastIndex;
    if (/^\s+$/.test(token)) continue;
    tokens.push(/^[A-Za-z_]/.test(token) ? token.toUpperCase() : token);
  }
  if (tokens.at(-1) === ";") tokens.pop();
  return tokens;
}

function normalized(rows) {
  return rows.map(({ type, name, tbl_name, sql }) => ({
    type, name, tbl_name,
    sql: sqlTokens(sql),
  }));
}

export default {
  id: "0002", name: "campaign-approval", description: "Revisões e aprovações imutáveis por tenant.",
  reversible: true,
  preflight(db) { assertBaselineCompatible(db); },
  up(db) { db.exec(APPROVAL_SCHEMA_SQL); },
  down(db) {
    const count = db.prepare("SELECT (SELECT COUNT(*) FROM campaign_revisions) + (SELECT COUNT(*) FROM campaign_approvals) + (SELECT COUNT(*) FROM campaign_revision_members) + (SELECT COUNT(*) FROM campaign_job_approvals) AS n").get().n;
    if (count) throw new Error("Rollback recusado: revisões ou aprovações existem; preserve o histórico.");
    const triggers = ["approval_members_populate", "approval_members_insert_lock", "approval_members_no_update", "approval_members_no_delete", "approval_members_validate", "approval_job_membership", "approval_revision_immutable", "approval_record_immutable", "approval_revision_no_delete", "approval_record_no_delete", "approval_revision_no_replace", "approval_record_no_replace", "approval_job_no_replace", "approval_job_no_update", "approval_job_no_delete", "approval_job_content_immutable", "approval_job_no_update_collision", "approval_job_no_delete_content", "approval_job_no_replace_content", "approval_campaign_insert", "approval_campaign_before_update_collision", "approval_campaign_update", "approval_campaign_delete", "approval_contacts_before_insert", "approval_contacts_before_update_collision", "approval_tenant_settings", "approval_tenant_before_update_id", "approval_tenant_before_insert", "approval_tenant_delete", ...["contacts", "suppressions"].flatMap((table) => ["insert", "update", "delete"].map((action) => `approval_${table}_${action}`))];
    for (const trigger of triggers) db.exec(`DROP TRIGGER ${trigger}`);
    db.exec("DROP TABLE campaign_job_approvals; DROP TABLE campaign_approvals; DROP TABLE campaign_revision_members; DROP TABLE campaign_revisions;");
  },
  validateSchema(db) {
    const reference = new DatabaseSync(":memory:");
    try {
      reference.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL);
      if (JSON.stringify(normalized(contract(db))) !== JSON.stringify(normalized(contract(reference)))) {
        throw new Error("Schema incompatível com versão 0002");
      }
    } finally { reference.close(); }
  },
};
