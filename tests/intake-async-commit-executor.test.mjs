import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import test from "node:test";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createNonceAllocator } from "../server/intake/envelope.mjs";
import { createPrivateAsyncSpool } from "../server/intake/private-async-spool.mjs";
import { createSpoolStore } from "../server/intake/spool-store.mjs";
import { initializeManagedSpoolSchema } from "../server/intake/spool-schema.mjs";
import { computeSpoolCommitment, computeCandidateOrderedSpoolCommitment, computeCandidateOrderedSpoolCommitmentAsync } from "../server/intake/spool-checkpoint.mjs";
import { initializeCandidateReceiptOrder, appendCandidateReceiptOrder } from "../server/intake/spool-sequence-candidate.mjs";
import { createAsyncCommitExecutor, FRESHNESS_JOURNAL_SCHEMA } from "../server/intake/async-commit-executor.mjs";
import { createSignedInspectedDynamoAuthority } from "../server/intake/inspected-dynamo-authority.mjs";
import { authorityAnchorSigningBytes } from "../server/intake/signed-authority-anchor.mjs";
import { createHash, createPrivateKey, generateKeyPairSync, sign, X509Certificate } from "node:crypto";
import { createServer } from 'node:https';
import { createMediatorClient } from '../server/intake/mediator-client.mjs';
import { createExperimentalMediatorComposition, mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { dynamoFixture } from "./helpers/dynamo-fixture.mjs";
import { buildGenerationHandoverObservation, buildGenerationHandoverTransaction, generationHandoverGenesisCommitment, generationHandoverSigningBytes, inspectExperimentalGenerationFinalizationObservation, inspectGenerationHandoverObservation, verifyGenerationHandover } from '../server/intake/generation-handover.mjs';
import { inspectExperimentalRecoveredGenerationCopy, prepareExperimentalGenerationCopies, stageExperimentalGenerationCopy } from '../server/intake/generation-copy-candidate.mjs';
import { createExperimentalGenerationHandoverRunner } from '../server/intake/experimental-generation-handover-runner.mjs';
import { inspectExperimentalGenerationHandoverRecovery } from '../server/intake/experimental-generation-handover-recovery.mjs';
import { CreateTableCommand, DeleteItemCommand, DynamoDBClient, PutItemCommand, TransactGetItemsCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { createDynamoLocalDropProxy } from './helpers/dynamo-local-drop-proxy.mjs';

function setup({ ordered = false, seedRecords = 0 } = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "posta-external-commit-"));
  const spoolPath = join(dir, "spool.sqlite");
  const db = new DatabaseSync(spoolPath);
  chmodSync(spoolPath, 0o600);
  const external = new DatabaseSync(join(dir, "authority.sqlite"));
  external.exec("CREATE TABLE state(version TEXT, position TEXT, commitment TEXT, state TEXT, operation_id TEXT); CREATE TABLE log(operation_id TEXT PRIMARY KEY,state TEXT)");
  db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
  initializeManagedSpoolSchema(db);
  if (ordered) initializeCandidateReceiptOrder(db);
  db.exec("COMMIT");
  if (seedRecords) {
    if (!ordered) throw new Error('invalid fixture');
    db.exec('BEGIN IMMEDIATE');
    const insert=db.prepare('INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for(let n=0;n<seedRecords;n++) {
      const id=`seed-${n}`;
      insert.run(id,'i','t','g','unsubscribe','p',Buffer.from(id),Buffer.alloc(32),'key','e',Buffer.alloc(12),Buffer.from('fixture'),Buffer.alloc(16),'2026-01-01','pending');
      appendCandidateReceiptOrder(db,id);
    }
    db.exec('COMMIT');
  }
  createNonceAllocator(db, undefined, "managed").initialize({ installationId: "i", purpose: "payload", epochId: "e", prefix: Buffer.from([1, 2, 3, 4]) });
  db.exec(FRESHNESS_JOURNAL_SCHEMA.head);
  db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
  const integrityKey = Buffer.alloc(32, 9);
  const identity = { installationId: "i", storeId: "s", generationId: "g", epochId: "e", policyVersion: "p" };
  let fenced = true;
  const assertFence = () => { if (!fenced) throw new Error("fence unavailable"); };
  const checkpoint = () => (ordered ? computeCandidateOrderedSpoolCommitment : computeSpoolCommitment)({ db, ...identity, integrityKey, assertFence, maxRows: 1000, maxBytes: 100000 });
  db.exec("BEGIN");
  const initialSnapshot = checkpoint();
  db.exec("ROLLBACK");
  const genesis = { position: "0", version: "0", commitment: "a".repeat(64), snapshot: initialSnapshot.commitment };
  db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
  external.prepare("INSERT INTO state VALUES(?,?,?,'CONFIRMED',NULL)").run(genesis.version, genesis.position, genesis.commitment);
  let failPhase = "";
  let failKind = "";
  let operation;
  const authority = {
    async reserve(request) {
      const state = external.prepare("SELECT * FROM state").get();
      if (state.state !== "CONFIRMED" || state.version !== request.expectedVersion || state.position !== request.previousPosition || state.commitment !== request.previousCommitment) return { transport: "UNKNOWN" };
      external.prepare("UPDATE state SET state='PREPARED',operation_id=?").run(request.operationId);
      external.prepare("INSERT INTO log VALUES(?,'PREPARED')").run(request.operationId);
      operation = { ...request };
      if (failKind === "reserve" && request.operationType === failPhase) return { transport: "UNKNOWN" };
      return { transport: "RESPONSE_RECEIVED" };
    },
    async confirm(request) {
      const state = external.prepare("SELECT * FROM state").get();
      if (state.state !== "PREPARED" || state.operation_id !== request.operationId) return { transport: "UNKNOWN" };
      if (failKind === "confirm" && request.operationType === failPhase) return { transport: "UNKNOWN" };
      external.prepare("UPDATE state SET state='CONFIRMED',version=?,position=?,commitment=?,operation_id=NULL").run((BigInt(request.expectedVersion) + 2n).toString(), request.position, request.nextCommitment);
      external.prepare("UPDATE log SET state='CONFIRMED' WHERE operation_id=?").run(request.operationId);
      if (failKind === "confirm-after" && request.operationType === failPhase) return { transport: "UNKNOWN" };
      return { transport: "RESPONSE_RECEIVED" };
    },
    async observe(request) {
      const state = external.prepare("SELECT * FROM state").get();
      const row = external.prepare("SELECT state FROM log WHERE operation_id=?").get(request.operationId);
      if (failKind === "observe" && request.operationType === failPhase) return { transport: "UNKNOWN", remoteState: "UNCERTAIN" };
      if (state.state === "PREPARED" && state.operation_id === request.operationId && row?.state === "PREPARED") return { transport: "RESPONSE_RECEIVED", remoteState: "PREPARED" };
      if (state.state === "CANCELLING" && state.operation_id === request.operationId && row?.state === "CANCELLING") return { transport: "RESPONSE_RECEIVED", remoteState: "CANCELLING" };
      if (state.state === "CONFIRMED" && state.position === request.position && state.commitment === request.nextCommitment && row?.state === "CANCELLED") return { transport: "RESPONSE_RECEIVED", remoteState: "CANCELLED" };
      const match = state.state === "CONFIRMED" && state.position === request.position && state.commitment === request.nextCommitment && row?.state === "CONFIRMED";
      return { transport: "RESPONSE_RECEIVED", remoteState: match ? "CONFIRMED" : "UNCERTAIN" };
    },
    async discoverPrepared() {
      const state = external.prepare("SELECT * FROM state").get();
      return { transport: "RESPONSE_RECEIVED", remoteState: state.state, operation };
    },
    async installRecoveryBarrier(request) {
      const state = external.prepare("SELECT * FROM state").get();
      if (state.state !== "CONFIRMED" || state.version !== request.expectedVersion || state.position !== request.previousPosition || state.commitment !== request.previousCommitment) return { transport: "UNKNOWN" };
      external.prepare("UPDATE state SET state='CANCELLING',operation_id=?").run(request.operationId);
      external.prepare("INSERT INTO log VALUES(?,'CANCELLING')").run(request.operationId);
      operation = { ...request };
      return { transport: failKind === "barrier-after" ? "UNKNOWN" : "RESPONSE_RECEIVED" };
    },
    async claimCancellation(request) {
      const state = external.prepare("SELECT * FROM state").get();
      if (state.state !== "PREPARED" || state.operation_id !== request.operationId) return { transport: "UNKNOWN" };
      external.prepare("UPDATE state SET state='CANCELLING'").run();
      external.prepare("UPDATE log SET state='CANCELLING' WHERE operation_id=?").run(request.operationId);
      return { transport: failKind === "claim-after" ? "UNKNOWN" : "RESPONSE_RECEIVED" };
    },
    async finalizeCancellation(request) {
      const state = external.prepare("SELECT * FROM state").get();
      if (state.state !== "CANCELLING" || state.operation_id !== request.operationId || failKind === "cancel-before") return { transport: "UNKNOWN" };
      external.prepare("UPDATE state SET state='CONFIRMED',version=?,position=?,commitment=?,operation_id=NULL").run((BigInt(request.expectedVersion) + 2n).toString(), request.position, request.nextCommitment);
      external.prepare("UPDATE log SET state='CANCELLED' WHERE operation_id=?").run(request.operationId);
      return { transport: failKind === "cancel-after" ? "UNKNOWN" : "RESPONSE_RECEIVED" };
    },
  };
  function executorFor(connection = db) {
    return createAsyncCommitExecutor({ db: connection, authority, assertFence, ...identity, integrityKey, genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, orderedSpool:ordered });
  }
  const executor = executorFor();
  let held = false;
  const keyProvider = {
    activeWrite(_installation, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2), keyId: purpose, epochId: "e", proof: "fixture" }; },
    readById(_installation, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2) }; },
  };
  const store = createSpoolStore({ db, installationId: "i", tenantId: "t", generationId: "g", policyVersion: "p", maxRecords: 20, maxPayloadBytes: 1024, clock: { now: () => new Date("2026-11-05T12:00:00Z") }, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock: (_id, fn) => fn(), asyncTransactionRunner: executor.run, withAsyncIdentityLock: async (_id, fn) => { if (held) throw new Error("busy"); held = true; try { return await fn({ assertHeld: () => held && fenced }); } finally { held = false; } }, schemaMode: ordered ? "ordered-candidate" : "managed" });
  let detached = false;
  const privateConfig = { spoolPath, authority, assertFence, ...identity, tenantId: "t", integrityKey, genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, maxRecords: 20, maxPayloadBytes: 1024, clock: { now: () => new Date("2026-11-05T12:00:00Z") }, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock: (_id, fn) => fn(), withAsyncIdentityLock: async (_id, fn) => { if (held) throw new Error("busy"); held = true; try { return await fn({ assertHeld: () => held && fenced }); } finally { held = false; } } };
  return { db, external, spoolPath, authority, genesis, executor, executorFor, store, privateConfig, detach() { executor.close(); db.close(); detached = true; }, fail(kind, phase) { failKind = kind; failPhase = phase; }, loseFence() { fenced = false; }, close() { executor.close(); if (!detached) db.close(); external.close(); integrityKey.fill(0); rmSync(dir, { recursive: true, force: true }); } };
}

