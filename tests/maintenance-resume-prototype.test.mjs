import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_SQL } from "../server/migrations/0001-current-schema.mjs";
import { acquireOperation, activateMaintenance, maintenanceStatus } from "../server/maintenance.mjs";
import { resumePrototype } from "./helpers/maintenance-resume-prototype.mjs";

test("protótipo transacional recusa sessão, geração, gates, lease e evidência inválidos", () => {
  const db = new DatabaseSync(":memory:");
  const session = "a".repeat(64);
  const args = { session, owner: "owner@example.invalid", evidenceDigest: "d".repeat(64), env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" }, verifyFixture: () => true, now: 1000 };
  try {
    db.exec(CURRENT_SCHEMA_SQL);
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "fixture", 0, "{}");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", args.owner, "Owner", "!");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(session, "u", 2000);
    const release = acquireOperation(db, "worker");
    activateMaintenance(db, "fixture");
    args.generation = db.prepare("SELECT value FROM meta WHERE key='posta_maintenance_generation'").get().value;
    assert.throws(() => resumePrototype(db, args), /encerrada/);
    release();
    assert.throws(() => resumePrototype(db, { ...args, session: "b".repeat(64) }), /autorizado/i);
    assert.throws(() => resumePrototype(db, { ...args, generation: "stale" }), /encerrada/);
    assert.throws(() => resumePrototype(db, { ...args, env: { SEND_ENABLED: "false" } }), /encerrada/);
    assert.throws(() => resumePrototype(db, { ...args, verifyFixture: () => false }), /evidência/i);
    assert.equal(maintenanceStatus(db).active, true);
    resumePrototype(db, args);
    assert.equal(maintenanceStatus(db).active, false);
    assert.equal(args.env.SEND_ENABLED, "false");
    assert.equal(args.env.TEST_SEND_ENABLED, "false");
    const audit = db.prepare("SELECT value FROM meta WHERE value LIKE '%resume_test_only%'").get().value;
    assert.equal(JSON.parse(audit).generation, args.generation);
    assert.equal(audit.includes(session), false);
    assert.throws(() => resumePrototype(db, args), /encerrada/);
    activateMaintenance(db, "fixture");
    assert.throws(() => resumePrototype(db, args), /encerrada/);
  } finally { db.close(); }
});

// Processes below receive only paths to newly-created fixtures. They never
// load runtime configuration, create a provider, or operate a production DB.
const fixtureSession = "a".repeat(64);
const fixtureOwner = "owner@example.invalid";
const childScript = `
import { DatabaseSync } from 'node:sqlite';
import { readSync, writeSync } from 'node:fs';
import { resumePrototype } from ${JSON.stringify(new URL("./helpers/maintenance-resume-prototype.mjs", import.meta.url).href)};
import { acquireOperation, activateMaintenance } from ${JSON.stringify(new URL("../server/maintenance.mjs", import.meta.url).href)};
const [path, generation, mode] = process.argv.slice(1);
const db = new DatabaseSync(path);
db.exec('PRAGMA busy_timeout=5000');
try {
  if (mode === 'silent') readSync(0, Buffer.alloc(1), 0, 1, null);
  if (mode === 'early') process.exit(82);
  if (['compete', 'activate', 'lease'].includes(mode)) {
    db.exec('PRAGMA busy_timeout=0');
    try { db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK'); writeSync(1, 'UNEXPECTED_UNLOCKED\\n'); }
    catch (error) {
      if (!/locked|busy/i.test(error.message)) throw error;
      writeSync(1, 'BUSY\\n');
    }
    db.exec('PRAGMA busy_timeout=5000');
  }
  if (mode === 'activate') {
    activateMaintenance(db, 'fixture');
    writeSync(1, 'ACTIVATED\\n');
    process.exit(0);
  }
  if (mode === 'lease') {
    writeSync(1, acquireOperation(db, 'worker') ? 'LEASED\\n' : 'BLOCKED\\n');
    process.exit(0);
  }
  resumePrototype(db, {
    session: 'a'.repeat(64), owner: 'owner@example.invalid', generation,
    evidenceDigest: 'd'.repeat(64), now: 1000,
    env: { SEND_ENABLED:'false', TEST_SEND_ENABLED:'false' },
    verifyFixture: () => {
      if (mode === 'hold') {
        writeSync(1, 'LOCKED\\n');
        readSync(0, Buffer.alloc(1), 0, 1, null);
      }
      return true;
    },
    testHook: (stage) => { if (stage === mode) process.exit(81); },
  });
  writeSync(1, 'RESUMED\\n');
} catch {
  writeSync(1, 'REFUSED\\n');
} finally { db.close(); }
`;

