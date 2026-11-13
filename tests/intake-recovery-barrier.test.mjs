import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBarrieredIntake, createRecoveryBarrier } from "../server/intake/recovery-barrier.mjs";
import { createNonceAllocator } from "../server/intake/envelope.mjs";
import { createSpoolStore } from "../server/intake/spool-store.mjs";

function setup(overrides = {}) {
  const db = new DatabaseSync(":memory:");
  const config = {
    db, installationId: "install", storeId: "store", storeGeneration: "generation",
    policyVersion: "policy", clock: { now: () => new Date("2026-11-04T12:00:00Z") },
    withGlobalLock: (fn) => fn(),
    fencingVerifier: { verify: () => ({ valid: true, lockHeld: true, fenceGeneration: "fence-1" }) },
    ...overrides,
  };
  return { db, config, barrier: createRecoveryBarrier(config) };
}

test("durable attempt precedes work and reopening is pessimistic", () => {
  const { db, config, barrier } = setup();
  try {
    assert.deepEqual(barrier.status(), { clean: false, state: "UNCERTAIN" });
    const value = barrier.withAttempt({ proof: "fixture", scope: "persist" }, () => {
      const row = db.prepare("SELECT state,last_attempt,fence_generation FROM intake_recovery_barrier").get();
      assert.equal(row.state, "UNCERTAIN");
      assert.ok(row.last_attempt);
      assert.equal(row.fence_generation, "fence-1");
      return "worked";
    });
    assert.equal(value, "worked");
    db.exec("UPDATE intake_recovery_barrier SET state='CHECKPOINTED'");
    const reopened = createRecoveryBarrier(config);
    assert.deepEqual(reopened.status(), { clean: false, state: "UNCERTAIN" });
    assert.equal(db.prepare("SELECT state FROM intake_recovery_barrier").get().state, "UNCERTAIN");
  } finally { db.close(); }
});

test("missing or changed authority and missing lock prevent work", () => {
  const { db, config } = setup();
  try {
    let ran = false;
    const operation = () => { ran = true; };
    const invalid = createRecoveryBarrier({ ...config, fencingVerifier: { verify: () => ({ valid: false }) } });
    assert.throws(() => invalid.withAttempt({ proof: "x", scope: "persist" }, operation), /blocked/);
    const noLock = createRecoveryBarrier({ ...config, withGlobalLock: () => undefined });
    assert.throws(() => noLock.withAttempt({ proof: "x", scope: "persist" }, operation), /blocked/);
    let count = 0;
    const lost = createRecoveryBarrier({ ...config, fencingVerifier: { verify: () => ({ valid: true, lockHeld: true, fenceGeneration: ++count === 1 ? "one" : "two" }) } });
    assert.throws(() => lost.withAttempt({ proof: "x", scope: "persist" }, operation), /blocked/);
    assert.equal(ran, false);
  } finally { db.close(); }
});

test("loss of authority during work prevents a success result and invalidates the capability", () => {
  let valid = true;
  const { db, barrier } = setup({ fencingVerifier: { verify: () => ({ valid, lockHeld: valid, fenceGeneration: "fence-1" }) } });
  try {
    let saved;
    assert.throws(() => barrier.withAttempt({ proof: "fixture", scope: "persist" }, ({ assertFence }) => {
      saved = assertFence;
      valid = false;
      return "success";
    }), /blocked/);
    valid = true;
    assert.throws(() => saved(), /fencing unavailable/);
    assert.equal(db.prepare("SELECT state FROM intake_recovery_barrier").get().state, "UNCERTAIN");
  } finally { db.close(); }
});

test("declared asynchronous callbacks are refused before invocation but Promise continuations cannot be cancelled", async () => {
  const { db, barrier, config } = setup();
  try {
    let invoked = false;
    const asyncOperation = async () => { invoked = true; };
    assert.throws(() => barrier.withAttempt({ proof: "fixture", scope: "persist" }, asyncOperation), /invalid recovery attempt/);
    assert.throws(() => barrier.withAttempt({ proof: "fixture", scope: "persist" }, asyncOperation.bind(null)), /invalid recovery attempt/);
    assert.throws(() => createRecoveryBarrier({ ...config, withGlobalLock: async () => { invoked = true; } }), /invalid recovery configuration/);
    assert.equal(invoked, false);
    // A normal function can hide async work. The result is blocked but the
    // scheduled continuation is not cancelled; never expose this callback to
    // a consumer or treat this primitive as an operational capability guard.
    assert.throws(() => barrier.withAttempt({ proof: "fixture", scope: "persist" }, () => Promise.resolve().then(() => { invoked = true; })), /recovery attempt blocked/);
    await Promise.resolve();
    assert.equal(invoked, true);
    assert.deepEqual(barrier.status(), { clean: false, state: "UNCERTAIN" });
  } finally { db.close(); }
});