const intent = () => ({ kind: "sns", deliveryFields: ["topic", "id"], verifiedDigest: Buffer.alloc(32, 8), plaintext: Buffer.from("person@example.invalid") });

test('generation change cannot reuse an authenticated journal without a handover', async () => {
  const f = setup();
  let replacement;
  try {
    await f.executor.run({ db: f.db, phase: 'nonce' }, () => 'synthetic');
    const previous = f.db.prepare('SELECT position,version,commitment FROM posta_freshness_head').get();
    const remote = f.external.prepare('SELECT * FROM state').get();
    replacement = createAsyncCommitExecutor({ ...f.privateConfig, db: f.db, generationId: 'new-generation' });
    let called = false;
    await assert.rejects(replacement.run({ db: f.db, phase: 'nonce' }, () => { called = true; }), /uncertain|unavailable/);
    assert.equal(called, false);
    assert.deepEqual(f.db.prepare('SELECT position,version,commitment FROM posta_freshness_head').get(), previous);
    assert.deepEqual(f.external.prepare('SELECT * FROM state').get(), remote);
  } finally { replacement?.close(); f.close(); }
});

test('handover inspection authenticates the old journal and both local snapshots without mutating them', async () => {
  const f = setup({ ordered: true });
  let rejected, tampered, staged, archived, archiveExecutor, newCopyExecutor, invalidNewExecutor;
  const stagingDir = mkdtempSync(join(realpathSync(tmpdir()), 'posta-generation-stage-'));
  try {
    await f.store.persistAsync(intent());
    const head = f.db.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head').get();
    const remote = f.external.prepare('SELECT * FROM state').get();
    const newIntegrityKey = Buffer.alloc(32, 8);
    f.db.exec('BEGIN');
    const nextSnapshot = await computeCandidateOrderedSpoolCommitmentAsync({ db: f.db, installationId: 'i', storeId: 's', generationId: 'g2', epochId: 'e2', policyVersion: 'p', integrityKey: newIntegrityKey, assertFence: f.privateConfig.assertFence, maxRows: 1000, maxBytes: 100000 });
    f.db.exec('ROLLBACK');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const sha = bytes => createHash('sha256').update(bytes).digest('hex');
    const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
    const anchor = rootVersion => {
      const payload = { format: 1, installationId: 'i', storeId: 's', rootVersion, table };
      const bytes = authorityAnchorSigningBytes(payload);
      return { envelope: { payload, signature: sign(null, bytes, privateKey).toString('base64url') }, digest: sha(bytes) };
    };
    const old = anchor('1'), next = anchor('2');
    const oldBinding = { installationId: 'i', storeId: 's', generationId: 'g', epochId: 'e', apiId: 'abcde', certificateSha256: 'a'.repeat(64), anchorDigest: old.digest, rootVersion: '1' };
    const newBinding = { ...oldBinding, generationId: 'g2', epochId: 'e2', certificateSha256: 'b'.repeat(64), anchorDigest: next.digest, rootVersion: '2' };
    const payload = { format: 1, handoverId: 'fixture', installationId: 'i', storeId: 's', oldGenerationId: 'g', newGenerationId: 'g2', oldEpochId: 'e', newEpochId: 'e2', oldRootVersion: '1', newRootVersion: '2', oldBindingDigest: sha(mediatorBindingBytes(oldBinding)), newBindingDigest: sha(mediatorBindingBytes(newBinding)), oldHead: head, newGenesis: { position: '0', version: (BigInt(head.version) + 1n).toString(), commitment: 'd'.repeat(64), snapshot: nextSnapshot.commitment } };
    payload.newGenesis.commitment = generationHandoverGenesisCommitment(payload, newIntegrityKey);
    const bytes = generationHandoverSigningBytes(payload);
    const verification = { envelope: { payload, signature: sign(null, bytes, privateKey).toString('base64url') }, publicKey, oldBinding, newBinding, oldAnchor: old.envelope, newAnchor: next.envelope, expectedDigest: sha(bytes) };
    const verified = verifyGenerationHandover(verification);
    assert.deepEqual(await f.executor.inspectGenerationHandover(verified, { newIntegrityKey, newPolicyVersion: 'p' }), { localChainAndSnapshotsMatch: true, clean: false, admission: false, ack: false });
    let oldGuardCalls = 0;
    rejected = createAsyncCommitExecutor({ ...f.privateConfig, db: f.db, orderedSpool: true, assertFence: () => {
      if (++oldGuardCalls === 3) f.db.prepare('UPDATE posta_freshness_head SET version=version').run();
      return true;
    } });
    await assert.rejects(rejected.inspectGenerationHandover(verified, { newIntegrityKey, newPolicyVersion: 'p' }), /unavailable/);
    assert.equal(rejected.status().uncertain, true);
    assert.equal(f.db.isTransaction, false);
    rejected.close(); rejected = undefined;
    // Rehearsal only: preserve a complete separate backup and prepare a
    // second synthetic copy. Neither copy is a production cutover.
    const copyOptions = { sourceDb: f.db, parentDirectory: stagingDir, assertFence: () => { f.privateConfig.assertFence(); return true; } };
    const damaged = await prepareExperimentalGenerationCopies(copyOptions);
    appendFileSync(damaged.stagedPath, 'tampered');
    await assert.rejects(stageExperimentalGenerationCopy({ copies: damaged, verified, oldOptions: f.privateConfig, newIntegrityKey, newPolicyVersion: 'p' }), /unavailable/);
    const wrongKey = await prepareExperimentalGenerationCopies(copyOptions);
    await assert.rejects(stageExperimentalGenerationCopy({ copies: wrongKey, verified, oldOptions: f.privateConfig, newIntegrityKey: Buffer.alloc(32, 7), newPolicyVersion: 'p' }), /unavailable/);
    assert.deepEqual(f.db.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head').get(), head);
    const copies = await prepareExperimentalGenerationCopies({ sourceDb: f.db, parentDirectory: stagingDir, assertFence: () => { f.privateConfig.assertFence(); return true; } });
    const stagingPath = copies.stagedPath;
    const archivePath = copies.archivePath;
    archived = new DatabaseSync(archivePath);
    archiveExecutor = f.executorFor(archived);
    assert.equal((await archiveExecutor.inspectGenerationHandover(verified, { newIntegrityKey, newPolicyVersion: 'p' })).localChainAndSnapshotsMatch, true);
    archiveExecutor.close(); archiveExecutor = undefined;
    const priorRows = f.db.prepare('SELECT * FROM posta_freshness_log ORDER BY length(position),position').all();
    await assert.rejects(stageExperimentalGenerationCopy({ copies: { ...copies }, verified, oldOptions: f.privateConfig, newIntegrityKey, newPolicyVersion: 'p' }), /unavailable/);
    assert.deepEqual(await stageExperimentalGenerationCopy({ copies, verified, oldOptions: f.privateConfig, newIntegrityKey, newPolicyVersion: 'p' }), { staged: true, clean: false, admission: false, ack: false });
    await assert.rejects(stageExperimentalGenerationCopy({ copies, verified, oldOptions: f.privateConfig, newIntegrityKey, newPolicyVersion: 'p' }), /unavailable/);
    const recovery = { parentDirectory: stagingDir, directory: copies.directory, expectedArchiveSha256: copies.sha256, verified: verifyGenerationHandover(verification), oldOptions: f.privateConfig, newIntegrityKey, newPolicyVersion: 'p', assertFence: () => { f.privateConfig.assertFence(); return true; } };
    assert.deepEqual(await inspectExperimentalRecoveredGenerationCopy(recovery), { archiveAndStagedMatch: true, clean: false, admission: false, ack: false });
    const priorEnvironment = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'test';
      const { verified: _ignored, assertFence: _guard, ...runnerRecovery } = recovery;
      const pk = 'INSTALL#i#STORE#s';
      const tx = buildGenerationHandoverTransaction(verified);
      const snapshot = state => ({ $metadata: { httpStatusCode: 200 }, Responses: [
        { Item: { pk: { S: pk }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'i' }, store_id: { S: 's' }, generation_id: { S: 'g2' }, epoch_id: { S: 'e2' }, version: { N: payload.newGenesis.version }, position: { N: '0' }, commitment: { S: payload.newGenesis.commitment }, state: { S: state } } },
        { Item: { pk: { S: pk }, sk: { S: 'GEN#g' }, generation_id: { S: 'g' }, binding_digest: { S: payload.oldBindingDigest } } },
        { Item: tx.TransactItems[2].Put.Item },
      ] });
      const inspection = { verified, recovery: runnerRecovery, assertFence: () => true };
      assert.deepEqual(await inspectExperimentalGenerationHandoverRecovery({ ...inspection, observe: async () => snapshot('HANDOVER') }), { remoteState: 'HANDOVER_RECORDED', clean: false, admission: false, ack: false });
      assert.deepEqual(await inspectExperimentalGenerationHandoverRecovery({ ...inspection, observe: async () => snapshot('CONFIRMED') }), { remoteState: 'FINALIZATION_RECORDED', clean: false, admission: false, ack: false });
      let invalidReads = 0;
      assert.equal((await inspectExperimentalGenerationHandoverRecovery({ ...inspection, recovery: { ...runnerRecovery, expectedArchiveSha256: '0'.repeat(64) }, observe: async () => { invalidReads++; return snapshot('HANDOVER'); } })).remoteState, 'UNCERTAIN');
      assert.equal(invalidReads, 0);
      let held = true;
      assert.equal((await inspectExperimentalGenerationHandoverRecovery({ ...inspection, assertFence: () => held, observe: async () => { held = false; return snapshot('HANDOVER'); } })).remoteState, 'UNCERTAIN');
      await assert.rejects(inspectExperimentalGenerationHandoverRecovery({ ...inspection, verified: { ...verified }, observe: async () => snapshot('HANDOVER') }), /unavailable/);
      const calls = [];
      const runner = createExperimentalGenerationHandoverRunner({ verified, recovery: runnerRecovery, assertFence: () => true,
        async write(request) { calls.push(request); return { $metadata: { httpStatusCode: 200 } }; },
        async observe() { return snapshot(calls.length === 1 ? 'HANDOVER' : 'CONFIRMED'); } });
      assert.deepEqual(await runner.run(), { observed: 'FINALIZATION_RECORDED', clean: false, admission: false, ack: false });
      assert.equal(calls.length, 2);
      await assert.rejects(runner.run(), /unavailable/);
      let writes = 0;
      const unknown = createExperimentalGenerationHandoverRunner({ verified, recovery: runnerRecovery, assertFence: () => true,
        async write() { writes++; throw new Error('synthetic response lost'); }, async observe() { throw new Error('must not observe'); } });
      await assert.rejects(unknown.run(), /unavailable/);
      assert.equal(writes, 1);
      assert.equal(unknown.status().state, 'uncertain');
      await assert.rejects(unknown.run(), /unavailable/);
      let divergedWrites = 0;
      const diverged = createExperimentalGenerationHandoverRunner({ verified, recovery: runnerRecovery, assertFence: () => true,
        async write() { divergedWrites++; return { $metadata: { httpStatusCode: 200 } }; }, async observe() { return snapshot('CONFIRMED'); } });
      await assert.rejects(diverged.run(), /unavailable/);
      assert.equal(divergedWrites, 1);
      assert.equal(diverged.status().state, 'uncertain');
      let finalWrites = 0;
      const finalUnknown = createExperimentalGenerationHandoverRunner({ verified, recovery: runnerRecovery, assertFence: () => true,
        async write() { if (++finalWrites === 2) throw new Error('synthetic finalization response lost'); return { $metadata: { httpStatusCode: 200 } }; }, async observe() { return snapshot('HANDOVER'); } });
      await assert.rejects(finalUnknown.run(), /unavailable/);
      assert.equal(finalWrites, 2);
      assert.equal(finalUnknown.status().state, 'uncertain');
      await assert.rejects(finalUnknown.run(), /unavailable/);
      const invalid = createExperimentalGenerationHandoverRunner({ verified, recovery: { ...runnerRecovery, expectedArchiveSha256: '0'.repeat(64) }, assertFence: () => true,
        async write() { throw new Error('must not write'); }, async observe() { throw new Error('must not observe'); } });
      await assert.rejects(invalid.run(), /unavailable/);
      assert.equal(invalid.status().state, 'uncertain');
      if (process.env.POSTA_DYNAMO_LOCAL_HANDOVER_TEST === '1') {
        // Explicit loopback endpoint, synthetic credentials and in-memory table.
        // This branch is never used for AWS or production state.
        const client = new DynamoDBClient({ endpoint: 'http://127.0.0.1:18000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
        const tableName = 'posta-fixture';
        const seed = async () => {
          await client.send(new DeleteItemCommand({ TableName: tableName, Key: { pk: { S: pk }, sk: { S: 'GEN#g2' } } }));
          await client.send(new PutItemCommand({ TableName: tableName, Item: { pk: { S: pk }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'i' }, store_id: { S: 's' }, generation_id: { S: 'g' }, epoch_id: { S: 'e' }, version: { N: head.version }, position: { N: head.position }, commitment: { S: head.commitment }, state: { S: 'CONFIRMED' } } }));
          await client.send(new PutItemCommand({ TableName: tableName, Item: { pk: { S: pk }, sk: { S: 'GEN#g' }, generation_id: { S: 'g' }, binding_digest: { S: payload.oldBindingDigest } } }));
        };
        const actualRead = request => client.send(new TransactGetItemsCommand(request));
        try {
          await client.send(new CreateTableCommand({ TableName: tableName, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] }));
          await seed();
          let actualWrites = 0;
          const lost = createExperimentalGenerationHandoverRunner({ verified, recovery: runnerRecovery, assertFence: () => true,
            async write(request) { actualWrites++; await client.send(new TransactWriteItemsCommand(request)); throw new Error('synthetic lost response after commit'); }, observe: actualRead });
          await assert.rejects(lost.run(), /unavailable/);
          assert.equal(actualWrites, 1);
          const observed = await actualRead(buildGenerationHandoverObservation(verified));
          assert.equal(inspectGenerationHandoverObservation(verified, observed).remoteState, 'HANDOVER_RECORDED');
          await assert.rejects(lost.run(), /unavailable/);
          await seed();
          const live = createExperimentalGenerationHandoverRunner({ verified, recovery: runnerRecovery, assertFence: () => true,
            write: request => client.send(new TransactWriteItemsCommand(request)), observe: actualRead });
          assert.deepEqual(await live.run(), { observed: 'FINALIZATION_RECORDED', clean: false, admission: false, ack: false });
          await seed();
          let finalCount = 0;
          const finalLost = createExperimentalGenerationHandoverRunner({ verified, recovery: runnerRecovery, assertFence: () => true,
            async write(request) { const result = await client.send(new TransactWriteItemsCommand(request)); if (++finalCount === 2) throw new Error('synthetic finalization response lost'); return result; }, observe: actualRead });
          await assert.rejects(finalLost.run(), /unavailable/);
          assert.equal(finalCount, 2);
          assert.equal(finalLost.status().state, 'uncertain');
          const finalSnapshot = await actualRead(buildGenerationHandoverObservation(verified));
          assert.equal(inspectExperimentalGenerationFinalizationObservation(verified, finalSnapshot).remoteState, 'FINALIZATION_RECORDED');
          await assert.rejects(finalLost.run(), /unavailable/);
          for (const droppedWrite of [1, 2]) {
            await seed();
            const proxy = await createDynamoLocalDropProxy();
            const failingClient = new DynamoDBClient({ endpoint: `http://127.0.0.1:${proxy.port}`, region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
            let count = 0;
            try {
              const network = createExperimentalGenerationHandoverRunner({ verified, recovery: runnerRecovery, assertFence: () => true,
                write: request => (++count === droppedWrite ? failingClient : client).send(new TransactWriteItemsCommand(request)), observe: actualRead });
              const result = network.run().then(() => 'unexpected-success', () => 'unavailable');
              await proxy.captured;
              const before = await actualRead(buildGenerationHandoverObservation(verified));
              assert.equal((droppedWrite === 1 ? inspectGenerationHandoverObservation : inspectExperimentalGenerationFinalizationObservation)(verified, before).remoteState, 'UNCERTAIN');
              proxy.release();
              await proxy.responseDropped;
              assert.equal(await result, 'unavailable');
              assert.equal(count, droppedWrite);
              assert.equal(network.status().state, 'uncertain');
              const after = await actualRead(buildGenerationHandoverObservation(verified));
              assert.equal((droppedWrite === 1 ? inspectGenerationHandoverObservation : inspectExperimentalGenerationFinalizationObservation)(verified, after).remoteState, droppedWrite === 1 ? 'HANDOVER_RECORDED' : 'FINALIZATION_RECORDED');
              const inspectorPath = fileURLToPath(new URL('./helpers/generation-recovery-child.mjs', import.meta.url));
              const inspector = fork(inspectorPath, [], { env: { PATH: process.env.PATH, NODE_ENV: 'test', POSTA_DYNAMO_LOCAL_HANDOVER_TEST: '1' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: ['--no-warnings'] });
              const message = once(inspector, 'message'), exit = once(inspector, 'exit');
              inspector.send({ mode: 'inspect-remote', verification: { ...verification, publicKey: undefined, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) },
                oldOptions: { installationId: 'i', storeId: 's', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9).toString('hex'), genesis: f.genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 },
                newIntegrityKey: newIntegrityKey.toString('hex'), recovery: { parentDirectory: stagingDir, directory: copies.directory, expectedArchiveSha256: copies.sha256, newPolicyVersion: 'p' } });
              assert.deepEqual((await message)[0], { result: { remoteState: droppedWrite === 1 ? 'HANDOVER_RECORDED' : 'FINALIZATION_RECORDED', clean: false, admission: false, ack: false } });
              assert.deepEqual(await exit, [0, null]);
              await assert.rejects(network.run(), /unavailable/);
            } finally { failingClient.destroy(); await proxy.close(); }
          }
        } finally { client.destroy(); }
      }
    } finally {
      if (priorEnvironment === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = priorEnvironment;
    }
    const childPath = fileURLToPath(new URL('./helpers/generation-recovery-child.mjs', import.meta.url));
    const childInput = {
      verification: { ...verification, publicKey: undefined, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) },
      oldOptions: { installationId: 'i', storeId: 's', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9).toString('hex'), genesis: f.genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 },
      newIntegrityKey: newIntegrityKey.toString('hex'),
    };
    const interrupted = fork(childPath, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], execArgv: ['--no-warnings'] });
    const interruptedExit = once(interrupted, 'exit');
    const interruptedOutput = once(interrupted.stdout, 'data');
    let interruptedCopies, deadline;
    try {
      interrupted.send({ ...childInput, mode: 'interrupt-before-commit', sourcePath: f.spoolPath, recovery: { parentDirectory: stagingDir, newPolicyVersion: 'p' } });
      const [bytes] = await Promise.race([interruptedOutput, new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('pre-commit marker timeout')), 5000); })]);
      interruptedCopies = JSON.parse(bytes.toString('utf8')).copies;
      assert.ok(interruptedCopies?.stagedPath);
    } finally { clearTimeout(deadline); interrupted.kill('SIGKILL'); }
    assert.deepEqual(await interruptedExit, [null, 'SIGKILL']);
    const interruptedRecovery = { ...recovery, directory: interruptedCopies.directory, expectedArchiveSha256: interruptedCopies.sha256 };
    await assert.rejects(inspectExperimentalRecoveredGenerationCopy(interruptedRecovery), /unavailable/);
    const interruptedDb = new DatabaseSync(interruptedCopies.stagedPath);
    let interruptedExecutor;
    try {
      assert.equal(Object.values(interruptedDb.prepare('PRAGMA integrity_check').get())[0], 'ok');
      interruptedExecutor = f.executorFor(interruptedDb);
      assert.equal((await interruptedExecutor.inspectGenerationHandover(verified, { newIntegrityKey, newPolicyVersion: 'p' })).localChainAndSnapshotsMatch, true);
      assert.equal(createHash('sha256').update(readFileSync(interruptedCopies.archivePath)).digest('hex'), interruptedCopies.sha256);
    } finally { interruptedExecutor?.close(); interruptedDb.close(); }
    const preparer = fork(childPath, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: ['--no-warnings'] });
    const prepareMessage = once(preparer, 'message');
    const prepareExit = once(preparer, 'exit');
    let prepared;
    try {
      preparer.send({ ...childInput, mode: 'prepare', sourcePath: f.spoolPath, recovery: { parentDirectory: stagingDir, newPolicyVersion: 'p' } });
      [prepared] = await prepareMessage;
      assert.ok(prepared.copies);
    } finally { preparer.kill('SIGKILL'); }
    assert.deepEqual(await prepareExit, [null, 'SIGKILL']);
    const recoveryChild = fork(childPath, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: ['--no-warnings'] });
    const childMessage = once(recoveryChild, 'message');
    const childExit = once(recoveryChild, 'exit');
    recoveryChild.send({
      ...childInput,
      recovery: { parentDirectory: stagingDir, directory: prepared.copies.directory, expectedArchiveSha256: prepared.copies.sha256, newPolicyVersion: 'p' },
    });
    assert.deepEqual((await childMessage)[0], { result: { archiveAndStagedMatch: true, clean: false, admission: false, ack: false } });
    assert.deepEqual(await childExit, [0, null]);
    await assert.rejects(inspectExperimentalRecoveredGenerationCopy({ ...recovery, expectedArchiveSha256: '0'.repeat(64) }), /unavailable/);
    await assert.rejects(inspectExperimentalRecoveredGenerationCopy({ ...recovery, verified: { ...verified } }), /unavailable/);
    await assert.rejects(inspectExperimentalRecoveredGenerationCopy({ ...recovery, assertFence: () => false }), /unavailable/);
    staged = new DatabaseSync(stagingPath);
    assert.deepEqual(archived.prepare('SELECT * FROM posta_freshness_log ORDER BY length(position),position').all(), priorRows);
    assert.deepEqual(archived.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head').get(), head);
    assert.equal(staged.prepare('SELECT COUNT(*) AS n FROM posta_freshness_log').get().n, 0);
    const fixtureAuthority = { async reserve() {}, async confirm() {}, async observe() {}, async observeHead() { return { transport: 'RESPONSE_RECEIVED', remoteState: 'CONFIRMED', clean: false, admission: false, ack: false }; } };
    newCopyExecutor = createAsyncCommitExecutor({ ...f.privateConfig, db: staged, authority: fixtureAuthority, generationId: 'g2', epochId: 'e2', integrityKey: newIntegrityKey, genesis: payload.newGenesis, orderedSpool: true });
    assert.deepEqual(await newCopyExecutor.inspectNewGenerationHandover(verified), { stagedGenesisMatches: true, clean: false, admission: false, ack: false });
    await newCopyExecutor.verifyOrderedSpoolHead();
    assert.equal(newCopyExecutor.status().clean, false);
    let guardCalls = 0;
    invalidNewExecutor = createAsyncCommitExecutor({ ...f.privateConfig, db: staged, authority: fixtureAuthority, generationId: 'g2', epochId: 'e2', integrityKey: newIntegrityKey, genesis: payload.newGenesis, orderedSpool: true, assertFence: () => {
      if (++guardCalls === 3) staged.prepare('UPDATE posta_freshness_head SET version=version').run();
      return true;
    } });
    await assert.rejects(invalidNewExecutor.inspectNewGenerationHandover(verified), /unavailable/);
    assert.equal(invalidNewExecutor.status().uncertain, true);
    assert.equal(staged.isTransaction, false);
    invalidNewExecutor.close();
    invalidNewExecutor = createAsyncCommitExecutor({ ...f.privateConfig, db: staged, authority: fixtureAuthority, generationId: 'g2', epochId: 'e2', integrityKey: newIntegrityKey, genesis: payload.newGenesis, orderedSpool: true });
    await assert.rejects(invalidNewExecutor.inspectNewGenerationHandover({ ...verified }), /unavailable/);
    assert.equal(invalidNewExecutor.status().uncertain, true);
    invalidNewExecutor.close();
    invalidNewExecutor = createAsyncCommitExecutor({ ...f.privateConfig, db: staged, authority: fixtureAuthority, generationId: 'g2', epochId: 'e2', integrityKey: Buffer.alloc(32, 7), genesis: payload.newGenesis, orderedSpool: true });
    await assert.rejects(invalidNewExecutor.inspectNewGenerationHandover(verified), /unavailable/);
    assert.equal(invalidNewExecutor.status().uncertain, true);
    assert.equal(staged.isTransaction, false);
    assert.deepEqual(f.db.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head').get(), head);
    assert.deepEqual(f.external.prepare('SELECT * FROM state').get(), remote);
    rejected = f.executorFor();
    await assert.rejects(rejected.inspectGenerationHandover(verified, { newIntegrityKey: Buffer.alloc(32, 7), newPolicyVersion: 'p' }), /unavailable/);
    assert.equal(rejected.status().uncertain, true);
    assert.deepEqual(f.db.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head').get(), head);
    assert.deepEqual(f.external.prepare('SELECT * FROM state').get(), remote);
    assert.equal(f.db.isTransaction, false);
    f.db.prepare('UPDATE posta_freshness_log SET commitment=? WHERE position=?').run('0'.repeat(64), head.position);
    tampered = f.executorFor();
    await assert.rejects(tampered.inspectGenerationHandover(verified, { newIntegrityKey, newPolicyVersion: 'p' }), /unavailable/);
    assert.equal(tampered.status().uncertain, true);
    assert.deepEqual(f.external.prepare('SELECT * FROM state').get(), remote);
  } finally { invalidNewExecutor?.close(); newCopyExecutor?.close(); archiveExecutor?.close(); archived?.close(); staged?.close(); tampered?.close(); rejected?.close(); f.close(); rmSync(stagingDir, { recursive: true, force: true }); }
});

