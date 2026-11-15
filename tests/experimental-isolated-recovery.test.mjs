import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID, sign, generateKeyPairSync } from 'node:crypto';
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { FRESHNESS_JOURNAL_SCHEMA, createAsyncCommitExecutor } from '../server/intake/async-commit-executor.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { computeCandidateOrderedSpoolCommitmentAsync } from '../server/intake/spool-checkpoint.mjs';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { buildExperimentalGenerationHandoverFinalization, buildGenerationHandoverTransaction, generationHandoverGenesisCommitment, generationHandoverSigningBytes, verifyGenerationHandover } from '../server/intake/generation-handover.mjs';
import { privateIntakeFixture } from './helpers/private-intake-fixture.mjs';
import { runExperimentalIsolatedRecovery, stageExperimentalRecoveredSpool, inspectExperimentalRecoveredHandover, inspectExperimentalPersistedRecovery, executeExperimentalRecoveredHandover, startExperimentalRecoveredHandover, startExperimentalPersistedFinalization } from '../server/intake/experimental-isolated-recovery.mjs';
import { createExperimentalGenerationHandoverRunner } from '../server/intake/experimental-generation-handover-runner.mjs';
import { snsStringToSign } from '../server/ses-events.mjs';

process.env.NODE_ENV = 'test';
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');

test('status-only observer does not trigger an unhandled rejection', () => {
  const script = `import { startExperimentalRecoveredHandover } from './server/intake/experimental-isolated-recovery.mjs';
    const operation = startExperimentalRecoveredHandover({}, 10);
    setTimeout(() => { if (operation.status().state !== 'uncertain') process.exitCode = 2; }, 30);`;
  const child = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', script], { env: { ...process.env, NODE_ENV: 'test' }, encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
});

