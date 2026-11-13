// Internal composition for the future coordinator. Dependencies supplied here
// must be private and trusted by the host bootstrap: this module does not
// create a real authority, protect files, grant HTTP ACKs or establish fencing.
// The operational entry point remains closed until those guarantees exist.
import { createIntakeCoordinatorCore } from "./coordinator-core.mjs";
import { statSync } from "node:fs";
import { createUnsubscribeReplay } from "./replay.mjs";
import { createSnsReplay } from "./sns-replay.mjs";
import { createSpoolStore } from "./spool-store.mjs";
import { initializeManagedSpoolSchema } from "./spool-schema.mjs";

const validId = (value) => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 1024;

// PRAGMA exposes an empty filename for both private :memory: databases and
// shared-cache memory databases. Two distinct connection objects are not
// evidence that either is private. Managed composition requires two existing
// identifiable regular files; filesystem stability is an external premise.
function assertDistinctFiles(spoolDb, mainDb) {
  try {
    const pathOf = (db) => {
      const rows = db.prepare("PRAGMA database_list").all();
      if (rows.some((row) => !["main", "temp"].includes(row.name))) throw new Error("attached database");
      const file = rows.find((row) => row.name === "main")?.file;
      if (typeof file !== "string" || !file) throw new Error("database identity unavailable");
      const stat = statSync(file);
      if (!stat.isFile()) throw new Error("database identity unavailable");
      return stat;
    };
    const a = pathOf(spoolDb);
    const b = pathOf(mainDb);
    if (a.dev === b.dev && a.ino === b.ino) throw new Error("shared database");
  } catch { throw new Error("database identity unavailable"); }
}

export function createRecoveryCoordinator({ spoolDb, mainDb, barrier, proof, installationId, tenantId, generationId, policyVersion, policy, clock, resolveToken, verifySns, withIdentityLock, keyProvider, attestationVerifier, maxRecords, maxPayloadBytes }) {
  if (!spoolDb || !mainDb || spoolDb === mainDb || spoolDb.isTransaction !== false || mainDb.isTransaction !== false || ![installationId, tenantId, generationId, policyVersion].every(validId) || typeof barrier?.withAttempt !== "function" || proof == null) throw new Error("invalid recovery composition");
  // This must precede PRAGMA changes, schema creation, transactions or any
  // caller-provided barrier invocation. It is not an inode/TOCTOU fence.
  assertDistinctFiles(spoolDb, mainDb);
  let closed = false;
  let activeFence = null;
  let transactionActive = false;
  const requireOpen = () => { if (closed) throw new Error("recovery coordinator closed"); };
  const within = (scope, operation) => {
    requireOpen();
    return barrier.withAttempt({ proof, scope }, ({ assertFence }) => {
      requireOpen();
      if (typeof assertFence !== "function") throw new Error("fencing unavailable");
      if (activeFence) throw new Error("reentrant recovery attempt");
      assertFence();
      activeFence = assertFence;
      try {
        const result = operation(assertFence);
        if (result && typeof result.then === "function") throw new Error("asynchronous recovery mutation unsupported");
        assertFence();
        return result;
      } finally { activeFence = null; }
    });
  };
  // Runner is private to this composition: every spool/replay transaction
  // checks the attempt capability before BEGIN, immediately before COMMIT,
  // and after COMMIT. A loss after COMMIT is uncertain, never rollback proof.
  // This cannot prevent revocation between the check and SQLite's COMMIT.
  const transactionRunner = (db, operation) => {
    if (!activeFence || transactionActive || ![spoolDb, mainDb].includes(db) || db.isTransaction !== false) throw new Error("transaction capability unavailable");
    transactionActive = true;
    let started = false;
    try {
      activeFence();
      db.exec("BEGIN IMMEDIATE");
      started = true;
      const result = operation();
      if (result && typeof result.then === "function") throw new Error("asynchronous transaction unsupported");
      activeFence();
      db.exec("COMMIT");
      started = false;
      activeFence();
      return result;
    } catch (error) {
      if (started) { try { db.exec("ROLLBACK"); } catch {} }
      throw error;
    } finally { transactionActive = false; }
  };
  // Managed schema creation and version record share one guarded transaction.
  // The transaction checks cannot fence a loss during COMMIT itself; a real
  // irrevocable authority remains a prerequisite for production.
  const spoolStore = within("open", () => {
    spoolDb.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL");
    transactionRunner(spoolDb, () => initializeManagedSpoolSchema(spoolDb));
    return createSpoolStore({ db: spoolDb, installationId, tenantId, generationId, policyVersion, maxRecords, maxPayloadBytes, clock, keyProvider, attestationVerifier, withIdentityLock, transactionRunner, schemaMode: "managed" });
  });
  const common = { spoolDb, mainDb, spoolStore, installationId, tenantId, policyVersion, clock, withIdentityLock, transactionRunner };
  const unsubscribe = createUnsubscribeReplay({ ...common, policy });
  const sns = createSnsReplay({ ...common, verifySns, withReplayAttempt: (operation) => within("replay-sns", () => operation()) });
  const privateBarrier = { withAttempt(context, operation) { return within(context.scope, (assertFence) => operation({ assertFence })); } };
  const intake = createIntakeCoordinatorCore({ barrier: privateBarrier, spoolStore, proof, resolveToken, verifySns });

  return Object.freeze({
    submitUnsubscribe(token) { requireOpen(); return intake.submitUnsubscribe(token); },
    async submitSns(envelope) { requireOpen(); return intake.submitSns(envelope); },
    async replay(id) {
      requireOpen();
      if (!validId(id)) throw new Error("intent unavailable");
      const row = spoolDb.prepare("SELECT kind,state FROM intake_spool_intents WHERE id=? AND installation=? AND tenant=?").get(id, installationId, tenantId);
      if (!row || !["pending", "applied"].includes(row.state)) throw new Error("intent unavailable");
      let result;
      if (row.kind === "unsubscribe") result = within("replay-unsubscribe", () => unsubscribe.replay(id));
      else if (row.kind === "sns") result = await sns.replay(id);
      else throw new Error("intent unavailable");
      // This status is a per-intent result, never a proof of global recovery.
      return Object.freeze({ status: result.status, ...(result.status === 'deferred' ? { reason: result.reason } : {}), clean: false, httpAcknowledgementPermitted: false });
    },
    inspectPresentEnvelopes() {
      return within("inspect", (assertFence) => {
        const snapshot = spoolStore.inspectPresentEnvelopes({ assertFence });
        if (!snapshot || snapshot.presentEnvelopesAuthenticated !== true || snapshot.clean !== false) throw new Error("recovery inspection unavailable");
        return Object.freeze({ presentEnvelopesAuthenticated: true, clean: false });
      });
    },
    status() { return Object.freeze({ clean: false, httpAcknowledgementPermitted: false }); },
    close() { if (!closed) { closed = true; intake.close(); } },
  });
}