test('executor completes journalled operation through signed mTLS mediator', async () => {
  const f = setup();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'posta-executor-mtls-'));
  let client, executor, server, mediator, recoveryClient, recovery, beforeClient, beforeExecutor, cancellationClient, cancellation;
  try {
    for (const name of ['server', 'client']) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`), '-days', '1', '-subj', `/CN=${name === 'server' ? 'localhost' : 'fixture'}`, '-addext', name === 'server' ? 'subjectAltName=DNS:localhost' : 'extendedKeyUsage=clientAuth'], { stdio: 'ignore' });
    const clientCert = readFileSync(join(dir, 'client.crt'), 'utf8');
    const serverCert = readFileSync(join(dir, 'server.crt'), 'utf8');
    const calls = [];
    let dropConfirmation = false;
    let dropReservation = false;
    const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
    const identity = { table: table.tableName, installationId: 'i', storeId: 's', generationId: 'g', epochId: 'e' };
    const payload = { format: 1, installationId: 'i', storeId: 's', rootVersion: '1', table };
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const anchorBytes = authorityAnchorSigningBytes(payload);
    const expectedAnchorDigest = createHash('sha256').update(anchorBytes).digest('hex');
    const binding = { installationId: 'i', storeId: 's', generationId: 'g', epochId: 'e', apiId: 'abcde', certificateSha256: new X509Certificate(clientCert).fingerprint256.replaceAll(':', '').toLowerCase(), anchorDigest: expectedAnchorDigest, rootVersion: '1' };
    const bindingBytes = mediatorBindingBytes(binding);
    const guardedDynamo = dynamoFixture(f.genesis);
    guardedDynamo.setBinding({ rootVersion: '1', bindingDigest: createHash('sha256').update(bindingBytes).digest('hex') });
    mediator = createExperimentalMediatorComposition({ client: guardedDynamo, identity, envelope: { payload, signature: sign(null, anchorBytes, privateKey).toString('base64url') }, publicKey, expectedRootVersion: '1', expectedAnchorDigest, binding, bindingSignature: sign(null, bindingBytes, privateKey).toString('base64url'), expectedBindingDigest: createHash('sha256').update(bindingBytes).digest('hex'), timeoutMs: 1000 });
    server = createServer({ key: readFileSync(join(dir, 'server.key')), cert: serverCert, ca: clientCert, requestCert: true, rejectUnauthorized: true }, async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const pem = new X509Certificate(req.socket.getPeerCertificate().raw).toString();
      calls.push(req.url.split('/').at(-1));
      const result = await mediator.handler({ version: '2.0', isBase64Encoded: false, rawPath: req.url, headers: req.headers, requestContext: { apiId: 'abcde', http: { method: req.method }, authentication: { clientCert: { clientCertPem: pem } } }, body: Buffer.concat(chunks).toString('utf8') });
      if (dropConfirmation && req.url === '/v1/authority/confirm') { req.socket.destroy(); return; }
      if (dropReservation && req.url === '/v1/authority/reserve') { req.socket.destroy(); return; }
      res.writeHead(result.statusCode, result.headers); res.end(result.body);
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    client = createMediatorClient({ origin: `https://localhost:${server.address().port}`, apiId: 'abcde', privateKey: createPrivateKey(readFileSync(join(dir, 'client.key'))), certificatePem: clientCert, serverCaPem: serverCert, timeoutMs: 1000 });
    executor = createAsyncCommitExecutor({ ...f.privateConfig, db: f.db, authority: client });
    const result = await executor.run({ db: f.db, phase: 'nonce' }, tx => tx.prepare('SELECT prefix,counter,exhausted FROM intake_nonce_epochs WHERE installation=? AND purpose=? AND epoch=?').get('i', 'payload', 'e'));
    assert.equal(result.confirmed, true);
    assert.equal(result.httpAcknowledgementPermitted, false);
    assert.deepEqual(calls, ['reserve', 'observe', 'confirm', 'observe']);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 1);
    dropConfirmation = true;
    await assert.rejects(executor.run({ db: f.db, phase: 'nonce' }, tx => tx.prepare('SELECT prefix,counter,exhausted FROM intake_nonce_epochs WHERE installation=? AND purpose=? AND epoch=?').get('i', 'payload', 'e')), /uncertain/);
    assert.equal(executor.status().uncertain, true);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 2);
    await assert.rejects(executor.run({ db: f.db, phase: 'nonce' }, () => {}), /unavailable/);
    dropConfirmation = false;
    recoveryClient = createMediatorClient({ origin: `https://localhost:${server.address().port}`, apiId: 'abcde', privateKey: createPrivateKey(readFileSync(join(dir, 'client.key'))), certificatePem: clientCert, serverCaPem: serverCert, timeoutMs: 1000 });
    recovery = createAsyncCommitExecutor({ ...f.privateConfig, db: f.db, authority: recoveryClient });
    const reconciled = await recovery.reconcileCommitted();
    assert.equal(reconciled.reconciled, true);
    assert.equal(reconciled.httpAcknowledgementPermitted, false);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 2);
    dropReservation = true;
    beforeClient = createMediatorClient({ origin: `https://localhost:${server.address().port}`, apiId: 'abcde', privateKey: createPrivateKey(readFileSync(join(dir, 'client.key'))), certificatePem: clientCert, serverCaPem: serverCert, timeoutMs: 1000 });
    beforeExecutor = createAsyncCommitExecutor({ ...f.privateConfig, db: f.db, authority: beforeClient });
    await assert.rejects(beforeExecutor.run({ db: f.db, phase: 'nonce' }, tx => tx.prepare('SELECT prefix,counter,exhausted FROM intake_nonce_epochs WHERE installation=? AND purpose=? AND epoch=?').get('i', 'payload', 'e')), /uncertain/);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 2);
    dropReservation = false;
    cancellationClient = createMediatorClient({ origin: `https://localhost:${server.address().port}`, apiId: 'abcde', privateKey: createPrivateKey(readFileSync(join(dir, 'client.key'))), certificatePem: clientCert, serverCaPem: serverCert, timeoutMs: 1000 });
    cancellation = createAsyncCommitExecutor({ ...f.privateConfig, db: f.db, authority: cancellationClient });
    const cancelled = await cancellation.reconcileUncommitted();
    assert.equal(cancelled.reconciled, true);
    assert.equal(cancelled.httpAcknowledgementPermitted, false);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 3);
    guardedDynamo.setBinding({ rootVersion: '2', bindingDigest: 'd'.repeat(64) });
    assert.equal((await cancellationClient.discoverPrepared()).transport, 'UNKNOWN');
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 3);
  } finally {
    cancellation?.close(); cancellationClient?.close(); beforeExecutor?.close(); beforeClient?.close(); recovery?.close(); recoveryClient?.close(); executor?.close(); client?.close(); mediator?.close();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    f.close(); rmSync(dir, { recursive: true, force: true });
  }
});