for (const scenario of ['normal', 'handover-lost', 'handover-held', 'handover-tampered', 'tampered-copy', 'bad-sns', 'uncertain-main', 'held-main']) test(`isolated replay ${scenario} keeps original and dirty closed`, async () => {
  const generationId = randomUUID();
  const reference = { version: 2, installationId: 'i', tenantId: 't', jobId: 'j', contactId: 'c', email: 'person@example.invalid', subscriptionEpochId: 'epoch', purposeId: 'purpose', consentSnapshot: [{ epochId: 'epoch', purposeId: 'purpose', active: true }] };
  const f = privateIntakeFixture({ ordered: true, identity: { generationId }, resolveToken: () => ({ deliveryId: 'delivery', reference: Buffer.from(JSON.stringify(reference)) }) });
  const mainPath = join(f.spoolPath, '..', 'snapshot-main.sqlite');
  const dirtyPath = join(f.spoolPath, '..', 'generation.dirty');
  writeFileSync(join(f.spoolPath, '..', 'POSTA_SYNTHETIC_RECOVERY_ONLY'), 'posta-synthetic-recovery-v1\n', { mode: 0o600 });
  let main = new DatabaseSync(mainPath), output, restarted, failure, staged;
  try {
    await f.coordinator.submitUnsubscribe('fixture-secret-token');
    const certificate = readFileSync(new URL('./fixtures/sns-synthetic-cert/cert.pem', import.meta.url));
    const key = readFileSync(new URL('./fixtures/sns-synthetic-cert/key.pem', import.meta.url));
    const envelope = { Type: 'Notification', Message: JSON.stringify({ eventType: 'Delivery', mail: { messageId: 'provider' }, delivery: { recipients: ['person@example.invalid'] } }),
      MessageId: 'fixture-delivery', Timestamp: new Date().toISOString(), TopicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', SignatureVersion: '2',
      SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem' };
    envelope.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(envelope)), key).toString('base64');
    if (scenario === 'bad-sns') envelope.Message = envelope.Message.replace('Delivery', 'Bounce');
    await f.coordinator.submitSns(envelope);
    await f.coordinator.close();
    main.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,email TEXT,status TEXT,mode TEXT,provider_id TEXT);
      CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER);
      CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,PRIMARY KEY(tenant,email));
      CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,current INTEGER,PRIMARY KEY(tenant,contact,epoch_id,purpose_id));
      CREATE TABLE intake_replay_effects(installation TEXT,tenant TEXT,epoch_id TEXT,purpose_id TEXT,PRIMARY KEY(installation,tenant,epoch_id,purpose_id));
      CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT,PRIMARY KEY(installation,intent_id));
      CREATE TABLE job_feedback(job TEXT PRIMARY KEY,status TEXT,created TEXT);
      CREATE TABLE provider_events(id TEXT PRIMARY KEY,provider_id TEXT,type TEXT,created TEXT);
      CREATE TABLE sns_event_identities(topic_arn TEXT,message_id TEXT,digest_version INTEGER,digest BLOB,mapping_digest BLOB,PRIMARY KEY(topic_arn,message_id));
      CREATE TABLE intake_job_consent(job TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,created TEXT);
      CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT);
      INSERT INTO jobs VALUES('j','t','c','person@example.invalid','queued','ses','provider');
      INSERT INTO contacts VALUES('c','t','person@example.invalid','subscribed',1);
      INSERT INTO intake_subscription_epochs VALUES('t','c','epoch','purpose',1);
      INSERT INTO intake_job_consent VALUES('j','t','c','epoch','purpose','fixture');`);
    main.exec(FRESHNESS_JOURNAL_SCHEMA.head); main.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    const identity = { ...f.identity, storeId: 'main' };
    const common = { integrityKey: f.integrityKey, assertFence: () => true, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 };
    main.exec('BEGIN'); const snapshot = computeMainCommitment({ db: main, ...identity, ...common }); main.exec('ROLLBACK');
    const genesis = { position: '0', version: '0', commitment: 'b'.repeat(64), snapshot: snapshot.commitment };
    main.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
    main.close(); main = undefined; chmodSync(mainPath, 0o600);
    writeFileSync(dirtyPath, `${JSON.stringify({ boot: randomUUID(), generation: generationId, invocation: 'a'.repeat(32), v: 1 })}\n`, { mode: 0o600 });
    const state = { state: 'CONFIRMED', version: '0', position: '0', commitment: genesis.commitment };
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const authority = {
      async reserve(r) { if (state.state !== 'CONFIRMED' || state.version !== r.expectedVersion || state.position !== r.previousPosition || state.commitment !== r.previousCommitment) return { transport: 'UNKNOWN' }; Object.assign(state, { state: 'PREPARED', operationId: r.operationId }); return { transport: 'RESPONSE_RECEIVED' }; },
      async confirm(r) { if (state.state !== 'PREPARED' || state.operationId !== r.operationId) return { transport: 'UNKNOWN' }; if (scenario === 'uncertain-main' && r.operationType === 'replay-main') return { transport: 'UNKNOWN' }; if (scenario === 'held-main' && r.operationType === 'replay-main') { enter(); await held; return { transport: 'UNKNOWN' }; } Object.assign(state, { state: 'CONFIRMED', version: (BigInt(r.expectedVersion) + 2n).toString(), position: r.position, commitment: r.nextCommitment }); return { transport: 'RESPONSE_RECEIVED' }; },
      async observe(r) { return { transport: 'RESPONSE_RECEIVED', remoteState: state.state === 'PREPARED' && state.operationId === r.operationId ? 'PREPARED' : state.state === 'CONFIRMED' && state.commitment === r.nextCommitment ? 'CONFIRMED' : 'UNCERTAIN' }; },
    };
    const originalHashes = { main: sha(mainPath), spool: sha(f.spoolPath), dirty: sha(dirtyPath) };
    const config = { mainSnapshot: mainPath, spoolSnapshot: f.spoolPath, dirtySnapshot: dirtyPath,
      expectedMainSha256: originalHashes.main, expectedSpoolSha256: originalHashes.spool, expectedDirtySha256: originalHashes.dirty,
      spoolOptions: f.spoolOptions, mainExecutorOptions: { ...identity, ...common, authority, genesis, resourceKind: 'main', requireScopedGuard: true },
      withGlobalLock: f.withGlobalLock, policy: { allowCurrent: true, allowHistorical: false }, topicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', region: 'us-east-2',
      fetchCertificate: async () => new Response(certificate), batchSize: 2, maxPasses: 2 };
    await assert.rejects(runExperimentalIsolatedRecovery({ ...config, expectedDirtySha256: '0'.repeat(64) }));
    const wrongDirty = join(f.spoolPath, '..', 'wrong-generation.dirty');
    writeFileSync(wrongDirty, `${JSON.stringify({ boot: randomUUID(), generation: randomUUID(), invocation: 'a'.repeat(32), v: 1 })}\n`, { mode: 0o600 });
    await assert.rejects(runExperimentalIsolatedRecovery({ ...config, dirtySnapshot: wrongDirty, expectedDirtySha256: sha(wrongDirty) }));
    rmSync(wrongDirty);
    const oversizedDirty = join(f.spoolPath, '..', 'oversized.dirty');
    writeFileSync(oversizedDirty, Buffer.alloc(4097), { mode: 0o600 });
    await assert.rejects(runExperimentalIsolatedRecovery({ ...config, dirtySnapshot: oversizedDirty, expectedDirtySha256: sha(oversizedDirty) }));
    rmSync(oversizedDirty);
    if (!['normal', 'handover-lost', 'handover-held', 'handover-tampered', 'tampered-copy'].includes(scenario)) {
      const replay = runExperimentalIsolatedRecovery(config);
      if (scenario === 'held-main') {
        let settled = false;
        void replay.then(() => { settled = true; }, () => { settled = true; });
        await entered; await new Promise(resolve => setImmediate(resolve));
        assert.equal(settled, false);
        assert.equal(state.state, 'PREPARED');
        release();
      }
      await assert.rejects(replay, error => { failure = error; return /requires reconciliation/.test(error.message); });
      assert.ok(failure.artifacts?.directory);
      const original = new DatabaseSync(mainPath, { readOnly: true });
      try {
        assert.equal(original.prepare('SELECT status FROM contacts').get().status, 'subscribed');
        assert.equal(original.prepare('SELECT count(*) n FROM sns_event_identities').get().n, 0);
        assert.equal(JSON.parse(readFileSync(dirtyPath, 'utf8')).generation, generationId);
      } finally { original.close(); }
      assert.deepEqual({ main: sha(mainPath), spool: sha(f.spoolPath), dirty: sha(dirtyPath) }, originalHashes);
      if (scenario === 'uncertain-main' || scenario === 'held-main') assert.equal(state.state, 'PREPARED');
      const closed = await failure.closeAfterDrain();
      assert.equal(closed.localHandlesClosed, true); assert.equal(closed.reconciliationRequired, true);
      assert.equal(closed.admission, false); assert.equal(closed.ack, false);
      return;
    }
    output = await runExperimentalIsolatedRecovery(config);
    assert.equal(output.localReplayComplete, true); assert.equal(output.examined, 2);
    assert.equal(output.admission, false); assert.equal(output.ack, false); assert.equal(output.productionReady, false);
    const copied = new DatabaseSync(output.artifacts.mainPath, { readOnly: true });
    const original = new DatabaseSync(mainPath, { readOnly: true });
    try {
      assert.equal(copied.prepare('SELECT status FROM contacts').get().status, 'unsubscribed');
      assert.equal(original.prepare('SELECT status FROM contacts').get().status, 'subscribed');
      assert.equal(copied.prepare('SELECT count(*) n FROM sns_event_identities').get().n, 1);
      assert.equal(original.prepare('SELECT count(*) n FROM sns_event_identities').get().n, 0);
      assert.equal(readFileSync(dirtyPath, 'utf8'), readFileSync(output.artifacts.dirtyPath, 'utf8'));
    } finally { copied.close(); original.close(); }
    assert.deepEqual({ main: sha(mainPath), spool: sha(f.spoolPath), dirty: sha(dirtyPath) }, originalHashes);
    const newGenerationId = randomUUID(), newKey = Buffer.alloc(32, 8);
    const spoolCopy = new DatabaseSync(output.artifacts.spoolPath, { readOnly: true });
    let head, nextSnapshot;
    try {
      head = spoolCopy.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head').get();
      spoolCopy.exec('BEGIN');
      nextSnapshot = await computeCandidateOrderedSpoolCommitmentAsync({ db: spoolCopy, installationId: 'i', storeId: 's', generationId: newGenerationId, epochId: 'e2', policyVersion: 'p', integrityKey: newKey, assertFence: () => true, maxRows: 1000, maxBytes: 100000 });
      spoolCopy.exec('ROLLBACK');
    } finally { spoolCopy.close(); }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const digest = bytes => createHash('sha256').update(bytes).digest('hex');
    const table = { account: '123456789012', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
    const anchor = rootVersion => {
      const payload = { format: 1, installationId: 'i', storeId: 's', rootVersion, table };
      const bytes = authorityAnchorSigningBytes(payload);
      return { envelope: { payload, signature: sign(null, bytes, privateKey).toString('base64url') }, digest: digest(bytes) };
    };
    const old = anchor('1'), next = anchor('2');
    const oldBinding = { installationId: 'i', storeId: 's', generationId, epochId: 'e', apiId: 'abcde', certificateSha256: 'a'.repeat(64), anchorDigest: old.digest, rootVersion: '1' };
    const newBinding = { ...oldBinding, generationId: newGenerationId, epochId: 'e2', certificateSha256: 'b'.repeat(64), anchorDigest: next.digest, rootVersion: '2' };
    const payload = { format: 1, handoverId: 'fixture', installationId: 'i', storeId: 's', oldGenerationId: generationId, newGenerationId, oldEpochId: 'e', newEpochId: 'e2', oldRootVersion: '1', newRootVersion: '2', oldBindingDigest: digest(mediatorBindingBytes(oldBinding)), newBindingDigest: digest(mediatorBindingBytes(newBinding)), oldHead: head, newGenesis: { position: '0', version: (BigInt(head.version) + 1n).toString(), commitment: 'd'.repeat(64), snapshot: nextSnapshot.commitment } };
    payload.newGenesis.commitment = generationHandoverGenesisCommitment(payload, newKey);
    const bytes = generationHandoverSigningBytes(payload);
    const verified = verifyGenerationHandover({ envelope: { payload, signature: sign(null, bytes, privateKey).toString('base64url') }, publicKey, oldBinding, newBinding, oldAnchor: old.envelope, newAnchor: next.envelope, expectedDigest: digest(bytes) });
    const inspectionDb = new DatabaseSync(output.artifacts.spoolPath, { readOnly: true });
    const inspectionExecutor = createAsyncCommitExecutor({ ...f.spoolOptions, db: inspectionDb, assertFence: () => true, orderedSpool: true });
    try { assert.equal((await inspectionExecutor.inspectGenerationHandover(verified, { newIntegrityKey: newKey, newPolicyVersion: 'p' })).localChainAndSnapshotsMatch, true); }
    finally { inspectionExecutor.close(); inspectionDb.close(); }
    const fence = () => true;
    const stageOptions = { replay: output, verified, parentDirectory: output.artifacts.directory, oldOptions: f.spoolOptions, newIntegrityKey: newKey, newPolicyVersion: 'p', assertFence: fence };
    if (scenario === 'tampered-copy') {
      appendFileSync(output.artifacts.mainPath, 'tampered');
      await assert.rejects(stageExperimentalRecoveredSpool(stageOptions), /requires reconciliation/);
      assert.deepEqual({ main: sha(mainPath), spool: sha(f.spoolPath), dirty: sha(dirtyPath) }, originalHashes);
      return;
    }
    await assert.rejects(stageExperimentalRecoveredSpool({ ...stageOptions, replay: { ...output } }));
    await assert.rejects(stageExperimentalRecoveredSpool({ ...stageOptions, verified: { ...verified } }));
    const wrongGeneration = randomUUID();
    const wrongOldBinding = { ...oldBinding, generationId: wrongGeneration };
    const wrongPayload = { ...payload, oldGenerationId: wrongGeneration, oldBindingDigest: digest(mediatorBindingBytes(wrongOldBinding)), newGenesis: { ...payload.newGenesis } };
    wrongPayload.newGenesis.commitment = generationHandoverGenesisCommitment(wrongPayload, newKey);
    const wrongBytes = generationHandoverSigningBytes(wrongPayload);
    const wrongVerified = verifyGenerationHandover({ envelope: { payload: wrongPayload, signature: sign(null, wrongBytes, privateKey).toString('base64url') }, publicKey, oldBinding: wrongOldBinding, newBinding, oldAnchor: old.envelope, newAnchor: next.envelope, expectedDigest: digest(wrongBytes) });
    await assert.rejects(stageExperimentalRecoveredSpool({ ...stageOptions, verified: wrongVerified }));
    staged = await stageExperimentalRecoveredSpool(stageOptions);
    assert.equal(staged.staged, true); assert.equal(staged.admission, false); assert.equal(staged.productionReady, false);
    assert.deepEqual({ main: sha(mainPath), spool: sha(f.spoolPath), dirty: sha(dirtyPath) }, originalHashes);
    const pk = 'INSTALL#i#STORE#s', tx = buildGenerationHandoverTransaction(verified);
    const observation = { $metadata: { httpStatusCode: 200 }, Responses: [
      { Item: { pk: { S: pk }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'i' }, store_id: { S: 's' }, generation_id: { S: newGenerationId }, epoch_id: { S: 'e2' }, version: { N: payload.newGenesis.version }, position: { N: '0' }, commitment: { S: payload.newGenesis.commitment }, state: { S: 'HANDOVER' } } },
      { Item: { pk: { S: pk }, sk: { S: `GEN#${generationId}` }, generation_id: { S: generationId }, binding_digest: { S: payload.oldBindingDigest } } },
      { Item: tx.TransactItems[2].Put.Item },
    ] };
    const inspectOptions = { staged, verified, expectedArchiveSha256: staged.copies.sha256, oldOptions: f.spoolOptions, newIntegrityKey: newKey, newPolicyVersion: 'p', observe: async () => observation, assertFence: fence };
    assert.deepEqual(await inspectExperimentalRecoveredHandover(inspectOptions), { remoteState: 'HANDOVER_RECORDED', admission: false, ack: false, productionReady: false, externalRecoveryVerified: false });
    const reverified = verifyGenerationHandover({ envelope: { payload, signature: sign(null, bytes, privateKey).toString('base64url') }, publicKey, oldBinding, newBinding, oldAnchor: old.envelope, newAnchor: next.envelope, expectedDigest: digest(bytes) });
    const persisted = { mainSnapshot: output.artifacts.mainPath, spoolSnapshot: output.artifacts.spoolPath, dirtySnapshot: output.artifacts.dirtyPath,
      expectedMainSha256: sha(output.artifacts.mainPath), expectedSpoolSha256: sha(output.artifacts.spoolPath), expectedDirtySha256: sha(output.artifacts.dirtyPath), verified: reverified,
      recovery: { parentDirectory: output.artifacts.directory, directory: staged.copies.directory, expectedArchiveSha256: staged.copies.sha256, oldOptions: f.spoolOptions, newIntegrityKey: newKey, newPolicyVersion: 'p' }, observe: async () => observation, assertFence: fence };
    assert.deepEqual(await inspectExperimentalPersistedRecovery(persisted), { remoteState: 'HANDOVER_RECORDED', admission: false, ack: false, productionReady: false, externalRecoveryVerified: false });
    const childInput = { ...persisted, verified: undefined, observe: undefined, assertFence: undefined,
      recovery: { ...persisted.recovery, oldOptions: { ...f.identity, tenantId: 't', genesis: f.genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 }, newIntegrityKey: newKey.toString('base64') },
      signed: { envelope: { payload, signature: sign(null, bytes, privateKey).toString('base64url') }, publicKey: publicKey.export({ type: 'spki', format: 'pem' }), oldBinding, newBinding, oldAnchor: old.envelope, newAnchor: next.envelope, expectedDigest: digest(bytes) }, observation };
    const script = `import { readFileSync } from 'node:fs';
      import { createPublicKey } from 'node:crypto';
      import { verifyGenerationHandover } from './server/intake/generation-handover.mjs';
      import { inspectExperimentalPersistedRecovery, startExperimentalPersistedFinalization } from './server/intake/experimental-isolated-recovery.mjs';
      import { buildExperimentalGenerationHandoverFinalization } from './server/intake/generation-handover.mjs';
      const input = JSON.parse(readFileSync(0, 'utf8'));
      input.signed.publicKey = createPublicKey(input.signed.publicKey);
      const verified = verifyGenerationHandover(input.signed);
      const guard = () => true;
      const authority = { reserve: async () => { throw Error('unexpected'); }, confirm: async () => { throw Error('unexpected'); }, observe: async () => { throw Error('unexpected'); } };
      input.recovery.oldOptions = { ...input.recovery.oldOptions, integrityKey: Buffer.alloc(32, 9), authority, assertFence: guard };
      input.recovery.newIntegrityKey = Buffer.from(input.recovery.newIntegrityKey, 'base64');
      const options = { ...input, verified, assertFence: guard, observe: async () => input.observation };
      const result = await inspectExperimentalPersistedRecovery(options);
      let writes = 0;
      const operation = startExperimentalPersistedFinalization({ inspection: result, write: async request => {
        if (JSON.stringify(request) !== JSON.stringify(buildExperimentalGenerationHandoverFinalization(verified))) throw Error('wrong request');
        writes++; input.observation.Responses[0].Item.state.S = 'CONFIRMED';
        return { $metadata: { httpStatusCode: 200 } };
      } });
      const completed = await operation.completion;
      process.stdout.write(JSON.stringify({ result, completed, writes, status: operation.status() }));`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { input: JSON.stringify(childInput), encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test' }, timeout: 15000 });
    assert.equal(child.status, 0, child.stderr);
    const childResult = JSON.parse(child.stdout);
    assert.equal(childResult.result.remoteState, 'HANDOVER_RECORDED');
    assert.equal(childResult.completed.observed, 'FINALIZATION_RECORDED');
    assert.equal(childResult.completed.admission, false); assert.equal(childResult.completed.ack, false);
    assert.equal(childResult.writes, 1); assert.equal(childResult.status.state, 'finished');
    let remoteState = 'HANDOVER', finalizeWrites = 0, enteredFinalWrite, releaseFinalWrite;
    const finalWriteEntered = new Promise(resolve => { enteredFinalWrite = resolve; });
    const heldFinalWrite = new Promise(resolve => { releaseFinalWrite = resolve; });
    const restartedOptions = { ...persisted, observe: async () => { const reply = structuredClone(observation); reply.Responses[0].Item.state.S = remoteState; return reply; } };
    const stale = await inspectExperimentalPersistedRecovery(restartedOptions);
    remoteState = 'CONFIRMED';
    const staleAttempt = startExperimentalPersistedFinalization({ inspection: stale, write: async () => { finalizeWrites++; } });
    await assert.rejects(staleAttempt.completion); assert.equal(finalizeWrites, 0);
    remoteState = 'HANDOVER';
    let flipMode = false;
    const modeOptions = { ...restartedOptions, assertFence: () => {
      if (flipMode && new Error().stack.includes('finalizeExperimentalPersistedRecovery') && !new Error().stack.includes('inspectExperimentalPersistedRecovery')) process.env.NODE_ENV = 'production';
      return true;
    } };
    const modeInspection = await inspectExperimentalPersistedRecovery(modeOptions);
    flipMode = true;
    try {
      const modeAttempt = startExperimentalPersistedFinalization({ inspection: modeInspection, write: async () => { finalizeWrites++; } });
      await assert.rejects(modeAttempt.completion);
      assert.equal(process.env.NODE_ENV, 'production'); assert.equal(finalizeWrites, 0);
    } finally { process.env.NODE_ENV = 'test'; }
    for (const blockedWrite of [1, 2]) {
      let writeChecks = 0, actualWrites = 0;
      const modeRunner = createExperimentalGenerationHandoverRunner({ verified, recovery: persisted.recovery,
        assertFence: () => { if (new Error().stack.includes('writeOnce') && ++writeChecks === blockedWrite) process.env.NODE_ENV = 'production'; return true; },
        write: async () => { actualWrites++; return { $metadata: { httpStatusCode: 200 } }; }, observe: async () => observation });
      try {
        await assert.rejects(modeRunner.run());
        assert.equal(process.env.NODE_ENV, 'production'); assert.equal(actualWrites, blockedWrite - 1);
      } finally { process.env.NODE_ENV = 'test'; }
    }
    const recovered = await inspectExperimentalPersistedRecovery(restartedOptions);
    const finalize = startExperimentalPersistedFinalization({ inspection: recovered, async write(request) {
      assert.deepEqual(request, buildExperimentalGenerationHandoverFinalization(reverified));
      finalizeWrites++; remoteState = 'CONFIRMED'; enteredFinalWrite();
      await heldFinalWrite; throw new Error('lost response after synthetic commit');
    } }, 10);
    const finalizeCompletion = finalize.completion.then(() => 'unexpected', () => 'uncertain');
    await finalWriteEntered;
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(finalize.status().state, 'pending-too-long');
    const duplicate = startExperimentalPersistedFinalization({ inspection: recovered, write: async () => { throw Error('must not write'); } });
    await assert.rejects(duplicate.completion);
    releaseFinalWrite(); assert.equal(await finalizeCompletion, 'uncertain');
    assert.equal(finalize.status().state, 'uncertain'); assert.equal(finalizeWrites, 1);
    const afterUnknown = await inspectExperimentalPersistedRecovery(restartedOptions);
    assert.equal(afterUnknown.remoteState, 'FINALIZATION_RECORDED');
    const refused = startExperimentalPersistedFinalization({ inspection: afterUnknown, write: async () => { finalizeWrites++; } });
    await assert.rejects(refused.completion); assert.equal(finalizeWrites, 1);
    let persistObserved = false;
    await assert.rejects(inspectExperimentalPersistedRecovery({ ...persisted, expectedDirtySha256: '0'.repeat(64), observe: async () => { persistObserved = true; return observation; } }));
    assert.equal(persistObserved, false);
    await assert.rejects(inspectExperimentalPersistedRecovery({ ...persisted, verified: wrongVerified, observe: async () => { persistObserved = true; return observation; } }));
    assert.equal(persistObserved, false);
    let observed = false;
    const uncertain = await inspectExperimentalRecoveredHandover({ ...inspectOptions, expectedArchiveSha256: '0'.repeat(64), observe: async () => { observed = true; return observation; } });
    assert.equal(uncertain.remoteState, 'UNCERTAIN'); assert.equal(observed, false);
    restarted = await runExperimentalIsolatedRecovery({ ...config, mainSnapshot: output.artifacts.mainPath, spoolSnapshot: output.artifacts.spoolPath, dirtySnapshot: output.artifacts.dirtyPath,
      expectedMainSha256: sha(output.artifacts.mainPath), expectedSpoolSha256: sha(output.artifacts.spoolPath), expectedDirtySha256: sha(output.artifacts.dirtyPath) });
    assert.equal(restarted.localReplayComplete, true); assert.equal(restarted.examined, 0);
    assert.equal(restarted.admission, false); assert.equal(restarted.externalRecoveryVerified, false);
    let syntheticState = 'old', writes = 0, releaseWrite, enteredWrite;
    const heldWrite = new Promise(resolve => { releaseWrite = resolve; });
    const writeEntered = new Promise(resolve => { enteredWrite = resolve; });
    const runOptions = { ...inspectOptions,
      async write(request) {
        writes++;
        if (syntheticState === 'old') { assert.deepEqual(request, tx); syntheticState = 'HANDOVER'; }
        else { assert.equal(syntheticState, 'HANDOVER'); assert.deepEqual(request, buildExperimentalGenerationHandoverFinalization(verified)); syntheticState = 'CONFIRMED'; }
        if (scenario === 'handover-lost') throw new Error('response lost after synthetic commit');
        if (scenario === 'handover-held') { enteredWrite(); await heldWrite; throw new Error('unknown after delayed write'); }
        if (scenario === 'handover-tampered' && writes === 2) appendFileSync(staged.copies.archivePath, 'tampered');
        return { $metadata: { httpStatusCode: 200 } };
      },
      async observe() { assert.notEqual(syntheticState, 'old'); const result = structuredClone(observation); result.Responses[0].Item.state.S = syntheticState; return result; } };
    if (scenario === 'handover-held') {
      const operation = startExperimentalRecoveredHandover(runOptions, 10);
      const completion = operation.completion.then(() => 'unexpected', () => 'uncertain');
      await writeEntered;
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.equal(operation.status().state, 'pending-too-long');
      assert.equal(writes, 1); assert.equal(syntheticState, 'HANDOVER');
      await assert.rejects(executeExperimentalRecoveredHandover(runOptions));
      releaseWrite();
      assert.equal(await completion, 'uncertain');
      assert.equal(operation.status().state, 'uncertain');
    } else if (scenario === 'handover-lost' || scenario === 'handover-tampered') {
      await assert.rejects(executeExperimentalRecoveredHandover(runOptions), /requires reconciliation/);
      assert.equal(writes, scenario === 'handover-lost' ? 1 : 2);
      assert.equal(syntheticState, scenario === 'handover-lost' ? 'HANDOVER' : 'CONFIRMED');
    } else {
      assert.deepEqual(await executeExperimentalRecoveredHandover(runOptions), { observed: 'FINALIZATION_RECORDED', admission: false, ack: false, productionReady: false, externalRecoveryVerified: false });
      assert.equal(writes, 2); assert.equal(syntheticState, 'CONFIRMED');
    }
    await assert.rejects(executeExperimentalRecoveredHandover(runOptions));
    assert.deepEqual({ main: sha(mainPath), spool: sha(f.spoolPath), dirty: sha(dirtyPath) }, originalHashes);
  } finally {
    main?.close(); if (failure?.artifacts) rmSync(failure.artifacts.directory, { recursive: true, force: true });
    if (restarted) rmSync(restarted.artifacts.directory, { recursive: true, force: true });
    if (output) rmSync(output.artifacts.directory, { recursive: true, force: true });
    await f.close();
  }
});