test("a global lock callback retained without execution cannot run after the attempt fails", () => {
  let saved;
  const { db, barrier } = setup({ withGlobalLock: (fn) => { saved = fn; } });
  try {
    let ran = false;
    assert.throws(() => barrier.withAttempt({ proof: "fixture", scope: "persist" }, () => { ran = true; }), /blocked/);
    assert.throws(() => saved(), /global lock unavailable/);
    assert.equal(ran, false);
    assert.equal(db.prepare("SELECT last_attempt FROM intake_recovery_barrier").get().last_attempt, "");
  } finally { db.close(); }
});

test("commit boundary can fail closed if the fence changes inside the operation", () => {
  let generation = "one";
  const { db, barrier } = setup({ fencingVerifier: { verify: () => ({ valid: true, lockHeld: true, fenceGeneration: generation }) } });
  try {
    db.exec("CREATE TABLE fixture_work(value TEXT)");
    assert.throws(() => barrier.withAttempt({ proof: "fixture", scope: "replay" }, ({ assertFence }) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT INTO fixture_work VALUES(?)").run("synthetic");
        generation = "two";
        assertFence();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }), /blocked/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM fixture_work").get().n, 0);
  } finally { db.close(); }
});

test("failed attempt commit blocks work and reopening remains uncertain", () => {
  const { db, config, barrier } = setup();
  try {
    db.exec("CREATE TRIGGER fail_attempt BEFORE UPDATE ON intake_recovery_barrier BEGIN SELECT RAISE(ABORT,'fixture secret'); END");
    let ran = false;
    assert.throws(() => barrier.withAttempt({ proof: "x", scope: "replay" }, () => { ran = true; }), /^Error: recovery attempt blocked$/);
    assert.equal(ran, false);
    db.exec("DROP TRIGGER fail_attempt");
    assert.deepEqual(createRecoveryBarrier(config).status(), { clean: false, state: "UNCERTAIN" });
    assert.throws(() => createRecoveryBarrier({ ...config, storeGeneration: "other" }), /opening failed/);
  } finally { db.close(); }
});

test("revocation after the attempt update rolls back before its commit", () => {
  const raw = new DatabaseSync(":memory:");
  let active = false;
  let held = true;
  const db = {
    get isTransaction() { return raw.isTransaction; },
    exec(sql) { return raw.exec(sql); },
    prepare(sql) {
      const statement = raw.prepare(sql);
      if (!sql.startsWith("UPDATE intake_recovery_barrier SET state='UNCERTAIN'")) return statement;
      return { run(...args) { const result = statement.run(...args); if (active) held = false; return result; } };
    },
  };
  const { barrier } = setup({ db, fencingVerifier: { verify: () => ({ valid: held, lockHeld: held, fenceGeneration: "one" }) } });
  try {
    active = true;
    let ran = false;
    assert.throws(() => barrier.withAttempt({ proof: "synthetic", scope: "persist" }, () => { ran = true; }), /blocked/);
    assert.equal(ran, false);
    assert.equal(raw.prepare("SELECT last_attempt FROM intake_recovery_barrier").get().last_attempt, "");
    assert.equal(raw.isTransaction, false);
    assert.deepEqual(barrier.status(), { clean: false, state: "UNCERTAIN" });
  } finally { raw.close(); }
});

test("revocation immediately after a confirmed attempt commit blocks work without claiming rollback", () => {
  const raw = new DatabaseSync(":memory:");
  let active = false;
  let held = true;
  const db = {
    get isTransaction() { return raw.isTransaction; },
    exec(sql) { const result = raw.exec(sql); if (active && sql === "COMMIT") held = false; return result; },
    prepare(sql) { return raw.prepare(sql); },
  };
  const { barrier } = setup({ db, fencingVerifier: { verify: () => ({ valid: held, lockHeld: held, fenceGeneration: "one" }) } });
  try {
    active = true;
    let ran = false;
    assert.throws(() => barrier.withAttempt({ proof: "synthetic", scope: "persist" }, () => { ran = true; }), /blocked/);
    assert.equal(ran, false);
    assert.ok(raw.prepare("SELECT last_attempt FROM intake_recovery_barrier").get().last_attempt);
    assert.deepEqual(barrier.status(), { clean: false, state: "UNCERTAIN" });
  } finally { raw.close(); }
});