for (const point of ["discoverPrepared", "claimCancellation", "finalizeCancellation"]) {
  test(`recovery stops after losing its fence during ${point}`, async () => {
    const f = setup();
    try {
      await f.authority.reserve({ operationId: "recovery-fence-test", operationType: "nonce", expectedVersion: "0", previousPosition: "0", previousCommitment: f.genesis.commitment });
      const original = f.authority[point];
      let reached = false;
      f.authority[point] = async (...args) => { const result = await original(...args); reached = true; f.loseFence(); return result; };
      let subsequent = 0;
      const next = point === "discoverPrepared" ? "claimCancellation" : "observe";
      const nextOriginal = f.authority[next];
      f.authority[next] = async (...args) => { if (reached) subsequent++; return nextOriginal(...args); };
      await assert.rejects(f.executor.reconcileUncommitted(), /uncertain/);
      assert.equal(reached, true);
      assert.equal(subsequent, 0);
      assert.equal(f.db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n, point === "finalizeCancellation" ? 1 : 0);
      assert.equal(f.db.isTransaction, false);
    } finally { f.close(); }
  });
}

test('resposta de reserva sem estado PREPARED não inicia escrita local', async () => {
  const f = setup();
  try {
    f.authority.reserve = async () => ({ transport: 'RESPONSE_RECEIVED' });
    const before = f.db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n;
    await assert.rejects(f.store.persistAsync(intent()), /reconciliation/);
    assert.equal(f.db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n, before);
    assert.equal(f.db.prepare('SELECT count(*) n FROM intake_spool_intents').get().n, 0);
    assert.equal(f.db.isTransaction, false);
  } finally { f.close(); }
});

