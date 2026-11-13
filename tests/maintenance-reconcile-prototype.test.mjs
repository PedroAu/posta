import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_SQL } from "../server/migrations/0001-current-schema.mjs";
import { acquireOperation, activateMaintenance, maintenanceStatus } from "../server/maintenance.mjs";
import { createLegacyFixtureReconciler } from "./helpers/maintenance-reconcile-prototype.mjs";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "posta-reconcile-model-"));
  const path = join(dir, "fixture.sqlite");
  const db = new DatabaseSync(path);
  db.exec(CURRENT_SCHEMA_SQL);
  db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "fixture", 0, "{}");
  db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", "owner@example.invalid", "Owner", "!");
  db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("other", "fixture", 0, "{}");
  db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("other-user", "other", "other@example.invalid", "Other", "!");
  db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("colleague", "t", "colleague@example.invalid", "Other", "!");
  const session = "a".repeat(64);
  db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(session, "u", 2000);
  db.prepare("INSERT INTO sessions VALUES(?,?,?)").run("b".repeat(64), "other-user", 2000);
  db.prepare("INSERT INTO sessions VALUES(?,?,?)").run("c".repeat(64), "colleague", 2000);
  db.prepare("INSERT INTO sessions VALUES(?,?,?)").run("d".repeat(64), "u", 999);
  acquireOperation(db, "worker");
  acquireOperation(db, "http");
  activateMaintenance(db, "fixture");
  const leaseKey = db.prepare("SELECT key FROM meta WHERE value='worker' AND key LIKE 'posta_maintenance_lease:%'").get().key;
  const generation = db.prepare("SELECT value FROM meta WHERE key='posta_maintenance_generation'").get().value;
  const input = { session, generation, operationId: "1".repeat(32), leaseKey,
    expectedKind: "worker", evidenceDigest: "d".repeat(64), classify: "external_result_unknown", verifyFixture: () => true };
  return { dir, path, db, input };
}

test("modelo reconcilia somente lease exato, preserva outro e audita idempotentemente", () => {
  const { dir, db, input } = fixture();
  const reconcileLegacyFixture = createLegacyFixtureReconciler(db, { ownerUserId: "u", tenantId: "t", clock: () => 1000 });
  try {
    for (const bad of [{ session: "b".repeat(64), owner: "other@example.invalid", ownerUserId: "other-user", tenantId: "other" }, { session: "c".repeat(64), owner: "colleague@example.invalid" }, { session: "d".repeat(64), now: 0 }, { session: "e".repeat(64) }, { generation: "stale" }, { expectedKind: "http" }, { verifyFixture: () => false }]) {
      assert.throws(() => reconcileLegacyFixture({ ...input, ...bad }));
      assert.equal(maintenanceStatus(db).leases, 2);
    }
    const wrongTenant = createLegacyFixtureReconciler(db, { ownerUserId: "u", tenantId: "other", clock: () => 1000 });
    assert.throws(() => wrongTenant(input), /autorizado/i);
    for (const invalid of [NaN, Infinity, -1, 1.5, 8640000000000001, "1000"]) {
      const badClock = createLegacyFixtureReconciler(db, { ownerUserId: "u", tenantId: "t", clock: () => invalid });
      assert.throws(() => badClock(input), /Relógio inválido/);
      assert.equal(maintenanceStatus(db).leases, 2);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM meta WHERE key LIKE 'fixture_reconciliation:%'").get().n, 0);
    }
    assert.throws(() => createLegacyFixtureReconciler(db, { ownerUserId: "u", tenantId: "t" }), /Contexto inválido/);
    assert.deepEqual(reconcileLegacyFixture(input), { status: "reconciled" });
    assert.equal(maintenanceStatus(db).leases, 1);
    assert.equal(maintenanceStatus(db).active, true);
    assert.deepEqual(reconcileLegacyFixture(input), { status: "already_reconciled" });
    assert.throws(() => reconcileLegacyFixture({ ...input, evidenceDigest: "e".repeat(64) }), /conflitante/);
    const audit = db.prepare("SELECT value FROM meta WHERE key=?").get(`fixture_reconciliation:${input.operationId}`).value;
    assert.equal(JSON.parse(audit).classification, "external_result_unknown");
    assert.equal(audit.includes(input.session), false);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM meta WHERE key LIKE 'fixture_reconciliation:%'").get().n, 1);
    db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(input.leaseKey, input.expectedKind);
    assert.throws(() => reconcileLegacyFixture(input), /reapareceu/);
    assert.equal(maintenanceStatus(db).leases, 2);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("modelo reverte falhas nas duas fronteiras e serializa concorrência em conexões distintas", () => {
  const { dir, path, db, input } = fixture();
  const other = new DatabaseSync(path);
  const reconcile = createLegacyFixtureReconciler(db, { ownerUserId: "u", tenantId: "t", clock: () => 1000 });
  const reconcileOther = createLegacyFixtureReconciler(other, { ownerUserId: "u", tenantId: "t", clock: () => 1000 });
  other.exec("PRAGMA busy_timeout=0");
  try {
    for (const boundary of ["after-audit", "after-delete"]) {
      assert.throws(() => reconcile({ ...input, testHook: (stage) => { if (stage === boundary) throw new Error("falha de fixture"); } }), /falha de fixture/);
      assert.equal(maintenanceStatus(db).leases, 2);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM meta WHERE key LIKE 'fixture_reconciliation:%'").get().n, 0);
    }
    let blocked = false;
    reconcile({ ...input, testHook: (stage) => {
      if (stage === "after-audit") {
        assert.throws(() => reconcileOther(input), /locked|busy/i);
        blocked = true;
      }
    } });
    assert.equal(blocked, true);
    assert.deepEqual(reconcileOther(input), { status: "already_reconciled" });
    assert.equal(maintenanceStatus(other).leases, 1);
  } finally { other.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("sessão que expira enquanto outra conexão mantém o lock não autoriza reconciliação", async () => {
  const { dir, path, db, input } = fixture();
  const marker = join(dir, "lock-release-marker");
  db.exec("PRAGMA busy_timeout=5000");
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    import { writeFileSync } from 'node:fs';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.stdout.write('LOCKED\\n');
    setTimeout(() => { writeFileSync(process.argv[2], 'released'); db.exec('COMMIT'); db.close(); }, 500);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, path, marker], { stdio: ["ignore", "pipe", "pipe"] });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  try {
    const [chunk] = await Promise.race([
      once(child.stdout, "data"),
      new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("Lock fixture indisponível")), 5000); timer.unref(); }),
    ]);
    assert.match(chunk.toString(), /LOCKED/);
    assert.equal(existsSync(marker), false);
    const reconcile = createLegacyFixtureReconciler(db, { ownerUserId: "u", tenantId: "t", clock: () => existsSync(marker) ? 1000 : 0 });
    assert.throws(() => reconcile({ ...input, session: "d".repeat(64), now: 0 }), /autorizado/i);
    assert.equal(await done, 0);
    assert.equal(maintenanceStatus(db).leases, 2);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM meta WHERE key LIKE 'fixture_reconciliation:%'").get().n, 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await done;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
