import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initializeManagedSpoolSchema } from "../../server/intake/spool-schema.mjs";
import { initializeCandidateReceiptOrder } from "../../server/intake/spool-sequence-candidate.mjs";
import { createNonceAllocator } from "../../server/intake/envelope.mjs";
import { FRESHNESS_JOURNAL_SCHEMA } from "../../server/intake/async-commit-executor.mjs";
import { computeSpoolCommitment, computeCandidateOrderedSpoolCommitment } from "../../server/intake/spool-checkpoint.mjs";
import { createPrivateOrderedAsyncSpool, createPrivateAsyncSpool, createAsyncIntakeCoordinator } from "../../server/intake/private-async-spool.mjs";

export function privateIntakeFixture(overrides = {}, existing) {
  const dir = existing?.dir ?? mkdtempSync(join(realpathSync(tmpdir()), "posta-async-coordinator-"));
  const spoolPath = join(dir, "spool.sqlite");
  const external = new DatabaseSync(join(dir, "authority.sqlite"));
  const integrityKey = Buffer.alloc(32, 9);
  const identity = { installationId: "i", storeId: "s", generationId: "g", epochId: "e", policyVersion: "p", ...overrides.identity };
  const fenced = true;
  const assertFence = () => { if (!fenced) throw new Error("fence unavailable"); };
  let genesis = existing?.genesis;
  if (!existing) {
    const db = new DatabaseSync(spoolPath);
    chmodSync(spoolPath, 0o600);
    external.exec("CREATE TABLE state(version TEXT, position TEXT, commitment TEXT, state TEXT, operation_id TEXT); CREATE TABLE log(operation_id TEXT PRIMARY KEY,state TEXT, phase TEXT)");
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    initializeManagedSpoolSchema(db);
    if (overrides.ordered) initializeCandidateReceiptOrder(db);
    db.exec("COMMIT");
    createNonceAllocator(db, undefined, "managed").initialize({ installationId: identity.installationId, purpose: "payload", epochId: "e", prefix: Buffer.from([1, 2, 3, 4]) });
    db.exec(FRESHNESS_JOURNAL_SCHEMA.head);
    db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    db.exec("BEGIN");
    const snapshot = (overrides.ordered ? computeCandidateOrderedSpoolCommitment : computeSpoolCommitment)({ db, ...identity, integrityKey, assertFence, maxRows: 1000, maxBytes: 100000 });
    db.exec("ROLLBACK");
    genesis = { position: "0", version: "0", commitment: "a".repeat(64), snapshot: snapshot.commitment };
    db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
    db.close();
    external.prepare("INSERT INTO state VALUES(?,?,?,'CONFIRMED',NULL)").run(genesis.version, genesis.position, genesis.commitment);
  }
  let failedPhase = "";
  let held = false;
  let globalHeld = false;
  let pause;
  let waiting;
  const authority = {
    async observeHead(request) {
      const state = external.prepare("SELECT * FROM state").get();
      const matches = state.state === "CONFIRMED" && state.operation_id === null && state.version === request.expectedVersion &&
        state.position === request.previousPosition && state.commitment === request.previousCommitment;
      return { transport: "RESPONSE_RECEIVED", remoteState: matches ? "CONFIRMED" : "UNCERTAIN", clean: false, admission: false, ack: false };
    },
    async reserve(request) {
      const state = external.prepare("SELECT * FROM state").get();
      if (state.state !== "CONFIRMED" || state.version !== request.expectedVersion || state.position !== request.previousPosition || state.commitment !== request.previousCommitment) return { transport: "UNKNOWN" };
      external.prepare("UPDATE state SET state='PREPARED',operation_id=?").run(request.operationId);
      external.prepare("INSERT INTO log VALUES(?,'PREPARED',?)").run(request.operationId, request.operationType);
      return { transport: "RESPONSE_RECEIVED" };
    },
    async confirm(request) {
      const state = external.prepare("SELECT * FROM state").get();
      if (state.state !== "PREPARED" || state.operation_id !== request.operationId) return { transport: "UNKNOWN" };
      if (request.operationType === failedPhase) return { transport: "UNKNOWN" };
      if (request.operationType === waiting) await new Promise((resolve) => { pause = resolve; });
      external.prepare("UPDATE state SET state='CONFIRMED',version=?,position=?,commitment=?,operation_id=NULL").run((BigInt(request.expectedVersion) + 2n).toString(), request.position, request.nextCommitment);
      external.prepare("UPDATE log SET state='CONFIRMED' WHERE operation_id=?").run(request.operationId);
      return { transport: "RESPONSE_RECEIVED" };
    },
    async observe(request) {
      const state = external.prepare("SELECT * FROM state").get();
      const row = external.prepare("SELECT state FROM log WHERE operation_id=?").get(request.operationId);
      if (state.state === "PREPARED" && state.operation_id === request.operationId && row?.state === "PREPARED") return { transport: "RESPONSE_RECEIVED", remoteState: "PREPARED" };
      const match = state.state === "CONFIRMED" && state.position === request.position && state.commitment === request.nextCommitment && row?.state === "CONFIRMED";
      return { transport: "RESPONSE_RECEIVED", remoteState: match ? "CONFIRMED" : "UNCERTAIN" };
    },
  };
  const keyProvider = {
    activeWrite(_installation, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2), keyId: purpose, epochId: "e", proof: "fixture" }; },
    readById(_installation, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2) }; },
  };
  const spoolOptions = {
    spoolPath, authority: overrides.authorityFactory ? overrides.authorityFactory(genesis, authority) : authority, assertFence, ...identity, tenantId: overrides.tenantId ?? "t", integrityKey, genesis,
    maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, maxRecords: 20, maxPayloadBytes: 262144,
    clock: overrides.spoolClock || { now: () => new Date("2026-11-05T12:00:00Z") }, keyProvider,
    attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) },
    withIdentityLock: (_id, fn) => fn(),
    withAsyncIdentityLock: async (_id, fn) => {
      if (held) throw new Error("busy");
      held = true;
      try { return await fn({ assertHeld: () => held && fenced }); }
      finally { held = false; }
    },
  };
  const spool = (overrides.ordered ? createPrivateOrderedAsyncSpool : createPrivateAsyncSpool)(spoolOptions);
  const withGlobalLock = async (fn) => {
    if (globalHeld) throw new Error("busy");
    globalHeld = true;
    try { return await fn({ assertHeld: () => globalHeld && fenced }); }
    finally { globalHeld = false; }
  };
  const coordinator = createAsyncIntakeCoordinator({
    spool, withGlobalLock,
    resolveToken(token) {
      if (token !== "fixture-secret-token") throw new Error("unknown token");
      return { deliveryId: "fixture-reference", reference: Buffer.from('{"fixture":"recipient@example.invalid"}') };
    },
    verifySns: async () => {},
    ...overrides,
  });
  return {
    scope: { ...identity, tenantId: spoolOptions.tenantId }, spoolPath, spoolOptions, external, coordinator, spool, authority, identity, genesis, keyProvider, integrityKey, withGlobalLock,
    fail(phase) { failedPhase = phase; },
    wait(phase) { waiting = phase; },
    release() { pause(); },
    async close() { await coordinator.close(); external.close(); integrityKey.fill(0); if (!existing) rmSync(dir, { recursive: true, force: true }); },
  };
}