test('synthetic marker FIFO, symlink or oversized file is refused without blocking', { timeout: 15000 }, () => {
  for (const kind of ['fifo', 'symlink', 'oversized']) {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'posta-async-coordinator-'));
    const marker = join(directory, 'POSTA_SYNTHETIC_RECOVERY_ONLY');
    try {
      if (kind === 'fifo') assert.equal(spawnSync('/usr/bin/mkfifo', ['-m', '600', marker]).status, 0);
      else if (kind === 'symlink') { const target = join(directory, 'target'); writeFileSync(target, 'posta-synthetic-recovery-v1\n', { mode: 0o600 }); symlinkSync(target, marker); }
      else writeFileSync(marker, Buffer.alloc(1024 * 1024), { mode: 0o600 });
      const module = pathToFileURL(join(process.cwd(), 'server/intake/experimental-isolated-recovery.mjs')).href;
      const source = `import {runExperimentalIsolatedRecovery as run} from ${JSON.stringify(module)};
        const p=process.argv[1];
        try { await run({mainSnapshot:p+'/main',spoolSnapshot:p+'/spool',dirtySnapshot:p+'/dirty',spoolOptions:{},mainExecutorOptions:{},withGlobalLock(){},fetchCertificate(){},maxPasses:1}); process.exitCode=2; }
        catch { process.exitCode=0; }`;
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', source, directory], { env: { PATH: process.env.PATH, NODE_ENV: 'test' }, timeout: 3000 });
      assert.equal(child.error, undefined, `${kind} blocked`);
      assert.equal(child.status, 0, `${kind} was not refused`);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }
});