test("executor e cliente DynamoDB reconciliam reserva e confirmação com resposta perdida", async () => {
  for (const phase of ["reserve", "confirm"]) {
    const f = setup({ ordered: true });
    const dynamo = dynamoFixture(f.genesis);
    const identity = { table: "posta-fixture", installationId: "i", storeId: "s", generationId: "g", epochId: "e" };
    const anchor = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
    const payload = { format: 1, installationId: 'i', storeId: 's', rootVersion: '1', table: anchor };
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const envelope = { payload, signature: sign(null, authorityAnchorSigningBytes(payload), privateKey).toString('base64url') };
    const expectedAnchorDigest = createHash('sha256').update(authorityAnchorSigningBytes(payload)).digest('hex');
    const expectedBindingDigest = 'c'.repeat(64);
    dynamo.setBinding({ rootVersion: '1', bindingDigest: expectedBindingDigest });
    const client = () => createSignedInspectedDynamoAuthority({ client: dynamo, identity, envelope, publicKey, expectedRootVersion: '1', expectedAnchorDigest, expectedBindingDigest, timeoutMs: 1000 });
    const authority = client();
    const executor = createAsyncCommitExecutor({ ...f.privateConfig, db: f.db, authority, orderedSpool: true });
    let recovery, recoveryAuthority;
    try {
      dynamo.loseResponseAfter(phase);
      await assert.rejects(executor.run({ db: f.db, phase: "nonce" }, tx => tx.prepare("SELECT prefix,counter,exhausted FROM intake_nonce_epochs WHERE installation=? AND purpose=? AND epoch=?").get("i", "payload", "e")), /uncertain/);
      assert.equal(executor.status().uncertain, true);
      assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log").get().n, phase === "confirm" ? 1 : 0);
      recoveryAuthority = client();
      recovery = createAsyncCommitExecutor({ ...f.privateConfig, db: f.db, authority: recoveryAuthority, orderedSpool: true });
      const result = await (phase === "reserve" ? recovery.reconcileUncommitted() : recovery.reconcileCommitted());
      assert.equal(result.reconciled, true);
      assert.equal(result.httpAcknowledgementPermitted, false);
      assert.equal(dynamo.read("STATE").state.S, "CONFIRMED");
      assert.equal(dynamo.read(`OP#${result.operationId}`).state.S, phase === "reserve" ? "CANCELLED" : "CONFIRMED");
      assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log").get().n, 1);
    } finally { recovery?.close(); recoveryAuthority?.close(); executor.close(); authority.close(); f.close(); }
  }
});

