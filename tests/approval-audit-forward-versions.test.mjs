import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readAudit, readAuditWithCatalog } from "../scripts/approval-audit-readonly.mjs";
import { createStore } from "../server/db.mjs";
import { createCampaignRevision, approveCampaignRevision } from "../server/campaign-approvals.mjs";
import { applyUp, loadMigrations } from "../server/migrations/runner.mjs";
import { activateMaintenance } from "../server/maintenance.mjs";

test("auditoria lê versão forward conhecida e recusa catálogo, schema e sessão divergentes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-audit-forward-"));
  const path = join(dir, "fixture.sqlite");
  const store = createStore(path);
  const session = "a".repeat(64);
  const foreign = "b".repeat(64);
  const now = Date.parse("2026-11-10T12:00:00Z");
  try {
    const base = (await loadMigrations()).filter((migration) => migration.id <= "0002");
    const env = { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" };
    const options = { db: store.db, databasePath: path, backupDirectory: join(dir, "before"), migrations: base, env };
    applyUp(options);
    for (const tenant of ["one", "two"]) {
      store.db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run(tenant, tenant, 0, JSON.stringify({ company: tenant, address: "Rua Exemplo, 123" }));
      store.db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run(`user-${tenant}`, tenant, `${tenant}@example.invalid`, tenant, "fixture");
    }
    store.db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(session, "user-one", now + 10000);
    store.db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(foreign, "user-two", now + 10000);
    store.addContact("one", { name: "Pessoa", email: "pessoa@example.invalid", tag: "Curso", status: "subscribed", consent: true, source: "fixture" });
    const campaign = store.save("one", "campaigns", { name: "Curso", subject: "Convite", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Curso", blocks: [{ id: "b1", type: "text", content: "Olá", url: "", color: "#45354d" }] });
    const args = { tenant: "one", actor: "user-one", campaign: campaign.id, purpose: "Curso", windowStart: "2026-11-10T11:00:00Z", windowEnd: "2026-11-10T13:00:00Z", now };
    const revision = createCampaignRevision(store, args);
    approveCampaignRevision(store, { ...args, revision: revision.id });
    const forward = {
      id: "0003", name: "audit-fixture-forward", description: "Fixture de recuperação forward.", reversible: false,
      checksum: createHash("sha256").update("audit-fixture-forward").digest("hex"),
      // The synthetic correction changes data, not the 0002 schema contract.
      up(db) { db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run("fixture_forward", "completed"); },
      validateSchema(db) { base[1].validateSchema(db); },
    };
    const catalog = [...base, forward];
    assert.equal(activateMaintenance(store.db, "fixture-operator").drained, true);
    applyUp({ ...options, migrations: catalog, backupDirectory: join(dir, "forward") });
    const request = { databasePath: path, session, campaign: campaign.id, revision: revision.id, now };
    const result = await readAuditWithCatalog(request, catalog);
    assert.equal(result.content.subject, "Convite");
    assert.equal(result.approval.actor, "user-one");
    assert.equal(JSON.stringify(result).includes("pessoa@example.invalid"), false);
    await assert.rejects(readAuditWithCatalog({ ...request, session: foreign }, catalog), /indisponível/);
    await assert.rejects(readAuditWithCatalog({ ...request, now: now + 10001 }, catalog), /Sessão inválida/);
    await assert.rejects(readAudit(request), /Schema de auditoria incompatível/);
    await assert.rejects(readAuditWithCatalog(request, [...base, { ...forward, checksum: "0".repeat(64) }]), /Schema de auditoria incompatível/);
    store.db.exec("CREATE TABLE unexpected_schema_object(id TEXT)");
    await assert.rejects(readAuditWithCatalog(request, catalog), /Schema de auditoria incompatível/);
    store.db.exec("DROP TABLE unexpected_schema_object");
    store.db.close();
    const before = createHash("sha256").update(readFileSync(path)).digest("hex");
    await readAuditWithCatalog(request, catalog);
    assert.equal(createHash("sha256").update(readFileSync(path)).digest("hex"), before);
    const ro = new DatabaseSync(path, { readOnly: true });
    try { assert.throws(() => ro.exec("DELETE FROM campaign_revisions"), /readonly/i); } finally { ro.close(); }
  } finally {
    try { store.db.close(); } catch {}
    rmSync(dir, { recursive: true });
  }
});
