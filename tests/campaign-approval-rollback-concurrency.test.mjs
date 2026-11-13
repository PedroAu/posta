import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createStore } from "../server/db.mjs";
import { activateMaintenance } from "../server/maintenance.mjs";
import { createCampaignRevision } from "../server/campaign-approvals.mjs";
import { applyDown, applyUp, captureProtectedState, loadMigrations } from "../server/migrations/runner.mjs";

const safeEnv = { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" };
const fixtureSql = readFileSync("tests/fixtures/legacy-v0.sql", "utf8");

test("runner recusa rollback com histórico e preserva dados representativos", async () => {
  const folder = mkdtempSync(join(tmpdir(), "posta-approval-rollback-"));
  const databasePath = join(folder, "fixture.sqlite");
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(fixtureSql);
    const migrations = (await loadMigrations()).filter((migration) => migration.id <= "0002");
    const options = { db, databasePath, migrations, backupDirectory: join(folder, "backup"), env: safeEnv };
    assert.deepEqual(applyUp(options).applied, ["0001", "0002"]);
    db.prepare("INSERT INTO campaign_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(
      "revision-fixture", "tenant-fixture", "campaign-fixture", "user-fixture", "2026-11-03T00:00:00Z", "version-hash", "audience-hash", JSON.stringify({ audience: { eligible: [{ id: "contact-fixture", email: "contact@example.invalid", name: "Contato Fixture" }] } }), "2026-11-03T00:00:00Z", "2026-11-04T00:00:00Z", null, null,
    );
    db.prepare("INSERT INTO campaign_approvals VALUES(?,?,?,?,?,?,?,?)").run(
      "approval-fixture", "tenant-fixture", "campaign-fixture", "revision-fixture", "user-fixture", "2026-11-03T00:00:00Z", null, null,
    );
    db.prepare("INSERT INTO campaign_job_approvals VALUES(?,?,?,?)").run("job-fixture", "tenant-fixture", "campaign-fixture", "revision-fixture");
    activateMaintenance(db, "fixture");
    const before = captureProtectedState(db);
    assert.throws(() => applyDown(options), /Rollback recusado/);
    assert.deepEqual(captureProtectedState(db), before);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM campaign_revisions").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM campaign_approvals").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM campaign_job_approvals").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get().n, 2);
  } finally { db.close(); rmSync(folder, { recursive: true }); }
});

test("aprovação concorrente em dois processos mantém uma aprovação idempotente", async () => {
  const folder = mkdtempSync(join(tmpdir(), "posta-approval-concurrent-"));
  const databasePath = join(folder, "fixture.sqlite");
  const store = createStore(databasePath);
  const runningChildren = [];
  try {
    const migrations = (await loadMigrations()).filter((migration) => migration.id <= "0002");
    applyUp({ db: store.db, databasePath, migrations, backupDirectory: join(folder, "backup"), env: safeEnv });
    store.db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("tenant", "Empresa", 0, JSON.stringify({ company: "Empresa", address: "Rua Exemplo, 123" }));
    store.addContact("tenant", { name: "Pessoa", email: "pessoa@example.invalid", tag: "Cursos", status: "subscribed", consent: true, source: "fixture" });
    const campaign = store.save("tenant", "campaigns", { name: "Curso", subject: "Convite", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Cursos", blocks: [{ id: "b1", type: "text", content: "Olá", url: "", color: "#45354d" }] });
    const args = { tenant: "tenant", actor: "owner", campaign: campaign.id, purpose: "Curso", windowStart: "2026-11-10T11:00:00Z", windowEnd: "2026-11-10T13:00:00Z", now: Date.parse("2026-11-10T12:00:00Z") };
    const revision = createCampaignRevision(store, args);
    const payload = JSON.stringify({ ...args, revision: revision.id });
    const childCode = `import { createStore } from './server/db.mjs';
import { approveCampaignRevision } from './server/campaign-approvals.mjs';
import { existsSync, writeFileSync } from 'node:fs';
const [path, ready, start, payload] = process.argv.slice(1);
const store = createStore(path); store.db.exec('PRAGMA busy_timeout=10000');
writeFileSync(ready, 'ready');
const until = Date.now()+10000;
while (!existsSync(start)) { if(Date.now()>until) process.exit(9); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10); }
try { process.stdout.write(JSON.stringify(approveCampaignRevision(store, JSON.parse(payload)))); } finally { store.db.close(); }`;
    const start = join(folder, "start");
    const children = [0, 1].map((index) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", childCode, databasePath, join(folder, `ready-${index}`), start, payload], { stdio: ["ignore", "pipe", "pipe"] });
      runningChildren.push(child);
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      return { child, result: once(child, "exit").then(([code]) => ({ code, stdout, stderr })) };
    });
    const readyDeadline = Date.now() + 10000;
    const { existsSync } = await import("node:fs");
    while (!existsSync(join(folder, "ready-0")) || !existsSync(join(folder, "ready-1"))) {
      if (Date.now() > readyDeadline) throw new Error("Processos de teste não ficaram prontos");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    writeFileSync(start, "start");
    const results = await Promise.all(children.map(({ result }) => result));
    for (const result of results) assert.equal(result.code, 0, result.stderr);
    const approvals = results.map(({ stdout }) => JSON.parse(stdout));
    assert.equal(approvals[0].id, approvals[1].id);
    assert.deepEqual(approvals.map((approval) => approval.idempotent).sort(), [false, true]);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM campaign_approvals").get().n, 1);
  } finally {
    for (const child of runningChildren) if (child.exitCode === null && child.signalCode === null) child.kill();
    store.db.close();
    rmSync(folder, { recursive: true });
  }
});