test('ordered spool journals intent and sequence atomically and deduplicates without reordering', async () => {
  const f=setup({ordered:true});
  try {
    assert.throws(()=>f.store.persist(intent()),/unavailable/);
    const one=await f.store.persistAsync(intent());
    const duplicate=await f.store.persistAsync(intent());
    const two=await f.store.persistAsync({...intent(),deliveryFields:['topic','second']});
    assert.equal(duplicate.status,'duplicate'); assert.equal(duplicate.id,one.id);
    assert.deepEqual(f.db.prepare('SELECT intent_id,sequence FROM intake_candidate_receipt_order ORDER BY sequence').all().map(row=>[row.intent_id,row.sequence]),[[one.id,1],[two.id,2]]);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log WHERE operation_type='intent'").get().n,2);
    assert.equal(f.executor.status().httpAcknowledgementPermitted,false);
  } finally { f.close(); }
});

test('ordered spool reconciles an uncertain confirmation without duplicating order', async () => {
  const f=setup({ordered:true}); let recovery;
  try {
    f.fail('confirm','intent');
    await assert.rejects(f.store.persistAsync(intent()));
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM intake_spool_intents').get().n,1);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM intake_candidate_receipt_order').get().n,1);
    f.fail('',''); recovery=f.executorFor();
    assert.equal((await recovery.reconcileCommitted()).reconciled,true);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM intake_candidate_receipt_order').get().n,1);
  } finally { recovery?.close(); f.close(); }
});