function setupFileFixture() {
  const dir = mkdtempSync(join(tmpdir(), "posta-maintenance-resume-"));
  const path = join(dir, "fixture.sqlite");
  const db = new DatabaseSync(path);
  db.exec(CURRENT_SCHEMA_SQL);
  db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "fixture", 0, "{}");
  db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u", "t", fixtureOwner, "Owner", "!");
  db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(fixtureSession, "u", 2000);
  activateMaintenance(db, "fixture");
  const generation = db.prepare("SELECT value FROM meta WHERE key='posta_maintenance_generation'").get().value;
  db.close();
  return { dir, path, generation };
}

function childResume(path, generation, mode, children) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", childScript, path, generation, mode], { stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => {});
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { output += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, output }));
  });
  done.catch(() => {});
  const handle = { child, done, output: () => output };
  children.push(handle);
  return handle;
}

function bounded(promise, ms = 5000) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Tempo limite do subprocesso.")), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function waitForOutput(handle, text, ms = 5000) {
  if (handle.output().includes(text)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer);
      handle.child.stdout.off("data", onData);
      handle.child.off("close", onClose);
      if (error) reject(error); else resolve();
    };
    const onData = () => { if (handle.output().includes(text)) finish(); };
    const onClose = () => finish(new Error(`Subprocesso encerrou antes de ${text}.`));
    const timer = setTimeout(() => finish(new Error(`Tempo limite aguardando ${text}.`)), ms);
    handle.child.stdout.on("data", onData);
    handle.child.on("close", onClose);
    if (handle.output().includes(text)) finish();
    else if (handle.child.exitCode !== null || handle.child.signalCode !== null) onClose();
  });
}