test("a separate process reopens pessimistically and does not reuse a checkpoint", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-recovery-barrier-"));
  const path = join(dir, "fixture.sqlite");
  const db = new DatabaseSync(path);
  try {
    const { barrier } = setup({ db });
    barrier.withAttempt({ proof: "synthetic", scope: "persist" }, () => {});
    db.exec("UPDATE intake_recovery_barrier SET state='CHECKPOINTED'");
    db.close();
    const moduleUrl = new URL("../server/intake/recovery-barrier.mjs", import.meta.url).href;
    const script = `import {DatabaseSync} from "node:sqlite";
      import {createRecoveryBarrier} from ${JSON.stringify(moduleUrl)};
      const db = new DatabaseSync(process.argv[1]);
      const barrier = createRecoveryBarrier({db,installationId:"install",storeId:"store",storeGeneration:"generation",policyVersion:"policy",clock:{now:()=>new Date()},withGlobalLock:(fn)=>fn(),fencingVerifier:{verify:()=>({valid:true,lockHeld:true,fenceGeneration:"synthetic"})}});
      process.stdout.write(JSON.stringify(barrier.status())); db.close();`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, path], { encoding: "utf8", timeout: 10000 });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { clean: false, state: "UNCERTAIN" });
  } finally {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true });
  }
});

test("test composition routes persist and replay through the durable attempt", () => {
  const { db, barrier } = setup();
  try {
    const scopes = [];
    const api = createBarrieredIntake({
      barrier, proof: "synthetic",
      spoolStore: { persist: (value) => { scopes.push("persist"); return value; } },
      replayer: { replay: (value) => { scopes.push("replay"); return value; } },
    });
    assert.equal(api.persist("one"), "one");
    assert.equal(api.replay("two"), "two");
    assert.deepEqual(scopes, ["persist", "replay"]);
    assert.deepEqual(api.status(), { clean: false });
    const last = db.prepare("SELECT last_attempt FROM intake_recovery_barrier").get();
    assert.ok(last.last_attempt);
  } finally { db.close(); }
});

test("real spool persist is executed only after fenced attempt commits", () => {
  const { db, barrier } = setup();
  try {
    createNonceAllocator(db).initialize({ installationId: "install", purpose: "payload", epochId: "epoch", prefix: Buffer.from([1, 2, 3, 4]) });
    const spoolStore = createSpoolStore({
      db, installationId: "install", tenantId: "tenant", generationId: "generation", policyVersion: "policy",
      maxRecords: 10, maxPayloadBytes: 200, clock: { now: () => new Date("2026-11-04T12:00:00Z") },
      keyProvider: {
        activeWrite(_id, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2), keyId: purpose, epochId: "epoch", proof: "fake" }; },
        readById() { return { key: Buffer.alloc(32, 1) }; },
      },
      attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) },
      withIdentityLock: (_id, fn) => fn(),
    });
    const api = createBarrieredIntake({ barrier, spoolStore, replayer: { replay() {} }, proof: "synthetic" });
    const result = api.persist({ kind: "unsubscribe", deliveryFields: ["test-token"], verifiedDigest: Buffer.alloc(32, 7), plaintext: Buffer.from("fixture") });
    assert.equal(result.status, "persisted");
    assert.ok(db.prepare("SELECT last_attempt FROM intake_recovery_barrier").get().last_attempt);
    assert.deepEqual(api.status(), { clean: false });
  } finally { db.close(); }
});

