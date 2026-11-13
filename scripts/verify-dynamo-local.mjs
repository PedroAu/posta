// Fixture against DynamoDB Local only, on an isolated Docker network. Never
// use this endpoint name or static credentials for AWS. No production data.
import { randomBytes } from 'node:crypto';
import { CreateTableCommand, DeleteTableCommand, DescribeTableCommand, DynamoDBClient, PutItemCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { createFreshnessDynamoClientCore } from '../server/intake/freshness-dynamo-client-core.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createNonceAllocator } from '../server/intake/envelope.mjs';
import { initializeManagedSpoolSchema } from '../server/intake/spool-schema.mjs';
import { computeSpoolCommitment } from '../server/intake/spool-checkpoint.mjs';
import { createAsyncCommitExecutor, FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';
import { createSpoolStore } from '../server/intake/spool-store.mjs';
import { runCrashFixture } from './dynamo-local-crash-fixture.mjs';
import { runHttpFixture } from './dynamo-local-http-fixture.mjs';
import { runSignedDlqFixture } from './dynamo-local-signed-dlq-fixture.mjs';
import { runProcessRaces } from './dynamo-local-process-race.mjs';
import { demonstrateFenceGap } from './dynamo-local-fence-gap.mjs';

const table = `posta_fixture_${randomBytes(8).toString('hex')}`;
const client = new DynamoDBClient({ endpoint: 'http://dynamo:8000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy });
const identity = { table, installationId: 'fixture', storeId: 'fixture', generationId: 'fixture', epochId: 'fixture' };
let created = false, authority;
try {
  await client.send(new CreateTableCommand({ TableName: table, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] }));
  created = true;
  const description = await client.send(new DescribeTableCommand({ TableName: table }));
  if (description.Table?.TableStatus !== 'ACTIVE') throw new Error('fixture table unavailable');
  const base = { operationId: 'first', operationType: 'nonce', expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) };
  await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: 'INSTALL#fixture#STORE#fixture' }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'fixture' }, store_id: { S: 'fixture' }, generation_id: { S: 'fixture' }, epoch_id: { S: 'fixture' }, version: { N: '0' }, position: { N: '0' }, commitment: { S: 'a'.repeat(64) }, state: { S: 'CONFIRMED' } } }));
  authority = createFreshnessDynamoClientCore({ client, identity, timeoutMs: 5000 });
  if ((await authority.reserve(base)).transport !== 'RESPONSE_RECEIVED' || (await authority.observe(base)).remoteState !== 'PREPARED') throw new Error('reservation unavailable');
  const confirm = { ...base, position: '1', nextCommitment: 'b'.repeat(64) };
  if ((await authority.confirm(confirm)).transport !== 'RESPONSE_RECEIVED' || (await authority.observe(confirm)).remoteState !== 'CONFIRMED') throw new Error('confirmation unavailable');
  const next = { operationId: 'second', operationType: 'nonce', expectedVersion: '2', previousPosition: '1', previousCommitment: 'b'.repeat(64) };
  if ((await authority.reserve(next)).transport !== 'RESPONSE_RECEIVED' || (await authority.claimCancellation(next)).transport !== 'RESPONSE_RECEIVED' || (await authority.observe(next)).remoteState !== 'CANCELLING') throw new Error('cancellation claim unavailable');
  const cancel = { ...next, position: '2', nextCommitment: 'c'.repeat(64) };
  if ((await authority.finalizeCancellation(cancel)).transport !== 'RESPONSE_RECEIVED' || (await authority.observe(cancel)).remoteState !== 'CANCELLED') throw new Error('cancellation unavailable');
  const barrier = { operationId: 'third', operationType: 'checkpoint', expectedVersion: '4', previousPosition: '2', previousCommitment: 'c'.repeat(64) };
  if ((await authority.installRecoveryBarrier(barrier)).transport !== 'RESPONSE_RECEIVED' || (await authority.observe(barrier)).remoteState !== 'CANCELLING') throw new Error('barrier unavailable');
  const barrierEnd = { ...barrier, position: '3', nextCommitment: 'd'.repeat(64) };
  if ((await authority.finalizeCancellation(barrierEnd)).transport !== 'RESPONSE_RECEIVED' || (await authority.observe(barrierEnd)).remoteState !== 'CANCELLED') throw new Error('barrier finalization unavailable');
  const stale = createFreshnessDynamoClientCore({ client, identity, timeoutMs: 5000 });
  try {
    // DynamoDB may return the cached success for this exact idempotency token,
    // even though the state has since advanced. It does not grant authority.
    const repeated = await stale.reserve(base);
    if (!['UNKNOWN', 'RESPONSE_RECEIVED'].includes(repeated.transport) || repeated.remoteState !== 'UNCERTAIN' || repeated.clean !== false || repeated.ack !== false || (await authority.observe(barrierEnd)).remoteState !== 'CANCELLED') throw new Error('stale operation unavailable');
    for (let i = 0; i < 10; i++) {
      const raceIdentity = { table, installationId: 'race', storeId: `store${i}`, generationId: 'g', epochId: 'e' };
      await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: `INSTALL#race#STORE#store${i}` }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'race' }, store_id: { S: `store${i}` }, generation_id: { S: 'g' }, epoch_id: { S: 'e' }, version: { N: '0' }, position: { N: '0' }, commitment: { S: 'a'.repeat(64) }, state: { S: 'CONFIRMED' } } }));
      const reserveClient = createFreshnessDynamoClientCore({ client, identity: raceIdentity, timeoutMs: 5000 });
      const barrierClient = createFreshnessDynamoClientCore({ client, identity: raceIdentity, timeoutMs: 5000 });
      const raceBase = { expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) };
      const raceReserve = { ...raceBase, operationId: 'reserve', operationType: 'nonce' };
      const raceBarrier = { ...raceBase, operationId: 'barrier', operationType: 'checkpoint' };
      try {
        const outcomes = await Promise.all([reserveClient.reserve(raceReserve), barrierClient.installRecoveryBarrier(raceBarrier)]);
        const winners = outcomes.map((outcome, index) => outcome.transport === 'RESPONSE_RECEIVED' ? index : -1).filter(index => index >= 0);
        if (winners.length !== 1 || outcomes.some(outcome => outcome.clean !== false || outcome.ack !== false)) throw new Error('fixture race unavailable');
        const winner = winners[0] === 0 ? await reserveClient.observe(raceReserve) : await barrierClient.observe(raceBarrier);
        if (winner.remoteState !== (winners[0] === 0 ? 'PREPARED' : 'CANCELLING')) throw new Error('fixture race state unavailable');
      } finally { reserveClient.close(); barrierClient.close(); }
    }
    for (const first of ['barrier', 'reserve']) {
      const raceIdentity = { table, installationId: 'orderedrace', storeId: first, generationId: 'g', epochId: 'e' };
      await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: `INSTALL#orderedrace#STORE#${first}` }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'orderedrace' }, store_id: { S: first }, generation_id: { S: 'g' }, epoch_id: { S: 'e' }, version: { N: '0' }, position: { N: '0' }, commitment: { S: 'a'.repeat(64) }, state: { S: 'CONFIRMED' } } }));
      const reserveClient = createFreshnessDynamoClientCore({ client, identity: raceIdentity, timeoutMs: 5000 });
      const barrierClient = createFreshnessDynamoClientCore({ client, identity: raceIdentity, timeoutMs: 5000 });
      const common = { expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) };
      const reserve = { ...common, operationId: 'delayed-reserve', operationType: 'nonce' };
      const barrier = { ...common, operationId: 'recovery-barrier', operationType: 'checkpoint' };
      try {
        const initial = first === 'barrier' ? await barrierClient.installRecoveryBarrier(barrier) : await reserveClient.reserve(reserve);
        const later = first === 'barrier' ? await reserveClient.reserve(reserve) : await barrierClient.installRecoveryBarrier(barrier);
        const observed = first === 'barrier' ? await barrierClient.observe(barrier) : await reserveClient.observe(reserve);
        if (initial.transport !== 'RESPONSE_RECEIVED' || later.transport !== 'UNKNOWN' || observed.remoteState !== (first === 'barrier' ? 'CANCELLING' : 'PREPARED') || later.ack !== false) throw new Error('ordered fixture race unavailable');
      } finally { reserveClient.close(); barrierClient.close(); }
    }
    const independentProcessRaceRounds = await runProcessRaces({ client, table });
    const hostFenceGapReproduced = await demonstrateFenceGap({ client, table });
    const cooperativeRaceBlocked = process.env.POSTA_FIXTURE_REAL_FLOCK === '1' ? await demonstrateFenceGap({ client, table, cooperative: true }) : null;
    const db = new DatabaseSync(':memory:');
    let journalAuthority, executor;
    try {
      db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE'); initializeManagedSpoolSchema(db); db.exec('COMMIT');
      createNonceAllocator(db, undefined, 'managed').initialize({ installationId: 'i', purpose: 'payload', epochId: 'e', prefix: Buffer.from([1, 2, 3, 4]) });
      db.exec(FRESHNESS_JOURNAL_SCHEMA.head); db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
      const journalIdentity = { installationId: 'i', storeId: 's', generationId: 'g', epochId: 'e', policyVersion: 'p' };
      const integrityKey = Buffer.alloc(32, 9), assertFence = () => true;
      db.exec('BEGIN');
      const snapshot = computeSpoolCommitment({ db, ...journalIdentity, integrityKey, assertFence, maxRows: 1000, maxBytes: 100000 });
      db.exec('ROLLBACK');
      const genesis = { position: '0', version: '0', commitment: 'e'.repeat(64), snapshot: snapshot.commitment };
      db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
      await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: 'INSTALL#i#STORE#s' }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'i' }, store_id: { S: 's' }, generation_id: { S: 'g' }, epoch_id: { S: 'e' }, version: { N: '0' }, position: { N: '0' }, commitment: { S: genesis.commitment }, state: { S: 'CONFIRMED' } } }));
      journalAuthority = createFreshnessDynamoClientCore({ client, identity: { table, installationId: 'i', storeId: 's', generationId: 'g', epochId: 'e' }, timeoutMs: 5000 });
      executor = createAsyncCommitExecutor({ db, authority: journalAuthority, assertFence, ...journalIdentity, integrityKey, genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 });
      const keyProvider = { activeWrite(_installation, purpose) { return { key: Buffer.alloc(32, purpose === 'payload' ? 1 : 2), keyId: purpose, epochId: 'e', proof: 'fixture' }; }, readById(_installation, purpose) { return { key: Buffer.alloc(32, purpose === 'payload' ? 1 : 2) }; } };
      let held = false;
      const makeStore = runner => createSpoolStore({ db, installationId: 'i', tenantId: 't', generationId: 'g', policyVersion: 'p', maxRecords: 20, maxPayloadBytes: 1024, clock: { now: () => new Date('2026-11-05T12:00:00Z') }, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock: (_id, fn) => fn(), asyncTransactionRunner: runner, withAsyncIdentityLock: async (_id, fn) => { if (held) throw new Error('fixture busy'); held = true; try { return await fn({ assertHeld: () => held }); } finally { held = false; } }, schemaMode: 'managed' });
      const store = makeStore(executor.run);
      const intent = { kind: 'sns', deliveryFields: ['fixture-topic', 'fixture-id'], verifiedDigest: Buffer.alloc(32, 8), plaintext: Buffer.from('synthetic-event') };
      const first = await store.persistAsync(intent), duplicate = await store.persistAsync(intent);
      if (first.status !== 'persisted' || duplicate.status !== 'duplicate' || db.prepare('SELECT count(*) n FROM intake_spool_intents').get().n !== 1 || db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n < 1) throw new Error('journal integration unavailable');
      executor.close(); journalAuthority.close();
      let loseConfirmation = true;
      const losingClient = { async send(command, options) {
        const response = await client.send(command, options);
        if (loseConfirmation && command instanceof TransactWriteItemsCommand && command.input.TransactItems[1]?.Update) { loseConfirmation = false; throw new Error('synthetic lost response'); }
        return response;
      } };
      const journalDynamoIdentity = { table, installationId: 'i', storeId: 's', generationId: 'g', epochId: 'e' };
      journalAuthority = createFreshnessDynamoClientCore({ client: losingClient, identity: journalDynamoIdentity, timeoutMs: 5000 });
      executor = createAsyncCommitExecutor({ db, authority: journalAuthority, assertFence, ...journalIdentity, integrityKey, genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 });
      let failed = false;
      try { await makeStore(executor.run).persistAsync({ ...intent, deliveryFields: ['fixture-topic', 'other-id'] }); } catch { failed = true; }
      if (!failed || loseConfirmation || !executor.status().uncertain) throw new Error('lost response unavailable');
      executor.close(); journalAuthority.close();
      journalAuthority = createFreshnessDynamoClientCore({ client, identity: journalDynamoIdentity, timeoutMs: 5000 });
      executor = createAsyncCommitExecutor({ db, authority: journalAuthority, assertFence, ...journalIdentity, integrityKey, genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 });
      const recovered = await executor.reconcileCommitted();
      if (!recovered.reconciled || recovered.clean !== false || recovered.httpAcknowledgementPermitted !== false) throw new Error('reconciliation unavailable');
      executor.close(); journalAuthority.close();
      let loseReservation = true;
      const losingReservationClient = { async send(command, options) {
        const response = await client.send(command, options);
        if (loseReservation && command instanceof TransactWriteItemsCommand && command.input.TransactItems[1]?.Put) { loseReservation = false; throw new Error('synthetic lost reservation'); }
        return response;
      } };
      journalAuthority = createFreshnessDynamoClientCore({ client: losingReservationClient, identity: journalDynamoIdentity, timeoutMs: 5000 });
      executor = createAsyncCommitExecutor({ db, authority: journalAuthority, assertFence, ...journalIdentity, integrityKey, genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 });
      const beforeReservation = db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n;
      failed = false;
      try { await makeStore(executor.run).persistAsync({ ...intent, deliveryFields: ['fixture-topic', 'third-id'] }); } catch { failed = true; }
      if (!failed || loseReservation || !executor.status().uncertain || db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n !== beforeReservation) throw new Error('lost reservation unavailable');
      executor.close(); journalAuthority.close();
      journalAuthority = createFreshnessDynamoClientCore({ client, identity: journalDynamoIdentity, timeoutMs: 5000 });
      executor = createAsyncCommitExecutor({ db, authority: journalAuthority, assertFence, ...journalIdentity, integrityKey, genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 });
      const cancelledReservation = await executor.reconcileUncommitted();
      if (!cancelledReservation.reconciled || cancelledReservation.clean !== false || cancelledReservation.httpAcknowledgementPermitted !== false || db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n !== beforeReservation + 1) throw new Error('reservation reconciliation unavailable');
      executor.close(); journalAuthority.close();
      journalAuthority = createFreshnessDynamoClientCore({ client, identity: journalDynamoIdentity, timeoutMs: 5000 });
      executor = createAsyncCommitExecutor({ db, authority: journalAuthority, assertFence, ...journalIdentity, integrityKey, genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 });
      const retryIntent = { ...intent, deliveryFields: ['fixture-topic', 'third-id'] };
      const resumed = await makeStore(executor.run).persistAsync(retryIntent);
      const retryDuplicate = await makeStore(executor.run).persistAsync(retryIntent);
      if (resumed.status !== 'persisted' || retryDuplicate.status !== 'duplicate' || db.prepare('SELECT count(*) n FROM intake_spool_intents').get().n !== 2) throw new Error('post-recovery retry unavailable');
      const processCrashBeforeWriteReconciled = await runCrashFixture({ client, table, phase: 'before' });
      const processCrashDuringWriteReconciled = await runCrashFixture({ client, table, phase: 'during' });
      const processCrashAfterCommitReconciled = await runCrashFixture({ client, table, phase: 'after' });
      const processCrashAfterConfirmationReconciled = await runCrashFixture({ client, table, phase: 'confirmed' });
      const httpUnsubscribeAndDeferredSnsReplayed = await runHttpFixture({ client, table });
      const signedDlqLostFinalResponseBlocked = await runSignedDlqFixture({ client, table });
      console.log(JSON.stringify({ reservation: true, confirmation: true, cancellation: true, recoveryBarrier: true, concurrentReservationBarrierRounds: 10, orderedBarrierCases: 2, independentProcessRaceRounds, hostFenceGapReproduced, cooperativeRaceBlocked, staleTransport: repeated.transport, staleGrantedAuthority: false, journalPersisted: true, journalDeduplicated: true, lostConfirmationReconciled: true, lostReservationReconciled: true, postRecoveryRetryDeduplicated: true, processCrashBeforeWriteReconciled, processCrashDuringWriteReconciled, processCrashAfterCommitReconciled, processCrashAfterConfirmationReconciled, httpUnsubscribeAndDeferredSnsReplayed, signedDlqLostFinalResponseBlocked, productionConnected: false }));
      integrityKey.fill(0);
    } finally { executor?.close(); journalAuthority?.close(); db.close(); }
  } finally { stale.close(); }
} finally {
  authority?.close();
  if (created) await client.send(new DeleteTableCommand({ TableName: table })).catch(() => {});
  client.destroy();
}
