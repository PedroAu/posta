import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createNonceAllocator } from "../server/intake/envelope.mjs";
import { createRecoveryBarrier } from "../server/intake/recovery-barrier.mjs";
import { createTransactionGuard } from "../server/intake/transaction-guard.mjs";

test("transações sensíveis recusam conexão sem isTransaction antes de executar SQL", () => {
  const raw = new DatabaseSync(":memory:");
  // Simulate an older node:sqlite connection without the required property;
  // don't override the native getter, which is non-configurable in Node 22.
  const db = { exec: raw.exec.bind(raw), prepare: raw.prepare.bind(raw) };
  try {
    assert.throws(() => createNonceAllocator(db), /independent transaction/);
    assert.throws(() => createRecoveryBarrier({
      db, installationId: "fixture", storeId: "fixture", storeGeneration: "v1", policyVersion: "v1",
      clock: { now: () => new Date(0) }, withGlobalLock: (fn) => fn(),
      fencingVerifier: { verify: () => ({ valid: true, lockHeld: true, fenceGeneration: "v1" }) },
    }), /invalid recovery configuration/);
    const guard = createTransactionGuard({ verifyFence: () => ({ valid: true, lockHeld: true, generation: "v1" }) });
    assert.throws(() => guard.withAttempt("fixture", (cap) => guard.commit(db, cap, "fixture", () => db.exec("CREATE TABLE must_not_exist(x)"))), /invalid transaction capability/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('intake_nonce_epochs','intake_recovery_barrier','must_not_exist')").get().n, 0);
  } finally { raw.close(); }
});
