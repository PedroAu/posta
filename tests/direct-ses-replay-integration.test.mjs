import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { snsStringToSign, createSnsVerifier } from '../server/ses-events.mjs';
import { createNonceAllocator } from '../server/intake/envelope.mjs';
import { createSpoolStore } from '../server/intake/spool-store.mjs';
import { createIntakeCoordinatorCore } from '../server/intake/coordinator-core.mjs';
import { createSnsReplay } from '../server/intake/sns-replay.mjs';
import { createExperimentalSyntheticSqsTransport } from '../server/intake/owned-sqs-receiver.mjs';
import { createExperimentalDirectSesConsumer } from '../server/intake/experimental-direct-ses-consumer.mjs';

const anchor = { account: '123456789012', region: 'us-east-2', name: 'direct-synthetic', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/11111111-2222-3333-4444-555555555555' };
const queueArn = 'arn:aws:sqs:us-east-2:123456789012:direct-synthetic';
const topicArn = 'arn:aws:sns:us-east-2:123456789012:ses-synthetic';
const cert = readFileSync(new URL('./fixtures/sns-synthetic-cert/cert.pem', import.meta.url));
const key = readFileSync(new URL('./fixtures/sns-synthetic-cert/key.pem', import.meta.url));
const credentials = { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' };
const clock = { now: () => new Date('2026-11-05T12:00:00.000Z') };

test('direct SES intake recovers a failed spool update after main commit and deduplicates', async () => {
  process.env.NODE_ENV = 'test';
  const dir = mkdtempSync(join(tmpdir(), 'posta-direct-replay-'));
  const spoolPath = join(dir, 'spool.sqlite'), mainPath = join(dir, 'main.sqlite');
  let spoolDb = new DatabaseSync(spoolPath), mainDb = new DatabaseSync(mainPath), consumer, coordinator;
  const payloadKey = Buffer.alloc(32, 13), dedupKey = Buffer.alloc(32, 14);
  const keyProvider = { activeWrite(_i, purpose) { return { key: purpose === 'payload' ? payloadKey : dedupKey, keyId: purpose, epochId: 'e', proof: 'fixture' }; }, readById(_i, purpose) { return { key: purpose === 'payload' ? payloadKey : dedupKey }; } };
  const lock = (_id, run) => run();
  const makeSpool = () => createSpoolStore({ db: spoolDb, installationId: 'i', tenantId: 't', generationId: 'g', policyVersion: 'p', maxRecords: 20, maxPayloadBytes: 262144, clock, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock: lock });
  const verifySns = createSnsVerifier({ topicArn, region: anchor.region, fetchCertificate: async () => new Response(cert) });
  try {
    createNonceAllocator(spoolDb).initialize({ installationId: 'i', purpose: 'payload', epochId: 'e', prefix: Buffer.from([1, 2, 3, 4]) });
    mainDb.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,email TEXT,status TEXT,mode TEXT,provider_id TEXT); CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER); CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,PRIMARY KEY(tenant,email)); CREATE TABLE job_feedback(job TEXT PRIMARY KEY,status TEXT,created TEXT); CREATE TABLE provider_events(id TEXT PRIMARY KEY,provider_id TEXT,type TEXT,created TEXT); CREATE TABLE sns_event_identities(topic_arn TEXT,message_id TEXT,digest_version INTEGER,digest BLOB,mapping_digest BLOB,PRIMARY KEY(topic_arn,message_id)); CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT,PRIMARY KEY(installation,intent_id)); INSERT INTO jobs VALUES('sent','t','c','person@example.invalid','accepted','ses','provider'); INSERT INTO jobs VALUES('pending','t','c','person@example.invalid','queued','ses',NULL); INSERT INTO contacts VALUES('c','t','person@example.invalid','subscribed',1)");
    let store = makeSpool();
    let held = false;
    const barrier = { withAttempt(_ctx, run) { if (held) throw new Error('busy'); held = true; try { return run({ assertFence() { if (!held) throw new Error('closed'); } }); } finally { held = false; } } };
    coordinator = createIntakeCoordinatorCore({ barrier, spoolStore: store, proof: 'fixture', resolveToken() { throw new Error('unused'); }, verifySns });
    const event = { eventType: 'Bounce', mail: { messageId: 'provider' }, bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'person@example.invalid' }] } };
    const envelope = { Type: 'Notification', TopicArn: topicArn, Message: JSON.stringify(event), MessageId: 'synthetic-id', Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-test.pem' };
    envelope.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(envelope)), key).toString('base64');
    const transport = createExperimentalSyntheticSqsTransport({ anchor, bodies: [JSON.stringify(envelope), JSON.stringify(envelope)], holdReceive: false });
    consumer = createExperimentalDirectSesConsumer({ queueArn, topicArn, anchor, timeoutMs: 1000, credentials, testRequestHandler: transport.handler, fetchCertificate: async () => new Response(cert), coordinator: { async submitSns(value) { return { ...await coordinator.submitSns(value), clean: false }; } } });
    assert.deepEqual(await consumer.pollOnce(), { status: 'persisted', deletePermitted: false, clean: false });
    assert.deepEqual(await consumer.pollOnce(), { status: 'duplicate', deletePermitted: false, clean: false });
    const id = spoolDb.prepare('SELECT id FROM intake_spool_intents').get().id;
    spoolDb.exec("CREATE TRIGGER fail_applied BEFORE UPDATE OF state ON intake_spool_intents WHEN NEW.state='applied' BEGIN SELECT RAISE(ABORT,'synthetic'); END");
    let replay = createSnsReplay({ spoolDb, mainDb, spoolStore: store, installationId: 'i', tenantId: 't', policyVersion: 'p', clock, verifySns, withIdentityLock: lock });
    await assert.rejects(replay.replay(id), /spool update failed/);
    assert.equal(mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 1);
    assert.equal(mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 1);
    assert.equal(spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(id).state, 'pending');
    await consumer.closeAndWait(); consumer = undefined; coordinator.close(); coordinator = undefined;
    spoolDb.close(); mainDb.close();
    spoolDb = new DatabaseSync(spoolPath); mainDb = new DatabaseSync(mainPath);
    spoolDb.exec('DROP TRIGGER fail_applied'); store = makeSpool();
    replay = createSnsReplay({ spoolDb, mainDb, spoolStore: store, installationId: 'i', tenantId: 't', policyVersion: 'p', clock, verifySns, withIdentityLock: lock });
    assert.deepEqual(await replay.replay(id), { status: 'already-applied' });
    assert.deepEqual(await replay.replay(id), { status: 'already-applied' });
    assert.equal(spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(id).state, 'applied');
    assert.equal(mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 1);
    assert.equal(mainDb.prepare("SELECT status FROM jobs WHERE id='pending'").get().status, 'suppressed');
    assert.equal(transport.status().actions.some(action => action.includes('Delete')), false);
  } finally {
    await consumer?.closeAndWait(); coordinator?.close(); spoolDb.close(); mainDb.close(); payloadKey.fill(0); dedupKey.fill(0); rmSync(dir, { recursive: true, force: true });
  }
});
