import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createNonceAllocator } from "../server/intake/envelope.mjs";
import { createSpoolStore } from "../server/intake/spool-store.mjs";

function fixture(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "posta-async-spool-"));
  const db = new DatabaseSync(join(dir, "spool.sqlite"));
  const authority = new DatabaseSync(join(dir, "authority.sqlite"));
  authority.exec("CREATE TABLE operations(seq INTEGER PRIMARY KEY, phase TEXT NOT NULL, state TEXT NOT NULL)");
  createNonceAllocator(db).initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch", prefix: Buffer.from([1, 2, 3, 4]) });
  let held = false;
  let failedPhase = "";
  let pendingPhase = "";
  let release;
  const clock = { now: () => new Date("2026-11-05T12:00:00Z") };
  const keyProvider = {
    activeWrite(_i, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2), keyId: purpose, epochId: "epoch", proof: "fixture" }; },
    readById(_i, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2) }; },
  };
  const withAsyncIdentityLock = async (_id, fn) => {
    if (held) throw new Error("busy");
    held = true;
    try { return await fn({ assertHeld: () => held }); }
    finally { held = false; }
  };
  const asyncTransactionRunner = async ({ phase }, action) => {
    const seq = Number(authority.prepare("INSERT INTO operations(phase,state) VALUES (?, 'PREPARED')").run(phase).lastInsertRowid);
    db.exec("BEGIN IMMEDIATE");
    let value;
    try { value = action(db); db.exec("COMMIT"); }
    catch (error) { db.exec("ROLLBACK"); throw error; }
    if (phase === pendingPhase) await new Promise((resolve) => { release = resolve; });
    if (phase === failedPhase) return { confirmed: false };
    authority.prepare("UPDATE operations SET state='CONFIRMED' WHERE seq=?").run(seq);
    return { confirmed: true, value };
  };
  const store = createSpoolStore({ db, installationId: "fixture", tenantId: "tenant", generationId: "generation", policyVersion: "policy", maxRecords: 20, maxPayloadBytes: 1024, clock, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock: (_id, fn) => fn(), asyncTransactionRunner, withAsyncIdentityLock, ...overrides });
  return { db, authority, store, failAt(phase) { failedPhase = phase; }, pauseAt(phase) { pendingPhase = phase; }, release() { release(); }, close() { db.close(); authority.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const intent = () => ({ kind: "sns", deliveryFields: ["topic", "message"], verifiedDigest: Buffer.alloc(32, 8), plaintext: Buffer.from("person@example.invalid") });

test("awaits external confirmation of each commit before encrypting and returning an internal result", async () => {
  const f = fixture();
  try {
    const input = intent();
    const original = Buffer.from(input.plaintext);
    const pending = f.store.persistAsync(input);
    input.plaintext.fill(0);
    input.deliveryFields[1] = "changed";
    const first = await pending;
    assert.equal(first.status, "persisted");
    assert.deepEqual(f.store.read(first.id), original);
    assert.deepEqual(f.authority.prepare("SELECT phase,state FROM operations ORDER BY seq").all().map((x) => [x.phase, x.state]), [["binding", "CONFIRMED"], ["binding-check", "CONFIRMED"], ["nonce", "CONFIRMED"], ["intent", "CONFIRMED"]]);
    assert.equal((await f.store.persistAsync(intent())).status, "duplicate");
    const conflict = { ...intent(), plaintext: Buffer.from("different"), verifiedDigest: Buffer.alloc(32, 7) };
    assert.equal((await f.store.persistAsync(conflict)).status, "conflict");
    await assert.rejects(f.store.persistAsync(intent()), /quarantined/);
    assert.equal(f.store.status().clean, false);
  } finally { f.close(); }
});

test("an unconfirmed nonce reservation never encrypts or accepts another write", async () => {
  const f = fixture();
  try {
    f.failAt("nonce");
    await assert.rejects(f.store.persistAsync(intent()), /reconciliation/);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 0);
    assert.equal(Buffer.from(f.db.prepare("SELECT counter FROM intake_nonce_epochs").get().counter).readBigUInt64BE(), 1n);
    assert.equal(f.authority.prepare("SELECT state FROM operations WHERE phase='nonce'").get().state, "PREPARED");
    await assert.rejects(f.store.persistAsync(intent()), /reconciliation/);
    assert.throws(() => f.store.persist(intent()), /reconciliation/);
  } finally { f.close(); }
});

test("an unconfirmed intention is preserved but never reported as success", async () => {
  const f = fixture();
  try {
    f.failAt("intent");
    await assert.rejects(f.store.persistAsync(intent()), /reconciliation/);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 1);
    assert.equal(f.authority.prepare("SELECT state FROM operations WHERE phase='intent'").get().state, "PREPARED");
    assert.equal(f.store.status().clean, false);
  } finally { f.close(); }
});

test("a second invocation cannot use the same connection while confirmation is pending", async () => {
  const f = fixture();
  try {
    f.pauseAt("nonce");
    const first = f.store.persistAsync(intent());
    while (!f.authority.prepare("SELECT 1 FROM operations WHERE phase='nonce'").get()) await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(f.store.persistAsync(intent()), /reconciliation/);
    assert.throws(() => f.store.persist(intent()), /reconciliation/);
    f.release();
    assert.equal((await first).status, "persisted");
  } finally { f.close(); }
});

