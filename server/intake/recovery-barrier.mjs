// Experimental internal primitive for ADR-012. No HTTP, worker or operational
// fencing authority is installed by this module. It never grants cutover.
import { randomUUID } from "node:crypto";
import { types } from "node:util";

const asyncFunctionPrototype = Object.getPrototypeOf(async () => {});
function declaredAsync(fn) {
  return types.isAsyncFunction(fn) || Object.getPrototypeOf(fn) === asyncFunctionPrototype;
}

function text(value) {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 512;
}

function synchronous(value) {
  if (value && typeof value.then === "function") throw new Error("asynchronous dependency unsupported");
  return value;
}

/**
 * Trusted composition only: the caller must supply a genuine global lock and
 * authority independent of this database. The callbacks are NOT evidence of
 * a real lock or authority; tests can only exercise protocol sequencing.
 * No clean/cutover capability is exposed until the full ADR-012 is integrated.
 */
export function createRecoveryBarrier({ db, installationId, storeId, storeGeneration, policyVersion, clock, withGlobalLock, fencingVerifier }) {
  if (!db || db.isTransaction !== false || ![installationId, storeId, storeGeneration, policyVersion].every(text) || typeof clock?.now !== "function" || typeof withGlobalLock !== "function" || typeof fencingVerifier?.verify !== "function" || [clock.now, withGlobalLock, fencingVerifier.verify].some(declaredAsync)) throw new Error("invalid recovery configuration");
  db.exec("CREATE TABLE IF NOT EXISTS intake_recovery_barrier (installation TEXT PRIMARY KEY, store_id TEXT NOT NULL, store_generation TEXT NOT NULL, policy TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('UNCERTAIN','RECONCILING','CHECKPOINTED')), fence_generation TEXT NOT NULL, last_attempt TEXT NOT NULL, updated_at TEXT NOT NULL)");
  // A fresh process cannot reuse an earlier decision, even after clean close.
  // Initialization is deliberately independent of any claimed external proof.
  try {
    const timestamp = clock.now();
    if (!(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime())) throw new Error("clock unavailable");
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT store_id,store_generation,policy FROM intake_recovery_barrier WHERE installation=?").get(installationId);
    if (row && (row.store_id !== storeId || row.store_generation !== storeGeneration || row.policy !== policyVersion)) throw new Error("recovery context mismatch");
    db.prepare("INSERT INTO intake_recovery_barrier VALUES(?,?,?,?, 'UNCERTAIN', '', '', ?) ON CONFLICT(installation) DO UPDATE SET state='UNCERTAIN',fence_generation='',last_attempt='',updated_at=excluded.updated_at").run(installationId, storeId, storeGeneration, policyVersion, timestamp.toISOString());
    db.exec("COMMIT");
  } catch {
    try { db.exec("ROLLBACK"); } catch {}
    throw new Error("recovery opening failed");
  }

  function verify(proof, scope) {
    let result;
    try { result = synchronous(fencingVerifier.verify({ proof, installationId, storeId, storeGeneration, policyVersion, scope })); }
    catch { throw new Error("fencing unavailable"); }
    if (!result || result.valid !== true || result.lockHeld !== true || !text(result.fenceGeneration)) throw new Error("fencing unavailable");
    return result.fenceGeneration;
  }

  function withAttempt({ proof, scope }, operation) {
    // Reject declared async callbacks before invoking them. A regular callback
    // can still schedule work or return a Promise; observing that Promise does
    // not cancel its continuation. Trusted composition must prevent such use.
    if (!text(scope) || typeof operation !== "function" || declaredAsync(operation) || db.isTransaction !== false) throw new Error("invalid recovery attempt");
    let calls = 0;
    let acceptingLockCallback = true;
    let result;
    try {
      result = synchronous(withGlobalLock(() => {
        if (!acceptingLockCallback || ++calls !== 1) throw new Error("global lock unavailable");
        const fenceGeneration = verify(proof, scope);
        const timestamp = clock.now();
        if (!(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime())) throw new Error("clock unavailable");
        db.exec("BEGIN IMMEDIATE");
        try {
          const updated = db.prepare("UPDATE intake_recovery_barrier SET state='UNCERTAIN',fence_generation=?,last_attempt=?,updated_at=? WHERE installation=? AND store_id=? AND store_generation=? AND policy=?").run(fenceGeneration, randomUUID(), timestamp.toISOString(), installationId, storeId, storeGeneration, policyVersion);
          if (updated.changes !== 1) throw new Error("recovery context mismatch");
          // The authority must still match at the transaction boundary. This
          // detects revocation before COMMIT; it cannot close the gap between
          // this check and COMMIT without a non-revocable lock or DB fencing.
          if (verify(proof, scope) !== fenceGeneration) throw new Error("fencing unavailable");
          db.exec("COMMIT");
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch {}
          throw error;
        }
        // Verify the held authority again after the durable attempt and before
        // entering the operation; on uncertainty never start the operation.
        let active = true;
        const assertFence = () => {
          if (!active || verify(proof, scope) !== fenceGeneration) throw new Error("fencing unavailable");
        };
        assertFence();
        try {
          // Critical sections can use this check immediately before each commit.
          // It is a sequencing aid, not a substitute for a real lock authority.
          const value = synchronous(operation(Object.freeze({ assertFence })));
          assertFence();
          return value;
        } finally {
          active = false;
        }
      }));
    } catch {
      throw new Error("recovery attempt blocked");
    } finally {
      acceptingLockCallback = false;
    }
    if (calls !== 1) throw new Error("recovery attempt blocked");
    return result;
  }

  function status() {
    // Neither a local row nor a caller-provided fake can prove source coverage,
    // external authority, or a held lock to arbitrary consumers.
    return { clean: false, state: "UNCERTAIN" };
  }
  return Object.freeze({ withAttempt, status });
}

// Optional trusted composition for local tests. The older spool/replay APIs are
// still directly reachable, so the existence of this wrapper alone is NOT proof
// that all callers use the barrier. Do not wire it to real ingress or a worker.
export function createBarrieredIntake({ barrier, spoolStore, replayer, proof }) {
  if (typeof barrier?.withAttempt !== "function" || typeof spoolStore?.persist !== "function" || typeof replayer?.replay !== "function" || proof == null) throw new Error("invalid recovery composition");
  return Object.freeze({
    persist(intent) {
      return barrier.withAttempt({ proof, scope: "persist" }, () => spoolStore.persist(intent));
    },
    replay(intentId) {
      return barrier.withAttempt({ proof, scope: "replay" }, () => replayer.replay(intentId));
    },
    // Synthetic diagnostic only: no returned value grants admission, ACK or
    // cutover. The barrier still lacks mandatory composition and real fencing.
    inspectPresentEnvelopes() {
      if (typeof spoolStore.inspectPresentEnvelopes !== "function") throw new Error("recovery inspection unavailable");
      return barrier.withAttempt({ proof, scope: "inspect" }, ({ assertFence }) => {
        const snapshot = synchronous(spoolStore.inspectPresentEnvelopes({ assertFence }));
        if (!snapshot || snapshot.presentEnvelopesAuthenticated !== true || snapshot.clean !== false) throw new Error("recovery inspection unavailable");
        return Object.freeze({ presentEnvelopesAuthenticated: true, clean: false });
      });
    },
    status() { return { clean: false }; },
  });
}
