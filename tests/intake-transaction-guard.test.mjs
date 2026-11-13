import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createTransactionGuard } from "../server/intake/transaction-guard.mjs";
import { runIntakeTransaction } from "../server/intake/transaction-runner.mjs";

test("transaction runner rejects retained, missing, repeated and asynchronous callbacks", () => {
  const db = new DatabaseSync(":memory:");
  let saved;
  let calls = 0;
  try {
    assert.throws(() => runIntakeTransaction(db, (_db, callback) => { saved = callback; }, () => { calls++; }), /runner unavailable/);
    assert.throws(() => saved(), /runner unavailable/);
    assert.equal(calls, 0);
    assert.throws(() => runIntakeTransaction(db, (_db, callback) => { callback(); return callback(); }, () => { calls++; }), /runner unavailable/);
    assert.equal(calls, 1);
    assert.throws(() => runIntakeTransaction(db, (_db, callback) => { callback(); return Promise.resolve(); }, () => {}), /asynchronous/);
  } finally { db.close(); }
});

test("failed BEGIN does not roll back a transaction the runner did not start", () => {
  const commands = [];
  const db = { exec(command) { commands.push(command); throw new Error("begin unavailable"); } };
  assert.throws(() => runIntakeTransaction(db, undefined, () => assert.fail("operation ran")), /begin unavailable/);
  assert.deepEqual(commands, ["BEGIN IMMEDIATE"]);
});

test("transaction guard rejects forged, stale and cross-instance capabilities", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE x (value TEXT)");
  const verifier = () => ({ valid: true, lockHeld: true, generation: "g1" });
  const first = createTransactionGuard({ verifyFence: verifier });
  const second = createTransactionGuard({ verifyFence: verifier });
  let saved;
  try {
    assert.throws(() => first.commit(db, {}, "persist", () => {}), /capability/);
    first.withAttempt("persist", (cap) => {
      saved = cap;
      assert.throws(() => second.commit(db, cap, "persist", () => {}), /capability/);
      assert.throws(() => first.commit(db, cap, "replay", () => {}), /capability/);
      first.commit(db, cap, "persist", () => db.exec("INSERT INTO x VALUES ('ok')"));
    });
    assert.throws(() => first.commit(db, saved, "persist", () => {}), /capability/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM x").get().n, 1);
  } finally { first.close(); second.close(); db.close(); }
});

test("revocation before commit rolls back; revocation after commit never reports success", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE x (value TEXT)");
  let checks = 0;
  let revokeAt = 3;
  const guard = createTransactionGuard({ verifyFence() { checks++; return { valid: checks !== revokeAt, lockHeld: true, generation: "g" }; } });
  try {
    assert.throws(() => guard.withAttempt("persist", (cap) => guard.commit(db, cap, "persist", () => db.exec("INSERT INTO x VALUES ('rollback')"))), /fencing/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM x").get().n, 0);
    checks = 0; revokeAt = 4;
    assert.throws(() => guard.withAttempt("persist", (cap) => guard.commit(db, cap, "persist", () => db.exec("INSERT INTO x VALUES ('uncertain')"))), /fencing/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM x").get().n, 1);
  } finally { guard.close(); db.close(); }
});