test('ordered receipt survives process death before authority confirmation', {timeout:15000}, async () => {
  const f=setup({ordered:true}); let child, reopened, recovery;
  try {
    const authorityPath=f.external.prepare('PRAGMA database_list').all().find(row=>row.name==='main').file;
    const worker=fileURLToPath(new URL('./helpers/ordered-crash-worker.mjs',import.meta.url));
    child=fork(worker,[f.spoolPath,authorityPath,JSON.stringify(f.genesis)],{stdio:['ignore','ignore','pipe','ipc'],execArgv:['--no-warnings']});
    const exiting=once(child,'exit');
    const [message]=await once(child,'message');
    assert.equal(message.type,'local-committed');
    assert.equal(f.external.prepare('SELECT state FROM state').get().state,'PREPARED');
    assert.equal(f.db.prepare('SELECT count(*) n FROM intake_spool_intents').get().n,1);
    assert.equal(f.db.prepare('SELECT count(*) n FROM intake_candidate_receipt_order').get().n,1);
    assert.equal(child.kill('SIGKILL'),true);
    const [code,signal]=await exiting;
    assert.equal(code,null); assert.equal(signal,'SIGKILL');
    reopened=new DatabaseSync(f.spoolPath); reopened.exec('PRAGMA foreign_keys=ON');
    recovery=f.executorFor(reopened);
    const reconciled=await recovery.reconcileCommitted();
    assert.equal(reconciled.reconciled,true); assert.equal(reconciled.httpAcknowledgementPermitted,false);
    recovery.close(); recovery=undefined; reopened.close(); reopened=undefined;
    const duplicate=await f.store.persistAsync(intent());
    assert.equal(duplicate.status,'duplicate');
    assert.equal(f.db.prepare('SELECT count(*) n FROM intake_spool_intents').get().n,1);
    assert.equal(f.db.prepare('SELECT count(*) n FROM intake_candidate_receipt_order').get().n,1);
  } finally {
    if(child && child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
    recovery?.close(); reopened?.close(); f.close();
  }
});

test('ordered reservation is cancelled after process death before SQLite commit', {timeout:15000}, async () => {
  const f=setup({ordered:true}); let child, reopened, recovery;
  try {
    f.external.exec('CREATE TABLE captured_operation(value TEXT NOT NULL)');
    const authorityPath=f.external.prepare('PRAGMA database_list').all().find(row=>row.name==='main').file;
    const worker=fileURLToPath(new URL('./helpers/ordered-crash-worker.mjs',import.meta.url));
    child=fork(worker,[f.spoolPath,authorityPath,JSON.stringify(f.genesis),'before-commit'],{stdio:['ignore','pipe','pipe','ipc'],execArgv:['--no-warnings']});
    const exiting=once(child,'exit');
    const [signal]=await once(child.stdout,'data');
    assert.equal(String(signal),'before-commit\n');
    assert.equal(f.external.prepare('SELECT state FROM state').get().state,'PREPARED');
    child.kill('SIGKILL');
    const [code,exitSignal]=await exiting;
    assert.equal(code,null); assert.equal(exitSignal,'SIGKILL');
    assert.equal(f.db.prepare('SELECT count(*) n FROM intake_spool_intents').get().n,0);
    assert.equal(f.db.prepare('SELECT count(*) n FROM intake_candidate_receipt_order').get().n,0);
    const operation=JSON.parse(f.external.prepare('SELECT value FROM captured_operation').get().value);
    const authority={...f.authority,async discoverPrepared(){return {transport:'RESPONSE_RECEIVED',remoteState:'PREPARED',operation};}};
    reopened=new DatabaseSync(f.spoolPath); reopened.exec('PRAGMA foreign_keys=ON');
    recovery=createAsyncCommitExecutor({...f.privateConfig,db:reopened,authority,orderedSpool:true});
    const reconciled=await recovery.reconcileUncommitted();
    assert.equal(reconciled.reconciled,true); assert.equal(reconciled.httpAcknowledgementPermitted,false);
    assert.equal(f.db.prepare("SELECT count(*) n FROM posta_freshness_log WHERE operation_type='cancel-intent'").get().n,1);
    recovery.close(); recovery=undefined; reopened.close(); reopened=undefined;
    assert.equal((await f.store.persistAsync(intent())).status,'persisted');
    assert.equal(f.db.prepare('SELECT count(*) n FROM intake_spool_intents').get().n,1);
    assert.equal(f.db.prepare('SELECT count(*) n FROM intake_candidate_receipt_order').get().n,1);
  } finally {
    if(child && child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
    recovery?.close(); reopened?.close(); f.close();
  }
});

test('ordered journal rolls back an intent without a sequence and leaves reservation uncertain', async () => {
  const f=setup({ordered:true});
  try {
    await assert.rejects(f.executor.run({db:f.db,phase:'intent'},tx=>{
      tx.prepare('INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('missing-order','i','t','g','unsubscribe','p',Buffer.alloc(32,1),Buffer.alloc(32,2),'key','e',Buffer.alloc(12),Buffer.from('fixture'),Buffer.alloc(16),'2026-11-05T12:00:00.000Z','pending');
    }),/uncertain/);
    assert.equal(f.db.prepare('SELECT count(*) n FROM intake_spool_intents').get().n,0);
    assert.equal(f.db.prepare('SELECT count(*) n FROM intake_candidate_receipt_order').get().n,0);
    assert.equal(f.external.prepare('SELECT state FROM state').get().state,'PREPARED');
    assert.equal(f.executor.status().uncertain,true);
  } finally { f.close(); }
});

test('ordered checkpoint refuses a replacement transaction across a cooperative yield', async () => {
  const f=setup({ordered:true,seedRecords:300});
  try {
    let replaced=false;
    setImmediate(()=>{
      f.db.exec('ROLLBACK; BEGIN IMMEDIATE');
      f.db.prepare('INSERT INTO intake_spool_conflicts(delivery,detected_at) VALUES(?,?)').run(Buffer.alloc(32,7),'foreign-transaction');
      replaced=true;
    });
    await assert.rejects(f.executor.run({db:f.db,phase:'conflict'},tx=>tx.prepare('INSERT OR IGNORE INTO intake_spool_conflicts(delivery,detected_at) VALUES (?,?)').run(Buffer.alloc(32,8),'should-not-run')),/uncertain/);
    assert.equal(replaced,true); assert.equal(f.db.isTransaction,true);
    assert.equal(f.db.prepare('SELECT count(*) n FROM intake_spool_conflicts').get().n,1);
    f.db.exec('ROLLBACK');
  } finally { if(f.db.isTransaction) f.db.exec('ROLLBACK'); f.close(); }
});

test("spool rejects a substituted lock result even after an intent commits", async () => {
  const f = setup();
  try {
    const c = f.privateConfig;
    const store = createSpoolStore({ db: f.db, installationId: c.installationId, tenantId: c.tenantId,
      generationId: c.generationId, policyVersion: c.policyVersion, maxRecords: c.maxRecords,
      maxPayloadBytes: c.maxPayloadBytes, clock: c.clock, keyProvider: c.keyProvider,
      attestationVerifier: c.attestationVerifier, withIdentityLock: c.withIdentityLock,
      asyncTransactionRunner: f.executor.run, schemaMode: "managed",
      async withAsyncIdentityLock(_id, callback) {
        await callback({ assertHeld: () => true });
        return { status: "duplicate", id: "substituted" };
      } });
    await assert.rejects(store.persistAsync(intent()));
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 1);
    await assert.rejects(store.persistAsync(intent()));
  } finally { f.close(); }
});

test('spool recovery never rolls back a foreign transaction opened during an authority await', async () => {
  const f=setup(); let recovery;
  try {
    assert.equal((await f.store.persistAsync(intent())).status,'persisted');
    f.executor.close();
    const authority={...f.authority,async observe(request) {
      assert.equal(f.db.isTransaction, false);
      f.db.exec('BEGIN IMMEDIATE');
      f.db.prepare('INSERT INTO intake_spool_conflicts(delivery,detected_at) VALUES(?,?)').run(Buffer.alloc(32,7),'foreign-transaction');
      return f.authority.observe(request);
    }};
    recovery=createAsyncCommitExecutor({...f.privateConfig,db:f.db,authority});
    await assert.rejects(recovery.reconcileCommitted(),/external recovery uncertain/);
    assert.equal(f.db.isTransaction,true);
    assert.equal(f.db.prepare("SELECT count(*) n FROM intake_spool_conflicts WHERE detected_at='foreign-transaction'").get().n,1);
    f.db.exec('COMMIT');
    assert.equal(f.db.prepare("SELECT count(*) n FROM intake_spool_conflicts WHERE detected_at='foreign-transaction'").get().n,1);
  } finally { recovery?.close(); if(f.db.isTransaction) f.db.exec('ROLLBACK'); f.close(); }
});

test("recovery barrier survives lost response and fences a delayed reservation before and after journal finalization", async () => {
  for (const lostResponse of [false, true]) {
    const f = setup(); let barrier; let recovery;
    try {
      const head = f.db.prepare("SELECT * FROM posta_freshness_head").get();
      const delayed = { operationId: "delayed-reserve", operationType: "nonce", expectedVersion: head.version, previousCommitment: head.commitment, previousPosition: head.position };
      f.fail(lostResponse ? "barrier-after" : "", "");
      barrier = f.executorFor();
      if (lostResponse) await assert.rejects(barrier.installRecoveryBarrier(), /uncertain/);
      else assert.equal((await barrier.installRecoveryBarrier()).barrierRecorded, true);
      assert.equal((await f.authority.reserve(delayed)).transport, "UNKNOWN");
      barrier.close(); barrier = null; f.fail("", "");
      recovery = f.executorFor();
      assert.equal((await recovery.reconcileUncommitted()).reconciled, true);
      assert.equal((await f.authority.reserve(delayed)).transport, "UNKNOWN");
      assert.equal(f.db.prepare("SELECT operation_type FROM posta_freshness_log").get().operation_type, "cancel-checkpoint");
      assert.equal(recovery.status().httpAcknowledgementPermitted, false);
    } finally { barrier?.close(); recovery?.close(); f.close(); }
  }
});

test("recovery barrier cannot overtake an existing prepared reservation", async () => {
  const f=setup(); let recovery;
  try {
    const head=f.db.prepare("SELECT * FROM posta_freshness_head").get();
    const old={operationId:"already-reserved",operationType:"nonce",expectedVersion:head.version,previousCommitment:head.commitment,previousPosition:head.position};
    assert.equal((await f.authority.reserve(old)).transport,"RESPONSE_RECEIVED");
    recovery=f.executorFor();
    await assert.rejects(recovery.installRecoveryBarrier(),/uncertain/);
    assert.equal(f.external.prepare("SELECT operation_id FROM state").get().operation_id,old.operationId);
    assert.equal(f.db.prepare("SELECT count(*) n FROM posta_freshness_log").get().n,0);
  } finally { recovery?.close(); f.close(); }
});

test("the real async spool awaits reserve, atomic journal and external confirmation for each commit", async () => {
  const f = setup();
  try {
    const result = await f.store.persistAsync(intent());
    assert.equal(result.status, "persisted");
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log WHERE state='CONFIRMED'").get().n, 4);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log").get().n, 4);
    assert.equal(f.db.prepare("SELECT position FROM posta_freshness_head").get().position, "4");
    assert.equal(f.external.prepare("SELECT position FROM state").get().position, "4");
    assert.equal(JSON.stringify(f.db.prepare("SELECT * FROM posta_freshness_log").all()).includes("person@example.invalid"), false);
    assert.equal(f.executor.status().clean, false);
    assert.equal(f.executor.status().httpAcknowledgementPermitted, false);
    assert.equal((await f.store.persistAsync(intent())).status, "duplicate");
  } finally { f.close(); }
});

test("restart reconciles a committed journal entry with a prepared authority, without granting admission", async () => {
  const f = setup();
  let recovery;
  try {
    f.fail("confirm", "intent");
    await assert.rejects(f.store.persistAsync(intent()));
    f.fail("", "");
    recovery = f.executorFor();
    const result = await recovery.reconcileCommitted();
    assert.equal(result.reconciled, true);
    assert.equal(result.clean, false);
    assert.equal(result.httpAcknowledgementPermitted, false);
    assert.equal(f.external.prepare("SELECT state FROM state").get().state, "CONFIRMED");
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 1);
    await assert.rejects(recovery.run({ db: f.db, phase: "nonce" }, () => {}));
    const retry = f.executorFor();
    try { assert.equal((await retry.reconcileCommitted()).reconciled, true); } finally { retry.close(); }
  } finally { recovery?.close(); f.close(); }
});

test("recovery rejects a prepared operation without its local commit and rejects an old clone", async () => {
  const f = setup();
  let recovery, clone, cloneExecutor;
  try {
    const clonePath = join(f.spoolPath, "../recovery-clone.sqlite");
    await backup(f.db, clonePath);
    f.fail("reserve", "nonce");
    await assert.rejects(f.store.persistAsync(intent()));
    recovery = f.executorFor();
    await assert.rejects(recovery.reconcileCommitted(), /uncertain/);
    assert.equal(f.external.prepare("SELECT state FROM state").get().state, "PREPARED");
    clone = new DatabaseSync(clonePath);
    cloneExecutor = f.executorFor(clone);
    await assert.rejects(cloneExecutor.reconcileCommitted(), /uncertain/);
    assert.equal(cloneExecutor.status().httpAcknowledgementPermitted, false);
  } finally { recovery?.close(); cloneExecutor?.close(); clone?.close(); f.close(); }
});

test("prepared without local commit is durably cancelled, including crash boundaries", async () => {
  for (const failure of ["", "claim-after", "cancel-before", "cancel-after"]) {
    const f = setup();
    let recovery;
    try {
      f.fail("reserve", "nonce");
      await assert.rejects(f.store.persistAsync(intent()));
      const previous = f.db.prepare("SELECT * FROM posta_freshness_head").get();
      f.fail(failure, "");
      recovery = f.executorFor();
      if (failure) await assert.rejects(recovery.reconcileUncommitted(), /uncertain/);
      else assert.equal((await recovery.reconcileUncommitted()).reconciled, true);
      recovery.close(); recovery = f.executorFor(); f.fail("", "");
      if (failure === "claim-after" || failure === "cancel-before") assert.equal((await recovery.reconcileUncommitted()).reconciled, true);
      else assert.equal((await recovery.reconcileCommitted()).reconciled, true);
      const head = f.db.prepare("SELECT * FROM posta_freshness_head").get();
      assert.equal(BigInt(head.version), BigInt(previous.version) + 2n);
      assert.equal(BigInt(head.position), BigInt(previous.position) + 1n);
      assert.equal(head.snapshot, previous.snapshot);
      assert.equal(f.db.prepare("SELECT operation_type FROM posta_freshness_log WHERE position=?").get(head.position).operation_type, "cancel-nonce");
      assert.equal(f.external.prepare("SELECT state FROM state").get().state, "CONFIRMED");
      assert.equal(f.external.prepare("SELECT state FROM log WHERE state='CANCELLED'").get().state, "CANCELLED");
      assert.equal(recovery.status().httpAcknowledgementPermitted, false);
      recovery.close(); recovery = f.executorFor();
      assert.equal((await recovery.run({ db: f.db, phase: "nonce" }, () => {})).confirmed, true);
      assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log WHERE operation_type='cancel-nonce'").get().n, 1);
    } finally { recovery?.close(); f.close(); }
  }
});