test("recovery inspection authenticates every stored envelope but never grants clean", () => {
  let keyAvailable = true;
  let fenceAvailable = true;
  const { db, barrier } = setup({ fencingVerifier: { verify: () => ({ valid: fenceAvailable, lockHeld: fenceAvailable, fenceGeneration: "fence-1" }) } });
  try {
    createNonceAllocator(db).initialize({ installationId: "install", purpose: "payload", epochId: "epoch", prefix: Buffer.from([1, 2, 3, 4]) });
    const spoolStore = createSpoolStore({
      db, installationId: "install", tenantId: "tenant", generationId: "generation", policyVersion: "policy",
      maxRecords: 10, maxPayloadBytes: 200, clock: { now: () => new Date("2026-11-04T12:00:00Z") },
      keyProvider: {
        activeWrite(_id, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2), keyId: purpose, epochId: "epoch", proof: "fake" }; },
        readById() { if (!keyAvailable) throw new Error("sensitive fixture"); return { key: Buffer.alloc(32, 1) }; },
      },
      attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) },
      withIdentityLock: (_id, fn) => fn(),
    });
    const api = createBarrieredIntake({ barrier, spoolStore, replayer: { replay() {} }, proof: "synthetic" });
    const one = api.persist({ kind: "unsubscribe", deliveryFields: ["one"], verifiedDigest: Buffer.alloc(32, 7), plaintext: Buffer.from("first fixture") });
    api.persist({ kind: "unsubscribe", deliveryFields: ["two"], verifiedDigest: Buffer.alloc(32, 8), plaintext: Buffer.from("second fixture") });
    assert.deepEqual(api.inspectPresentEnvelopes(), { presentEnvelopesAuthenticated: true, clean: false });
    const original = db.prepare("SELECT tag FROM intake_spool_intents WHERE id=?").get(one.id).tag;
    // These fields and record completeness are outside envelope authentication.
    db.prepare("UPDATE intake_spool_intents SET state='applied', delivery=zeroblob(32), digest=zeroblob(32) WHERE id=?").run(one.id);
    assert.deepEqual(api.inspectPresentEnvelopes(), { presentEnvelopesAuthenticated: true, clean: false });
    db.prepare("UPDATE intake_spool_intents SET tag=? WHERE id=?").run(Buffer.alloc(16), one.id);
    assert.throws(() => api.inspectPresentEnvelopes(), /^Error: recovery attempt blocked$/);
    assert.equal(db.isTransaction, false);
    db.prepare("UPDATE intake_spool_intents SET tag=? WHERE id=?").run(original, one.id);
    keyAvailable = false;
    assert.throws(() => api.inspectPresentEnvelopes(), /^Error: recovery attempt blocked$/);
    keyAvailable = true;
    fenceAvailable = false;
    assert.throws(() => api.inspectPresentEnvelopes(), /^Error: recovery attempt blocked$/);
    fenceAvailable = true;
    assert.deepEqual(api.status(), { clean: false });
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM intake_spool_intents").get().count, 2);
    db.exec("DELETE FROM intake_spool_intents");
    // Empty snapshot authenticates vacuously and never proves completeness.
    assert.deepEqual(api.inspectPresentEnvelopes(), { presentEnvelopesAuthenticated: true, clean: false });
  } finally { db.close(); }
});

test("inspection rejects revocation inside envelope scan and releases the transaction", () => {
  let held = true;
  let scanning = false;
  const { db, barrier } = setup({ fencingVerifier: { verify: () => ({ valid: held, lockHeld: held, fenceGeneration: "fence-1" }) } });
  try {
    createNonceAllocator(db).initialize({ installationId: "install", purpose: "payload", epochId: "epoch", prefix: Buffer.from([1, 2, 3, 4]) });
    const spoolStore = createSpoolStore({
      db, installationId: "install", tenantId: "tenant", generationId: "generation", policyVersion: "policy",
      maxRecords: 10, maxPayloadBytes: 200, clock: { now: () => new Date("2026-11-04T12:00:00Z") },
      keyProvider: {
        activeWrite(_id, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2), keyId: purpose, epochId: "epoch", proof: "fake" }; },
        readById() { if (scanning) held = false; return { key: Buffer.alloc(32, 1) }; },
      },
      attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) },
      withIdentityLock: (_id, fn) => fn(),
    });
    const api = createBarrieredIntake({ barrier, spoolStore, replayer: { replay() {} }, proof: "synthetic" });
    api.persist({ kind: "unsubscribe", deliveryFields: ["one"], verifiedDigest: Buffer.alloc(32, 7), plaintext: Buffer.from("fixture") });
    scanning = true;
    assert.throws(() => api.inspectPresentEnvelopes(), /^Error: recovery attempt blocked$/);
    assert.equal(db.isTransaction, false);
    assert.equal(db.prepare("SELECT state FROM intake_recovery_barrier").get().state, "UNCERTAIN");
    assert.deepEqual(api.status(), { clean: false });
  } finally { db.close(); }
});
