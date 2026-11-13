import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "./helpers/app-fixture.mjs";
import { activateMaintenance, acquireOperation, maintenanceStatus } from "../server/maintenance.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { queueFixture, grantFixtureConsent } from "./helpers/queue-fixture.mjs";
import { run as maintenanceControl } from "../scripts/maintenance-control.mjs";

test("manutenção durável bloqueia novos ingressos e claims enquanto uma chamada em voo drena", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-maintenance-"));
  const path = join(dir, "fixture.sqlite");
  let release, entered, fixture, control;
  const started = new Promise((resolve) => { entered = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  let sends = 0;
  try {
    fixture = await queueFixture({ dbPath: path, transport: { async sendMail(message) { sends++; entered(); await blocked; return { accepted: [message.to], messageId: "synthetic" }; } } });
    fixture.store.db.exec(APPROVAL_SCHEMA_SQL);
    grantFixtureConsent(fixture, 'fixture');
    const url = `/api/campaigns/${fixture.campaign.id}/revisions`;
    const review = await fixture.request(url, "POST", { purpose: "fixture", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
    assert.equal(review.status, 201);
    assert.equal((await fixture.request(`${url}/${review.data.id}/approve`, "POST", {})).status, 200);
    assert.equal((await fixture.control("send")).status, 200);
    const work = fixture.tick();
    await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error("barreira não atingida")), 5000))]);
    control = new DatabaseSync(path);
    const active = activateMaintenance(control, "fixture-operator");
    assert.equal(active.active, true);
    assert.equal(active.drained, false);
    assert.equal(active.processing, 1);
    assert.ok(active.leases >= 1);
    assert.equal((await fixture.request("/api/contacts", "POST", { name: "não gravar" })).status, 503);
    await fixture.tick();
    assert.equal(sends, 1);
    release();
    await work;
    assert.equal(sends, 1);
    assert.equal(maintenanceStatus(control).drained, true);
    assert.equal(fixture.jobs().filter((job) => job.status === "accepted").length, 1);
    assert.equal(fixture.jobs().filter((job) => job.status === "queued").length, 2);
    await fixture.close(); fixture = undefined;
    const restarted = createApp({ dbPath: path, env: { NODE_ENV: "test", EMAIL_PROVIDER: "invalid" } });
    try {
      assert.equal(restarted.startedInMaintenance, true);
      assert.equal(restarted.emailProvider, undefined);
      await restarted.tick();
      assert.equal(maintenanceStatus(restarted.store.db).active, true);
      assert.equal(restarted.store.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='queued'").get().n, 2);
    } finally { restarted.store.db.close(); }
  } finally {
    release?.();
    control?.close();
    if (fixture) await fixture.close();
    rmSync(dir, { recursive: true });
  }
});

test("lease deixado por processo interrompido impede declarar drenagem", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-maintenance-lease-"));
  const path = join(dir, "fixture.sqlite");
  let instance, other;
  try {
    instance = createApp({ dbPath: path, env: { NODE_ENV: "test", SEND_ENABLED: "false" } });
    other = new DatabaseSync(path);
    assert.equal(typeof acquireOperation(other, "worker"), "function");
    assert.equal(activateMaintenance(instance.store.db).drained, false);
    other.close(); other = undefined;
    assert.equal(maintenanceStatus(instance.store.db).leases, 1);
    assert.equal(maintenanceStatus(instance.store.db).drained, false);
    assert.equal(acquireOperation(instance.store.db, "http"), null);
  } finally {
    other?.close();
    instance?.store.db.close();
    rmSync(dir, { recursive: true });
  }
});

test("CLI exige banco explícito e estado inválido falha fechado", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-maintenance-cli-"));
  const path = join(dir, "fixture.sqlite");
  let instance;
  try {
    instance = createApp({ dbPath: path, env: { NODE_ENV: "test", SEND_ENABLED: "false" } });
    assert.throws(() => maintenanceControl(["activate"]), /Uso/);
    assert.equal(maintenanceControl(["status", "--db", path]).active, false);
    assert.equal(maintenanceControl(["activate", "--db", path, "--actor", "operator"]).active, true);
    assert.equal(maintenanceControl(["status", "--db", path]).drained, true);
    instance.store.db.prepare("UPDATE meta SET value=? WHERE key=?").run("unexpected", "posta_maintenance_state");
    assert.throws(() => maintenanceControl(["status", "--db", path]), /inválido/);
    assert.throws(() => acquireOperation(instance.store.db, "http"), /inválido/);
  } finally {
    instance?.store.db.close();
    rmSync(dir, { recursive: true });
  }
});

test("reinício em manutenção não regenera chave nem executa recuperação de jobs", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-maintenance-startup-"));
  const path = join(dir, "fixture.sqlite");
  let instance;
  try {
    instance = createApp({ dbPath: path, env: { NODE_ENV: "test" } });
    instance.store.db.prepare("DELETE FROM meta WHERE key='signing_key'").run();
    instance.store.db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run("job", "tenant", "campaign", "contact", "test@example.invalid", "processing", "local", "", "", "{}", "", "token", "2026-01-01T00:00:00Z");
    activateMaintenance(instance.store.db, "fixture");
    instance.store.db.close();
    instance = createApp({ dbPath: path, env: { NODE_ENV: "test", EMAIL_PROVIDER: "invalid" } });
    assert.equal(instance.startedInMaintenance, true);
    assert.equal(instance.emailProvider, undefined);
    assert.equal(instance.store.db.prepare("SELECT 1 FROM meta WHERE key='signing_key'").get(), undefined);
    assert.equal(instance.store.db.prepare("SELECT status FROM jobs WHERE id='job'").get().status, "processing");
    assert.equal(maintenanceStatus(instance.store.db).drained, false);
  } finally {
    instance?.store.db.close();
    rmSync(dir, { recursive: true });
  }
});