async function cleanupFixture(dir, children) {
  for (const { child } of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  await bounded(Promise.allSettled(children.map(({ done }) => done)));
  rmSync(dir, { recursive: true, force: true });
}

test("harness limita esperas e encerra todos os subprocessos antes de apagar fixtures", async () => {
  for (const scenario of ["early", "silent", "after-lock", "after-busy"]) {
    const { dir, path, generation } = setupFileFixture();
    const children = [];
    try {
      if (scenario === "early" || scenario === "silent") {
        const child = childResume(path, generation, scenario, children);
        // The early-exit branch tests the close event, not process startup
        // latency; the silent branch retains the short timeout assertion.
        await assert.rejects(waitForOutput(child, "IMPOSSIBLE", scenario === "early" ? 5000 : 250), scenario === "early" ? /encerrou/ : /Tempo limite/);
      } else {
        const first = childResume(path, generation, "hold", children);
        await waitForOutput(first, "LOCKED");
        if (scenario === "after-busy") {
          const second = childResume(path, generation, "compete", children);
          await waitForOutput(second, "BUSY");
        }
        // Simula falha de asserção nas fronteiras sem liberar o lock.
        await assert.rejects(Promise.reject(new Error("falha forçada")), /falha forçada/);
      }
    } finally { await cleanupFixture(dir, children); }
    assert.equal(existsSync(dir), false);
    for (const { child } of children) assert.ok(child.exitCode !== null || child.signalCode !== null);
  }
});

function readFixture(path) {
  const db = new DatabaseSync(path);
  try {
    return {
      status: maintenanceStatus(db),
      audits: db.prepare("SELECT value FROM meta WHERE value LIKE '%resume_test_only%'").all().map((row) => JSON.parse(row.value)),
    };
  } finally { db.close(); }
}

test("duas saídas em processos distintos serializam e registram uma única auditoria", async () => {
  const { dir, path, generation } = setupFileFixture();
  const children = [];
  try {
    const first = childResume(path, generation, "hold", children);
    await waitForOutput(first, "LOCKED");
    const second = childResume(path, generation, "compete", children);
    await waitForOutput(second, "BUSY");
    first.child.stdin.end("x");
    const [a, b] = await bounded(Promise.all([first.done, second.done]));
    assert.equal(a.code, 0);
    assert.match(a.output, /RESUMED/);
    assert.equal(b.code, 0);
    assert.match(b.output, /REFUSED/);
    const snapshot = readFixture(path);
    assert.equal(snapshot.status.active, false);
    assert.equal(snapshot.audits.length, 1);
    assert.equal(snapshot.audits[0].generation, generation);
  } finally {
    await cleanupFixture(dir, children);
  }
});

test("ativação e admissão concorrentes aguardam a transação de saída em outro processo", async () => {
  for (const mode of ["activate", "lease"]) {
    const { dir, path, generation } = setupFileFixture();
    const children = [];
    try {
      const first = childResume(path, generation, "hold", children);
      await waitForOutput(first, "LOCKED");
      const next = childResume(path, generation, mode, children);
      await waitForOutput(next, "BUSY");
      first.child.stdin.end("x");
      const [exited, after] = await bounded(Promise.all([first.done, next.done]));
      assert.match(exited.output, /RESUMED/);
      assert.equal(after.code, 0);
      const snapshot = readFixture(path);
      assert.equal(snapshot.audits.length, 1);
      if (mode === "activate") {
        assert.match(after.output, /ACTIVATED/);
        assert.equal(snapshot.status.active, true);
        assert.equal(snapshot.status.leases, 0);
      } else {
        assert.match(after.output, /LEASED/);
        assert.equal(snapshot.status.active, false);
        assert.equal(snapshot.status.leases, 1);
      }
    } finally {
      await cleanupFixture(dir, children);
    }
  }
});

test("processo encerrado abruptamente antes do commit preserva manutenção e auditoria atômicas", async () => {
  for (const mode of ["after-audit", "after-state", "after-commit"]) {
    const { dir, path, generation } = setupFileFixture();
    const children = [];
    try {
      const result = await bounded(childResume(path, generation, mode, children).done);
      assert.equal(result.code, 81);
      const snapshot = readFixture(path);
      assert.equal(snapshot.status.active, mode !== "after-commit", mode);
      assert.equal(snapshot.audits.length, mode === "after-commit" ? 1 : 0, mode);
      if (mode !== "after-commit") {
        const retry = await bounded(childResume(path, generation, "normal", children).done);
        assert.match(retry.output, /RESUMED/);
        assert.equal(readFixture(path).audits.length, 1);
      } else {
        assert.match((await bounded(childResume(path, generation, "normal", children).done)).output, /REFUSED/);
      }
    } finally { await cleanupFixture(dir, children); }
  }
});

test("lease de nova operação bloqueia geração seguinte até encerramento explícito", () => {
  const { dir, path, generation } = setupFileFixture();
  const db = new DatabaseSync(path);
  const args = { session: fixtureSession, owner: fixtureOwner, generation, evidenceDigest: "d".repeat(64), env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" }, verifyFixture: () => true, now: 1000 };
  try {
    resumePrototype(db, args);
    const release = acquireOperation(db, "worker");
    assert.equal(typeof release, "function");
    activateMaintenance(db, "fixture");
    const next = db.prepare("SELECT value FROM meta WHERE key='posta_maintenance_generation'").get().value;
    assert.notEqual(next, generation);
    assert.throws(() => resumePrototype(db, { ...args, generation: next }), /encerrada/);
    assert.equal(maintenanceStatus(db).leases, 1);
    release();
    resumePrototype(db, { ...args, generation: next });
    assert.equal(maintenanceStatus(db).active, false);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
