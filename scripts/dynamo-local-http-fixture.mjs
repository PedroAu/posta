// Local HTTP + SQLite + DynamoDB Local fixture. It never grants ACK or uses AWS.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createHash, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { DeleteItemCommand, GetItemCommand, PutItemCommand, QueryCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { SQSClient } from '@aws-sdk/client-sqs';
import { createNonceAllocator } from '../server/intake/envelope.mjs';
import { initializeManagedSpoolSchema } from '../server/intake/spool-schema.mjs';
import { computeSpoolCommitment } from '../server/intake/spool-checkpoint.mjs';
import { createAsyncCommitExecutor, runMainExecutorWithGuard, runMainExecutorOperationWithGuard, FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { createFreshnessDynamoClientCore } from '../server/intake/freshness-dynamo-client-core.mjs';
import { createPrivateAsyncSpool, createAsyncIntakeCoordinator, createBoundPrivateAsyncRecovery } from '../server/intake/private-async-spool.mjs';
import { createExperimentalIntakeServer } from '../server/intake/receiver.mjs';
import { createSnsVerifier, snsStringToSign } from '../server/ses-events.mjs';
import { createExperimentalSnsDlqIngress } from '../server/intake/sns-dlq-ingress.mjs';
import { createExperimentalSqsDlqPoller } from '../server/intake/sqs-dlq-poller.mjs';
import { createExperimentalInspectedSqsReceiver } from '../server/intake/sqs-inspected-receiver.mjs';
import { createExperimentalReservedDlqPoller, createExperimentalReservedDlqRecovery, createExperimentalReservedDlqSend, createExperimentalDlqReservationInspector } from '../server/intake/dlq-read-reservation.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import { createExperimentalCooperativeGlobalLock } from '../server/intake/cooperative-global-lock.mjs';
import { deriveUnsubscribeDeliveryId } from '../server/intake/unsubscribe-delivery-id.mjs';
import { SUPPRESSION_PROVENANCE_CANDIDATE_SQL } from '../server/intake/suppression-provenance-candidate.mjs';

export async function runHttpFixture({ client, table }) {
  const dir = mkdtempSync('/tmp/posta-dynamo-http-'), path = join(dir, 'spool.sqlite');
  const identity = { installationId: 'http', storeId: 'spool', generationId: 'g', epochId: 'e', policyVersion: 'p' };
  const integrityKey = Buffer.alloc(32, 9), deliveryKey = Buffer.alloc(32, 7), assertFence = () => true;
  let db, authority, coordinator, globalLock, server, sqsServer, sqsClient, mainDb, mainAuthority, mainExecutor, recovery;
  try {
    db = new DatabaseSync(path); chmodSync(path, 0o600);
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE'); initializeManagedSpoolSchema(db); db.exec('COMMIT');
    createNonceAllocator(db, undefined, 'managed').initialize({ installationId: 'http', purpose: 'payload', epochId: 'e', prefix: Buffer.from([1, 2, 3, 4]) });
    db.exec(FRESHNESS_JOURNAL_SCHEMA.head); db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    db.exec('BEGIN');
    const snapshot = computeSpoolCommitment({ db, ...identity, integrityKey, assertFence, maxRows: 1000, maxBytes: 100000 });
    db.exec('ROLLBACK');
    const genesis = { position: '0', version: '0', commitment: 'f'.repeat(64), snapshot: snapshot.commitment };
    db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
    db.close(); db = undefined;
    await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: 'INSTALL#http#STORE#spool' }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'http' }, store_id: { S: 'spool' }, generation_id: { S: 'g' }, epoch_id: { S: 'e' }, version: { N: '0' }, position: { N: '0' }, commitment: { S: genesis.commitment }, state: { S: 'CONFIRMED' } } }));
    authority = createFreshnessDynamoClientCore({ client, identity: { table, installationId: 'http', storeId: 'spool', generationId: 'g', epochId: 'e' }, timeoutMs: 5000 });
    const keyProvider = { activeWrite(_installation, purpose) { return { key: Buffer.alloc(32, purpose === 'payload' ? 1 : 2), keyId: purpose, epochId: 'e', proof: 'fixture' }; }, readById(_installation, purpose) { return { key: Buffer.alloc(32, purpose === 'payload' ? 1 : 2) }; } };
    let identityHeld = false, globalHeld = false, spoolTime = Date.parse('2026-11-05T12:00:00Z');
    const spool = createPrivateAsyncSpool({ spoolPath: path, authority, assertFence, ...identity, tenantId: 't', integrityKey, genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, maxRecords: 20, maxPayloadBytes: 1024, clock: { now: () => new Date(spoolTime) }, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock: (_id, fn) => fn(), withAsyncIdentityLock: async (_id, fn) => { if (identityHeld) throw new Error('fixture busy'); identityHeld = true; try { return await fn({ assertHeld: () => identityHeld }); } finally { identityHeld = false; } } });
    // The historical link is used after the same person subscribed again.
    // The receipt snapshot contains both the old and the current enrollment.
    const reference = { version: 2, installationId: 'http', tenantId: 't', jobId: 'j', contactId: 'c', email: 'person@example.invalid', subscriptionEpochId: 'epoch', purposeId: 'purpose', consentSnapshot: [{ epochId: 'epoch', purposeId: 'purpose', active: false }, { epochId: 'new-epoch', purposeId: 'purpose', active: true }] };
    const makeDeliveryId = snapshot => deriveUnsubscribeDeliveryId({ key: deliveryKey, installationId: 'http', tenantId: 't', token: 'synthetic-token', consentEpochs: snapshot });
    const deliveryId = makeDeliveryId(reference.consentSnapshot);
    const laterSnapshot = [...reference.consentSnapshot.map(row => ({ ...row, active: false })), { epochId: 'later-epoch', purposeId: 'purpose', active: true }];
    if (deliveryId === makeDeliveryId(laterSnapshot) || deliveryId !== makeDeliveryId(reference.consentSnapshot)) throw new Error('fixture unsubscribe identity unavailable');
    const topic = 'arn:aws:sns:us-east-2:620444453976:synthetic-topic';
    const cert = readFileSync(new URL('../tests/fixtures/sns-synthetic-cert/cert.pem', import.meta.url));
    const key = readFileSync(new URL('../tests/fixtures/sns-synthetic-cert/key.pem', import.meta.url));
    const verifySns = createSnsVerifier({ topicArn: topic, region: 'us-east-2', fetchCertificate: async () => new Response(cert) });
    let rawGlobalLock, lockDir, mainGuard = null;
    if (process.env.POSTA_FIXTURE_REAL_FLOCK === '1') {
      lockDir = join(dir, 'lock'); mkdirSync(lockDir, { mode: 0o700 });
      globalLock = createExperimentalCooperativeGlobalLock({ directory: lockDir });
      rawGlobalLock = globalLock.withGlobalLock;
    } else rawGlobalLock = async fn => { if (globalHeld) throw new Error('fixture busy'); globalHeld = true; try { return await fn({ assertHeld: () => globalHeld }); } finally { globalHeld = false; } };
    const withGlobalLock = fn => rawGlobalLock(async capability => {
      if (mainGuard) throw new Error('fixture global lock unavailable');
      mainGuard = capability;
      try { return await fn(capability); } finally { mainGuard = null; }
    });
    coordinator = createAsyncIntakeCoordinator({ spool, withGlobalLock, resolveToken(token) { if (token !== 'synthetic-token') throw new Error('fixture token unavailable'); return { deliveryId, reference: Buffer.from(JSON.stringify(reference)) }; }, verifySns });
    const outcomes = [], snsOutcomes = [];
    const observedCoordinator = { async submitUnsubscribe(token) { const result = await coordinator.submitUnsubscribe(token); outcomes.push(result.status); return result; }, async submitSns(envelope) { const result = await coordinator.submitSns(envelope); snsOutcomes.push(result.status); return result; } };
    server = createExperimentalIntakeServer({ coordinator: observedCoordinator, headersTimeoutMs: 5000, bodyTimeoutMs: 5000 });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/u/synthetic-token/one-click`;
    for (let i = 0; i < 2; i++) {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
      if (response.status !== 503) throw new Error('fixture acknowledgement unavailable');
    }
    if (outcomes.length !== 2 || outcomes[0] !== 'persisted' || outcomes[1] !== 'duplicate') throw new Error('fixture deduplication unavailable');
    spoolTime += 1000;
    const event = { Type: 'Notification', Message: JSON.stringify({ eventType: 'Complaint', mail: { messageId: 'provider2' }, complaint: { complainedRecipients: [{ emailAddress: 'other@example.invalid' }] } }), MessageId: 'synthetic-sns-id', Timestamp: new Date().toISOString(), TopicArn: topic, SignatureVersion: '2', SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-0123456789abcdef0123456789abcdef.pem' };
    event.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(event)), key).toString('base64');
    // Model the same SNS delivery arriving first via an SQS DLQ and then via
    // HTTP. Both paths share the actual encrypted spool and DynamoDB Local
    // authority. SQS uses the installed SDK against a synthetic loopback server.
    const dlqIngress = createExperimentalSnsDlqIngress({ topicArn: topic, region: 'us-east-2', coordinator, fetchCertificate: async () => new Response(cert) });
    let dlqBody = JSON.stringify({ ...event, syntheticExtra: 'ignored' });
    const anchor = { account: '620444453976', region: 'us-east-2', name: 'synthetic-queue', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:620444453976:key/11111111-2222-3333-4444-555555555555' };
    const actions = [];
    sqsServer = createServer(async (request, response) => {
      for await (const _chunk of request) { /* Drain the synthetic SDK request. */ }
      const action = request.headers['x-amz-target']; actions.push(action);
      response.setHeader('content-type', 'application/x-amz-json-1.0');
      if (action === 'AmazonSQS.GetQueueAttributes') response.end(JSON.stringify({ Attributes: { QueueArn: `arn:aws:sqs:${anchor.region}:${anchor.account}:${anchor.name}`, CreatedTimestamp: anchor.createdTimestamp, MessageRetentionPeriod: anchor.retentionSeconds, KmsMasterKeyId: anchor.kmsKeyArn } }));
      else if (action === 'AmazonSQS.ReceiveMessage') response.end(JSON.stringify({ Messages: [{ MessageId: 'synthetic-id', Body: dlqBody, MD5OfBody: createHash('md5').update(dlqBody).digest('hex'), ReceiptHandle: 'synthetic-private-handle' }] }));
      else { response.statusCode = 400; response.end('{}'); }
    });
    sqsServer.listen(0, '127.0.0.1'); await once(sqsServer, 'listening');
    sqsClient = new SQSClient({ region: anchor.region, endpoint: `http://127.0.0.1:${sqsServer.address().port}`, useQueueUrlAsEndpoint: false, ignoreConfiguredEndpointUrls: true, credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' }, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy });
    const sqsReceiver = createExperimentalInspectedSqsReceiver({ client: sqsClient, anchor, timeoutMs: 5000 });
    const poller = createExperimentalSqsDlqPoller({ receive: options => sqsReceiver.receive(options), closeReceiveAndWait: () => sqsReceiver.closeAndWait(), ingress: dlqIngress });
    const unprovisioned = createExperimentalReservedDlqPoller({ client, table, installationId: 'http', poller, timeoutMs: 5000 });
    let missingHeadBlocked = false;
    try { await unprovisioned.pollOnce(); } catch { missingHeadBlocked = true; }
    if (!missingHeadBlocked || actions.length !== 0) throw new Error('fixture DLQ unprovisioned admission unavailable');
    unprovisioned.close();
    // Explicit genesis solely for this disposable local table. This is not a
    // safe way to initialize, restore or reset a production authority.
    await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: 'DLQ#http' }, sk: { S: 'LATEST_OPERATION' }, installation_id: { S: 'http' }, protocol: { N: '4' }, state: { S: 'READY' } }, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' }));
    const reservedPoller = createExperimentalReservedDlqPoller({ client, table, installationId: 'http', poller, timeoutMs: 5000 });
    const firstPoll = await reservedPoller.pollOnce(), repeatedPoll = await reservedPoller.pollOnce();
    if (firstPoll.status !== 'persisted' || repeatedPoll.status !== 'duplicate' || firstPoll.deletePermitted !== false || repeatedPoll.deletePermitted !== false || firstPoll.clean !== false) throw new Error('fixture DLQ deduplication unavailable');
    const completedHistory = await client.send(new QueryCommand({ TableName: table, KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)', ExpressionAttributeValues: { ':pk': { S: 'DLQ#http' }, ':prefix': { S: 'OP#' } }, ConsistentRead: true }));
    if (completedHistory.Items?.length !== 2 || completedHistory.Items.some(item => item.state?.S !== 'ACKNOWLEDGED')) throw new Error('fixture DLQ completion history unavailable');
    dlqBody = JSON.stringify({ ...event, Message: `${event.Message} ` });
    let invalidRejected = false;
    try { await reservedPoller.pollOnce(); } catch { invalidRejected = true; }
    if (!invalidRejected) throw new Error('fixture DLQ verification unavailable');
    const reservationInspector = createExperimentalDlqReservationInspector({ client, table, installationId: 'http', timeoutMs: 5000 });
    const observedReservation = await reservationInspector.inspect();
    if (observedReservation.status !== 'occupied' || observedReservation.kind !== 'read' || observedReservation.admission !== false) throw new Error('fixture DLQ reservation inspection unavailable');
    const latestReservation = await reservationInspector.inspectLatest();
    if (latestReservation.status !== 'PREPARED' || latestReservation.reservationId !== observedReservation.reservationId || latestReservation.kind !== 'read') throw new Error('fixture DLQ latest reservation unavailable');
    const history = await client.send(new GetItemCommand({ TableName: table, Key: { pk: { S: 'DLQ#http' }, sk: { S: `OP#${observedReservation.reservationId}` } }, ConsistentRead: true }));
    if (history.Item?.state?.S !== 'PREPARED' || history.Item?.operation_kind?.S !== 'read') throw new Error('fixture DLQ history unavailable');
    reservationInspector.close();
    const recreatedPoller = createExperimentalReservedDlqPoller({ client, table, installationId: 'http', poller, timeoutMs: 5000 });
    const priorActions = actions.length;
    let reservationBlocked = false;
    try { await recreatedPoller.pollOnce(); } catch { reservationBlocked = true; }
    if (!reservationBlocked || actions.length !== priorActions) throw new Error('fixture DLQ persistent reservation unavailable');
    let syntheticSends = 0, sendBlocked = false;
    const reservedSend = createExperimentalReservedDlqSend({ client, table, installationId: 'http', timeoutMs: 5000, sendFlow: { async worker() { syntheticSends++; return { status: 'accepted' }; }, async sesTest() { syntheticSends++; return { status: 'accepted' }; } } });
    try { await reservedSend.worker('fixture', 'fixture'); } catch { sendBlocked = true; }
    if (!sendBlocked || syntheticSends !== 0) throw new Error('fixture DLQ send admission unavailable');
    reservedSend.close();
    recreatedPoller.close();
    const pollerShutdown = await reservedPoller.closeAndWait();
    if (!pollerShutdown.closed || pollerShutdown.clean !== false || pollerShutdown.deletePermitted !== false) throw new Error('fixture DLQ shutdown unavailable');
    if (actions.join(',') !== Array(3).fill(['AmazonSQS.GetQueueAttributes', 'AmazonSQS.ReceiveMessage', 'AmazonSQS.GetQueueAttributes'].join(',')).join(',')) throw new Error('fixture DLQ transport unavailable');
    sqsReceiver.close(); sqsClient.destroy(); sqsClient = undefined;
    sqsServer.closeAllConnections(); await new Promise(resolve => sqsServer.close(resolve)); sqsServer = undefined;
    const eventUrl = `http://127.0.0.1:${server.address().port}/webhooks/ses`;
    for (let i = 0; i < 2; i++) {
      const response = await fetch(eventUrl, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(event) });
      if (response.status !== 503) throw new Error('fixture SNS acknowledgement unavailable');
    }
    const tampered = await fetch(eventUrl, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ ...event, Message: `${event.Message} ` }) });
    if (tampered.status !== 403 || snsOutcomes.length !== 2 || snsOutcomes[0] !== 'duplicate' || snsOutcomes[1] !== 'duplicate') throw new Error('fixture SNS validation unavailable');
    mainDb = new DatabaseSync(join(dir, 'main.sqlite')); chmodSync(join(dir, 'main.sqlite'), 0o600);
    mainDb.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,email TEXT,status TEXT,mode TEXT,provider_id TEXT,error TEXT);
      CREATE TABLE users(id TEXT,tenant TEXT);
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
      CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE maintenance_operations(operation_id TEXT PRIMARY KEY,lease_key TEXT,installation_id TEXT,kind TEXT,state TEXT);
      CREATE TABLE maintenance_send_attempts(attempt_id TEXT PRIMARY KEY,operation_id TEXT,tenant_id TEXT,job_id TEXT,channel TEXT,state TEXT,finished_at TEXT,provider_id TEXT);
      INSERT INTO maintenance_operations VALUES('op','lease','http','worker','open'); INSERT INTO meta VALUES('lease','worker');
      INSERT INTO maintenance_send_attempts VALUES('attempt','op','t','j2','worker','prepared',NULL,NULL);
      INSERT INTO jobs VALUES('j','t','c','person@example.invalid','queued','ses','provider',NULL);
      INSERT INTO jobs VALUES('j2','t','c2','other@example.invalid','processing','ses',NULL,NULL);
      INSERT INTO contacts VALUES('c','t','person@example.invalid','subscribed',1);
      INSERT INTO contacts VALUES('c2','t','other@example.invalid','subscribed',1);
      INSERT INTO contacts VALUES('c3','t','grant@example.invalid','subscribed',1);
      INSERT INTO users VALUES('actor','t');
      INSERT INTO intake_subscription_epochs VALUES('t','c','epoch','purpose',0);
      INSERT INTO intake_subscription_epochs VALUES('t','c','new-epoch','purpose',1);
      INSERT INTO intake_job_consent VALUES('j','t','c','epoch','purpose','fixture');`);
    mainDb.exec(SUPPRESSION_PROVENANCE_CANDIDATE_SQL);
    mainDb.exec(FRESHNESS_JOURNAL_SCHEMA.head); mainDb.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    const mainIdentity = { ...identity, storeId: 'main' };
    const guardedMainFence = () => { assertFence(); if (!mainGuard) throw new Error('fixture global lock unavailable'); return mainGuard.assertHeld(); };
    const mainOptions = { db: mainDb, ...mainIdentity, integrityKey, assertFence: guardedMainFence, requireScopedGuard: true, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 };
    mainDb.exec('BEGIN'); const mainSnapshot = computeMainCommitment({ ...mainOptions, assertFence }); mainDb.exec('ROLLBACK');
    const mainGenesis = { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: mainSnapshot.commitment };
    mainDb.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(mainGenesis.position, mainGenesis.version, mainGenesis.commitment, mainGenesis.snapshot);
    await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: 'INSTALL#http#STORE#main' }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'http' }, store_id: { S: 'main' }, generation_id: { S: 'g' }, epoch_id: { S: 'e' }, version: { N: '0' }, position: { N: '0' }, commitment: { S: mainGenesis.commitment }, state: { S: 'CONFIRMED' } } }));
    mainAuthority = createFreshnessDynamoClientCore({ client, identity: { table, installationId: 'http', storeId: 'main', generationId: 'g', epochId: 'e' }, timeoutMs: 5000 });
    mainExecutor = createAsyncCommitExecutor({ ...mainOptions, authority: mainAuthority, genesis: mainGenesis, resourceKind: 'main' });
    let missingGuardRejected = false;
    try { await mainExecutor.run({ db: mainDb, phase: 'replay-main' }, () => {}); } catch { missingGuardRejected = true; }
    if (!missingGuardRejected || !mainExecutor.status().uncertain || mainDb.prepare('SELECT count(*) n FROM posta_freshness_log').get().n !== 0) throw new Error('fixture main guard unavailable');
    mainExecutor.close();
    mainExecutor = createAsyncCommitExecutor({ ...mainOptions, authority: mainAuthority, genesis: mainGenesis, resourceKind: 'main' });
    let wrapperRejected = false;
    try { await runMainExecutorWithGuard((...args) => mainExecutor.run(...args), () => true, { db: mainDb, phase: 'replay-main' }, () => {}); } catch { wrapperRejected = true; }
    if (!wrapperRejected || mainDb.prepare('SELECT count(*) n FROM posta_freshness_log').get().n !== 0) throw new Error('fixture runner identity unavailable');
    const beforeGrantSend = process.env.SEND_ENABLED, beforeGrantTest = process.env.TEST_SEND_ENABLED;
    try {
      process.env.SEND_ENABLED = 'false'; process.env.TEST_SEND_ENABLED = 'false';
      const grant = await withGlobalLock(guard => runMainExecutorOperationWithGuard(mainExecutor, () => guard.assertHeld(), 'rehearseConsentGrant', { tenant: 't', contact: 'c3', purpose: 'marketing', actor: 'actor', evidence: 'fixture', now: new Date('2026-11-09T12:00:00Z') }));
      if (!grant.confirmed || grant.httpAcknowledgementPermitted !== false || mainDb.prepare("SELECT count(*) n FROM intake_consent_audit WHERE contact='c3' AND action='grant'").get().n !== 1 || mainDb.prepare("SELECT count(*) n FROM posta_freshness_log WHERE operation_type='consent-grant'").get().n !== 1) throw new Error('fixture grant unavailable');
    } finally {
      if (beforeGrantSend === undefined) delete process.env.SEND_ENABLED; else process.env.SEND_ENABLED = beforeGrantSend;
      if (beforeGrantTest === undefined) delete process.env.TEST_SEND_ENABLED; else process.env.TEST_SEND_ENABLED = beforeGrantTest;
    }
    recovery = createBoundPrivateAsyncRecovery({ spool, mainDb, getMainRunner: () => mainExecutor.run, policy: { allowCurrent: true, allowHistorical: true }, verifySns, batchSize: 1, candidateProvenance: true });
    const blockedRecovery = createExperimentalReservedDlqRecovery({ client, table, installationId: 'http', recovery, timeoutMs: 5000 });
    const beforeBlockedRecovery = mainDb.prepare('SELECT count(*) n FROM intake_replay_applied').get().n;
    let blocked = false;
    try { await blockedRecovery.drain(); } catch { blocked = true; }
    if (!blocked || mainDb.prepare('SELECT count(*) n FROM intake_replay_applied').get().n !== beforeBlockedRecovery) throw new Error('fixture reserved recovery unavailable');
    blockedRecovery.close();
    // Laboratory teardown of a known synthetic reservation only. This direct
    // delete is not a production reconciliation or a safe recovery procedure.
    await client.send(new DeleteItemCommand({ TableName: table, Key: { pk: { S: 'DLQ#http' }, sk: { S: 'READ_RESERVATION' } } }));
    const result = await recovery.drain();
    const deferred = await recovery.drain();
    if (result.applied !== 1 || deferred.deferred !== 1 || deferred.deferredReason !== 'provider_mapping_unavailable' || mainDb.prepare('SELECT count(*) n FROM job_feedback').get().n !== 0 || mainDb.prepare("SELECT status FROM contacts WHERE id='c2'").get().status !== 'subscribed') throw new Error('fixture deferred event unavailable');
    mainExecutor.close(); mainAuthority.close();
    let loseConfirmation = true;
    const losingClient = { async send(command, options) {
      const response = await client.send(command, options);
      if (loseConfirmation && command instanceof TransactWriteItemsCommand && command.input.TransactItems[1]?.Update?.ExpressionAttributeValues?.[':type']?.S === 'provider-completion') { loseConfirmation = false; throw new Error('synthetic confirmation lost'); }
      return response;
    } };
    const dynamoIdentity = { table, installationId: 'http', storeId: 'main', generationId: 'g', epochId: 'e' };
    mainAuthority = createFreshnessDynamoClientCore({ client: losingClient, identity: dynamoIdentity, timeoutMs: 5000 });
    mainExecutor = createAsyncCommitExecutor({ ...mainOptions, authority: mainAuthority, genesis: mainGenesis, resourceKind: 'main' });
    const oldSend = process.env.SEND_ENABLED, oldTestSend = process.env.TEST_SEND_ENABLED;
    try {
      process.env.SEND_ENABLED = 'false'; process.env.TEST_SEND_ENABLED = 'false';
      let uncertain = false;
      try { await withGlobalLock(async guard => { if (guard.assertHeld() !== true) throw new Error('fixture lock unavailable'); await runMainExecutorOperationWithGuard(mainExecutor, () => guard.assertHeld(), 'rehearseAcceptedProvider', { tenantId: 't', jobId: 'j2', attemptId: 'attempt', providerId: 'provider2' }); }); } catch { uncertain = true; }
      if (!uncertain || loseConfirmation || !mainExecutor.status().uncertain || mainDb.prepare("SELECT status FROM jobs WHERE id='j2'").get().status !== 'accepted' || mainDb.prepare('SELECT count(*) n FROM job_feedback').get().n !== 0 || mainDb.prepare("SELECT count(*) n FROM posta_freshness_log WHERE operation_type='provider-completion'").get().n !== 1) throw new Error('fixture lost confirmation unavailable');
      if (globalLock) {
        // Lab-only reconstruction after the old callback settled. Production
        // additionally needs host containment and an independent authority.
        let refused = false;
        try { await withGlobalLock(async () => {}); } catch { refused = true; }
        if (!refused) throw new Error('fixture uncertain lock unavailable');
        await globalLock.close();
        globalLock = createExperimentalCooperativeGlobalLock({ directory: lockDir });
        rawGlobalLock = globalLock.withGlobalLock;
      }
      mainExecutor.close(); mainAuthority.close();
      mainAuthority = createFreshnessDynamoClientCore({ client, identity: dynamoIdentity, timeoutMs: 5000 });
      mainExecutor = createAsyncCommitExecutor({ ...mainOptions, authority: mainAuthority, genesis: mainGenesis, resourceKind: 'main' });
      const reconciled = await withGlobalLock(async guard => { if (guard.assertHeld() !== true) throw new Error('fixture lock unavailable'); return runMainExecutorOperationWithGuard(mainExecutor, () => guard.assertHeld(), 'reconcileCommitted'); });
      if (!reconciled.reconciled || reconciled.clean !== false || reconciled.httpAcknowledgementPermitted !== false) throw new Error('fixture reconciliation unavailable');
      mainExecutor.close(); mainAuthority.close();
      mainAuthority = createFreshnessDynamoClientCore({ client, identity: dynamoIdentity, timeoutMs: 5000 });
      mainExecutor = createAsyncCommitExecutor({ ...mainOptions, authority: mainAuthority, genesis: mainGenesis, resourceKind: 'main' });
    } finally {
      if (oldSend === undefined) delete process.env.SEND_ENABLED; else process.env.SEND_ENABLED = oldSend;
      if (oldTestSend === undefined) delete process.env.TEST_SEND_ENABLED; else process.env.TEST_SEND_ENABLED = oldTestSend;
    }
    const afterMapping = await recovery.drain();
    const repeatedReplay = await recovery.drain();
    if (result.clean !== false || result.httpAcknowledgementPermitted !== false || afterMapping.applied !== 1 || repeatedReplay.examined !== 0 || mainDb.prepare("SELECT status FROM contacts WHERE id='c'").get().status !== 'unsubscribed' || mainDb.prepare("SELECT status FROM contacts WHERE id='c2'").get().status !== 'unsubscribed' || mainDb.prepare("SELECT status FROM jobs WHERE id='j'").get().status !== 'suppressed' || mainDb.prepare("SELECT status FROM job_feedback WHERE job='j2'").get().status !== 'complained' || mainDb.prepare('SELECT count(*) n FROM suppressions').get().n !== 2 || mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='new-epoch'").get().current !== 0 || mainDb.prepare("SELECT count(*) n FROM intake_consent_audit WHERE action='revoke' AND epoch_id='new-epoch'").get().n !== 1 || mainDb.prepare('SELECT count(*) n FROM intake_replay_applied').get().n !== 2) throw new Error('fixture replay unavailable');
    if (mainDb.prepare("SELECT count(*) n FROM intake_suppression_causes_candidate WHERE email='person@example.invalid' AND cause='unsubscribe'").get().n !== 1 || mainDb.prepare("SELECT count(*) n FROM intake_suppression_causes_candidate WHERE email='other@example.invalid' AND cause='complaint'").get().n !== 1 || mainDb.prepare('SELECT count(*) n FROM intake_suppression_causes_candidate').get().n !== 2) throw new Error('fixture suppression provenance unavailable');
    // A provider complaint can arrive after the same address has unsubscribed.
    // It must add a separate cause without erasing or duplicating the first.
    spoolTime += 1000;
    const lateComplaint = { ...event, Message: JSON.stringify({ eventType: 'Complaint', mail: { messageId: 'provider' }, complaint: { complainedRecipients: [{ emailAddress: 'person@example.invalid' }] } }), MessageId: 'synthetic-late-complaint', Timestamp: new Date().toISOString() };
    lateComplaint.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(lateComplaint)), key).toString('base64');
    for (let i = 0; i < 2; i++) {
      const response = await fetch(eventUrl, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(lateComplaint) });
      if (response.status !== 503) throw new Error('fixture late complaint acknowledgement unavailable');
    }
    if (snsOutcomes.at(-2) !== 'persisted' || snsOutcomes.at(-1) !== 'duplicate') throw new Error('fixture late complaint deduplication unavailable');
    const lateReplay = await recovery.drain(), lateRepeat = await recovery.drain();
    if (lateReplay.applied !== 1 || lateRepeat.examined !== 0 || mainDb.prepare("SELECT count(*) n FROM intake_suppression_causes_candidate WHERE email='person@example.invalid' AND cause IN ('unsubscribe','complaint')").get().n !== 2 || mainDb.prepare('SELECT count(*) n FROM intake_suppression_causes_candidate').get().n !== 3 || mainDb.prepare('SELECT count(*) n FROM suppressions').get().n !== 2 || mainDb.prepare('SELECT count(*) n FROM intake_replay_applied').get().n !== 3) throw new Error('fixture multiple suppression causes unavailable');
    spoolTime += 1000;
    const lateBounce = { ...event, Message: JSON.stringify({ eventType: 'Bounce', mail: { messageId: 'provider' }, bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'person@example.invalid' }] } }), MessageId: 'synthetic-late-bounce', Timestamp: new Date().toISOString() };
    lateBounce.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(lateBounce)), key).toString('base64');
    const bounceResponse = await fetch(eventUrl, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(lateBounce) });
    if (bounceResponse.status !== 503 || snsOutcomes.at(-1) !== 'persisted') throw new Error('fixture late bounce unavailable');
    const bounceReplay = await recovery.drain(), bounceRepeat = await recovery.drain();
    if (bounceReplay.applied !== 1 || bounceRepeat.examined !== 0 || mainDb.prepare("SELECT count(*) n FROM intake_suppression_causes_candidate WHERE email='person@example.invalid' AND cause IN ('unsubscribe','complaint','hard_bounce')").get().n !== 3 || mainDb.prepare("SELECT status FROM job_feedback WHERE job='j'").get().status !== 'complained' || mainDb.prepare('SELECT count(*) n FROM suppressions').get().n !== 2 || mainDb.prepare('SELECT count(*) n FROM intake_replay_applied').get().n !== 4) throw new Error('fixture overlapping bounce unavailable');
    await recovery.close(); recovery = undefined;
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); server = undefined;
    await coordinator.close(); coordinator = undefined; authority.close(); authority = undefined;
    db = new DatabaseSync(path, { readOnly: true });
    const rows = db.prepare('SELECT ciphertext FROM intake_spool_intents').all();
    if (rows.length !== 4 || rows.some(row => Buffer.from(row.ciphertext).includes(Buffer.from('person@example.invalid')) || Buffer.from(row.ciphertext).includes(Buffer.from('other@example.invalid'))) || db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n < 1) throw new Error('fixture journal unavailable');
    return true;
  } finally {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    sqsClient?.destroy();
    if (sqsServer) { sqsServer.closeAllConnections(); await new Promise(resolve => sqsServer.close(resolve)); }
    if (recovery) await recovery.close();
    if (coordinator) await coordinator.close();
    if (globalLock) await globalLock.close();
    mainExecutor?.close(); mainAuthority?.close(); mainDb?.close(); authority?.close(); db?.close(); integrityKey.fill(0); deliveryKey.fill(0); rmSync(dir, { recursive: true, force: true });
  }
}
