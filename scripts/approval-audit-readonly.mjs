#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { inspectDatabase, loadMigrations } from "../server/migrations/runner.mjs";

// Standalone audit reader: no application bootstrap, scheduler or provider.
export async function readAudit({ databasePath, session, campaign, revision, now = Date.now() }) {
  return readAuditWithCatalog({ databasePath, session, campaign, revision, now }, await loadMigrations());
}

// Trusted in-process seam for exercising future migration contracts with isolated
// fixtures. The CLI always calls readAudit and never accepts a catalog or path.
export async function readAuditWithCatalog({ databasePath, session, campaign, revision, now = Date.now() }, migrations) {
  if (!databasePath || typeof session !== "string" || !/^[a-f0-9]{64}$/.test(session) || !campaign || !revision || !Number.isFinite(now)) {
    throw new Error("Parâmetros de auditoria inválidos");
  }
  const db = new DatabaseSync(resolve(databasePath), { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const state = inspectDatabase(db, migrations, {});
    if (!state.databaseValid || !state.migrations.applied.includes("0002")) throw new Error("Schema de auditoria incompatível");
    const user = db.prepare("SELECT users.tenant FROM sessions JOIN users ON users.id=sessions.user JOIN tenants ON tenants.id=users.tenant WHERE sessions.token=? AND sessions.expires>?").get(session, now);
    if (!user) throw new Error("Sessão inválida");
    const row = db.prepare("SELECT id,campaign,created_by,created_at,version_hash,audience_hash,payload,invalidated_at,invalidation_reason FROM campaign_revisions WHERE tenant=? AND campaign=? AND id=?").get(user.tenant, campaign, revision);
    if (!row) throw new Error("Revisão indisponível");
    const approval = db.prepare("SELECT id,actor,approved_at,invalidated_at,invalidation_reason FROM campaign_approvals WHERE tenant=? AND campaign=? AND revision=?").get(user.tenant, campaign, revision) || null;
    const payload = JSON.parse(row.payload);
    const { name, subject, preheader, senderName, senderEmail, replyTo, audienceMode, audienceName, segment, blocks } = payload.content;
    const result = { id: row.id, campaign: row.campaign, createdBy: row.created_by, createdAt: row.created_at, versionHash: row.version_hash, audienceHash: row.audience_hash, invalidatedAt: row.invalidated_at, invalidationReason: row.invalidation_reason, approval, window: payload.window, content: { name, subject, preheader, senderName, senderEmail, replyTo, audienceMode, audienceName, segment, blocks }, counts: { requested: payload.audience.requested.length, eligible: payload.audience.eligible.length, excluded: payload.audience.excluded.length } };
    db.exec("COMMIT");
    return result;
  } finally { db.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [databasePath, campaign, revision, ...extra] = process.argv.slice(2);
    if (extra.length) throw new Error("Argumentos inválidos");
    const input = JSON.parse(readFileSync(0, "utf8"));
    process.stdout.write(`${JSON.stringify(await readAudit({ databasePath, campaign, revision, session: input.session }))}\n`);
  } catch {
    process.stderr.write("Auditoria recusada; confira schema, sessão e permissões.\n");
    process.exitCode = 1;
  }
}