test("an executor cannot retain a callback or report a replaced transaction value", async () => {
  let retained;
  const f = fixture({ asyncTransactionRunner: async (_context, action) => { retained = action; return { confirmed: true, value: undefined }; } });
  try {
    await assert.rejects(f.store.persistAsync(intent()), /reconciliation/);
    assert.throws(() => retained(), /unavailable|reconciliation/);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 0);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_material_guards").get().n, 0);
  } finally { f.close(); }
});

test("an identity lock which releases before its async callback completes cannot report success", async () => {
  let held = false;
  const f = fixture({ withAsyncIdentityLock: (_identity, fn) => {
    held = true;
    fn({ assertHeld: () => held });
    held = false;
    return undefined;
  } });
  try {
    await assert.rejects(f.store.persistAsync(intent()), /unavailable|reconciliation/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 0);
    assert.equal(Buffer.from(f.db.prepare("SELECT counter FROM intake_nonce_epochs").get().counter).readBigUInt64BE(), 0n);
    await assert.rejects(f.store.persistAsync(intent()), /reconciliation/);
  } finally { f.close(); }
});

test("uncertainty during every awaited commit prevents later work or a success result", async () => {
  for (const phase of ["binding", "binding-check", "nonce", "intent"]) {
    const f = fixture();
    try {
      f.pauseAt(phase);
      const pending = f.store.persistAsync(intent());
      // Install a rejection handler immediately so an unexpected failure does
      // not become an unhandled rejection while waiting for the fixture point.
      const outcome = pending.then((value) => ({ value }), (error) => ({ error }));
      let reached = false;
      for (let i = 0; i < 1000; i++) {
        if (f.authority.prepare("SELECT 1 FROM operations WHERE phase=?").get(phase)) { reached = true; break; }
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(reached, true, phase);
      f.store.markUncertain();
      f.release();
      const result = await outcome;
      assert.match(result.error?.message || "", /reconciliation/, phase);
      assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, phase === "intent" ? 1 : 0, phase);
      const nonce = Buffer.from(f.db.prepare("SELECT counter FROM intake_nonce_epochs").get().counter).readBigUInt64BE();
      assert.equal(nonce, ["nonce", "intent"].includes(phase) ? 1n : 0n, phase);
      assert.equal(f.authority.prepare("SELECT COUNT(*) n FROM operations WHERE phase='intent'").get().n, phase === "intent" ? 1 : 0, phase);
      await assert.rejects(f.store.persistAsync(intent()), /reconciliation/);
      assert.throws(() => f.store.persist(intent()), /reconciliation/);
      assert.equal(f.store.status().clean, false);
    } finally { f.close(); }
  }
});

test("uncertainty during a write statement rolls back that transaction before commit", async () => {
  const f = fixture();
  try {
    f.db.function("fixture_mark_uncertain", () => { f.store.markUncertain(); return 0; });
    f.db.exec("CREATE TRIGGER fixture_uncertain AFTER INSERT ON intake_spool_intents BEGIN SELECT fixture_mark_uncertain(); END");
    await assert.rejects(f.store.persistAsync(intent()), /reconciliation/);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 0);
    assert.equal(Buffer.from(f.db.prepare("SELECT counter FROM intake_nonce_epochs").get().counter).readBigUInt64BE(), 1n);
    assert.equal(f.authority.prepare("SELECT state FROM operations WHERE phase='intent'").get().state, "PREPARED");
    assert.equal(f.db.isTransaction, false);
  } finally { f.close(); }
});

test("uncertainty during duplicate or conflict processing never returns a normal result", async () => {
  for (const scenario of ["duplicate", "conflict"]) {
    const f = fixture();
    try {
      assert.equal((await f.store.persistAsync(intent())).status, "persisted");
      const phase = scenario === "duplicate" ? "binding-check" : "conflict";
      f.pauseAt(phase);
      const input = scenario === "duplicate" ? intent() : { ...intent(), plaintext: Buffer.from("different"), verifiedDigest: Buffer.alloc(32, 7) };
      const pending = f.store.persistAsync(input);
      const outcome = pending.then((value) => ({ value }), (error) => ({ error }));
      // The duplicate path already has an earlier binding-check from the first
      // persist, so wait for its second occurrence before marking uncertainty.
      const targetCount = phase === "binding-check" ? 2 : 1;
      let reached = false;
      for (let i = 0; i < 1000; i++) {
        if (f.authority.prepare("SELECT COUNT(*) n FROM operations WHERE phase=?").get(phase).n >= targetCount) { reached = true; break; }
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(reached, true, scenario);
      f.store.markUncertain();
      f.release();
      assert.match((await outcome).error?.message || "", /reconciliation/, scenario);
      const row = f.db.prepare("SELECT state FROM intake_spool_intents").get();
      // The conflict transaction committed before uncertainty was signalled;
      // the quarantine is preserved, not described as rolled back.
      assert.equal(row.state, scenario === "conflict" ? "quarantine" : "pending", scenario);
      await assert.rejects(f.store.persistAsync(intent()), /reconciliation/);
    } finally { f.close(); }
  }
});