test("cancellation refuses a real local commit even when authority is prepared", async () => {
  const f = setup(); let recovery;
  try {
    f.fail("confirm", "intent");
    await assert.rejects(f.store.persistAsync(intent()));
    f.fail("", "");
    recovery = f.executorFor();
    await assert.rejects(recovery.reconcileUncommitted(), /uncertain/);
    assert.equal(f.external.prepare("SELECT state FROM state").get().state, "PREPARED");
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 1);
    recovery.close(); recovery = f.executorFor();
    assert.equal((await recovery.reconcileCommitted()).reconciled, true);
  } finally { recovery?.close(); f.close(); }
});

test("lost confirmation response is reconciled from the confirmed snapshot; corrupt local state fails closed", async () => {
  for (const corrupt of [false, true]) {
    const f = setup();
    let recovery;
    try {
      f.fail("confirm-after", "intent");
      await assert.rejects(f.store.persistAsync(intent()));
      assert.equal(f.external.prepare("SELECT state FROM state").get().state, "CONFIRMED");
      f.fail("", "");
      if (corrupt) f.db.exec("UPDATE intake_nonce_epochs SET counter=X'0000000000000064'");
      recovery = f.executorFor();
      if (corrupt) await assert.rejects(recovery.reconcileCommitted(), /uncertain/);
      else assert.equal((await recovery.reconcileCommitted()).reconciled, true);
      assert.equal(recovery.status().httpAcknowledgementPermitted, false);
    } finally { recovery?.close(); f.close(); }
  }
});

test("lost nonce confirmation preserves the reserved nonce but never creates an envelope", async () => {
  const f = setup();
  try {
    f.fail("confirm", "nonce");
    await assert.rejects(f.store.persistAsync(intent()), /reconciliation/);
    assert.equal(Buffer.from(f.db.prepare("SELECT counter FROM intake_nonce_epochs").get().counter).readBigUInt64BE(), 1n);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 0);
    assert.equal(f.external.prepare("SELECT state FROM state").get().state, "PREPARED");
    assert.equal(f.executor.status().uncertain, true);
    await assert.rejects(f.store.persistAsync(intent()));
  } finally { f.close(); }
});

test("lost confirmation after intention commit preserves its journal and reports uncertainty", async () => {
  const f = setup();
  try {
    f.fail("confirm", "intent");
    await assert.rejects(f.store.persistAsync(intent()), /reconciliation/);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 1);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log WHERE operation_type='intent'").get().n, 1);
    assert.equal(f.external.prepare("SELECT state FROM state").get().state, "PREPARED");
    assert.equal(f.executor.status().uncertain, true);
  } finally { f.close(); }
});

test("old backups and clones cannot advance the external authority silently", async () => {
  const f = setup();
  let cloned;
  let cloneExecutor;
  try {
    const clonePath = join(f.spoolPath, "../clone.sqlite");
    await backup(f.db, clonePath);
    assert.equal((await f.store.persistAsync(intent())).status, "persisted");
    cloned = new DatabaseSync(clonePath);
    cloneExecutor = f.executorFor(cloned);
    let invoked = false;
    await assert.rejects(cloneExecutor.run({ db: cloned, phase: "nonce" }, () => { invoked = true; }));
    assert.equal(invoked, false);
    assert.equal(Buffer.from(cloned.prepare("SELECT counter FROM intake_nonce_epochs").get().counter).readBigUInt64BE(), 0n);
    assert.equal(cloneExecutor.status().uncertain, true);
  } finally { cloneExecutor?.close(); cloned?.close(); f.close(); }
});

test("tampered journal or spool state cannot start a new external operation", async () => {
  for (const sql of ["DELETE FROM posta_freshness_log WHERE position='1'", "UPDATE intake_nonce_epochs SET counter=X'0000000000000064'"]) {
    const f = setup();
    try {
      await f.store.persistAsync(intent());
      f.db.exec(sql);
      const before = f.external.prepare("SELECT COUNT(*) n FROM log").get().n;
      await assert.rejects(f.executor.run({ db: f.db, phase: "nonce" }, () => { throw new Error("must not execute"); }));
      assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, before);
      assert.equal(f.executor.status().uncertain, true);
    } finally { f.close(); }
  }
});

test("a delayed callback cannot use the revoked transaction view or a retained statement", async () => {
  for (const retainStatement of [false, true]) {
    const f = setup();
    try {
      let laterError;
      await assert.rejects(f.executor.run({ db: f.db, phase: "conflict" }, (transaction) => {
        const sql = "INSERT OR IGNORE INTO intake_spool_conflicts(delivery,detected_at) VALUES (?,?)";
        const statement = retainStatement ? transaction.prepare(sql) : null;
        return Promise.resolve().then(() => {
          try { (statement || transaction.prepare(sql)).run(Buffer.alloc(32, 5), "fixture"); }
          catch (error) { laterError = error; }
        });
      }), /uncertain/);
      await new Promise((resolve) => setImmediate(resolve));
      assert.match(laterError?.message || "", /transaction capability unavailable/);
      assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_conflicts").get().n, 0);
      assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log").get().n, 0);
      assert.equal(f.external.prepare("SELECT state FROM state").get().state, "PREPARED");
      assert.equal(f.executor.status().uncertain, true);
    } finally { f.close(); }
  }
});


test("private composition owns the database and exposes only fixed operations", async () => {
  const f = setup();
  let spool;
  try {
    f.detach();
    spool = createPrivateAsyncSpool(f.privateConfig);
    assert.deepEqual(Object.keys(spool), ["persist", "status", "close"]);
    let getterInvoked = false;
    const malicious = { ...intent(), get callback() { getterInvoked = true; return () => {}; } };
    await assert.rejects(spool.persist(malicious));
    assert.equal(getterInvoked, false);
    await assert.rejects(spool.persist(intent()));
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, 0);
    await spool.close();
    await assert.rejects(spool.persist(intent()));
    const inspect = new DatabaseSync(f.spoolPath);
    try { assert.equal(inspect.prepare("SELECT COUNT(*) n FROM posta_freshness_log").get().n, 0); }
    finally { inspect.close(); }
  } finally { await spool?.close(); f.close(); }
});

test("private composition is disabled in production before inspecting options", () => {
  const old = process.env.NODE_ENV;
  let touched = false;
  try {
    process.env.NODE_ENV = "production";
    assert.throws(() => createPrivateAsyncSpool(new Proxy({}, { getPrototypeOf() { touched = true; throw new Error(); } })), /unavailable/);
    assert.equal(touched, false);
  } finally { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; }
});


test("transaction view rejects control, schema, journal and variant SQL before execution", async () => {
  for (const sql of ["COMMIT", "END", "ROLLBACK", "SAVEPOINT x", "/* bypass */ COMMIT", "-- bypass\nEND", "cOmMiT;", "PRAGMA user_version=9", "CREATE TABLE rogue(x)", "UPDATE posta_freshness_head SET position='9'", "SELECT 1", "INSERT OR IGNORE INTO intake_spool_conflicts(delivery,detected_at) VALUES (?,?) /* extra */"]) {
    const f = setup();
    try {
      await assert.rejects(f.executor.run({ db: f.db, phase: "conflict" }, (view) => {
        view.prepare("INSERT OR IGNORE INTO intake_spool_conflicts(delivery,detected_at) VALUES (?,?)").run(Buffer.alloc(32, 7), "fixture");
        view.prepare(sql).run();
      }), /uncertain/);
      assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_conflicts").get().n, 0, sql);
      assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log").get().n, 0, sql);
      assert.equal(f.executor.status().uncertain, true);
    } finally { f.close(); }
  }
});


test("phase capabilities reject mutations from every other operation family", async () => {
  const mutation = {
    binding: "INSERT INTO intake_material_guards(installation,purpose,key_id,epoch_id,verifier) VALUES(?,?,?,?,?)",
    nonce: "UPDATE intake_nonce_epochs SET counter=?,exhausted=? WHERE installation=? AND purpose=? AND epoch=? AND counter=? AND exhausted=0",
    intent: "INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    conflict: "INSERT OR IGNORE INTO intake_spool_conflicts(delivery,detected_at) VALUES (?,?)",
  };
  for (const phase of ["binding", "binding-check", "nonce", "intent", "conflict", "quarantine"]) {
    for (const [family, sql] of Object.entries(mutation)) {
      if (phase === family || (family === "conflict" && phase === "quarantine")) continue;
      const f = setup();
      try {
        await assert.rejects(f.executor.run({ db: f.db, phase }, (view) => view.prepare(sql)), /uncertain/, `${phase} / ${family}`);
        assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log").get().n, 0);
        assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_spool_conflicts").get().n, 0);
        assert.equal(f.external.prepare("SELECT state FROM state").get().state, "PREPARED");
        assert.equal(f.executor.status().uncertain, true);
      } finally { f.close(); }
    }
  }
});
