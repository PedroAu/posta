import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sign } from 'node:crypto';
import { snsStringToSign } from '../server/ses-events.mjs';
import { createExperimentalDirectSesConsumer } from '../server/intake/experimental-direct-ses-consumer.mjs';
import { createExperimentalSyntheticSqsTransport } from '../server/intake/owned-sqs-receiver.mjs';

const anchor = { account: '123456789012', region: 'us-east-2', name: 'direct-synthetic', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/11111111-2222-3333-4444-555555555555' };
const queueArn = 'arn:aws:sqs:us-east-2:123456789012:direct-synthetic';
const topicArn = 'arn:aws:sns:us-east-2:123456789012:ses-synthetic';
const credentials = { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' };
const key = readFileSync(new URL('./fixtures/sns-synthetic-cert/key.pem', import.meta.url));
const cert = readFileSync(new URL('./fixtures/sns-synthetic-cert/cert.pem', import.meta.url));
function envelope() {
  const value = { Type: 'Notification', TopicArn: topicArn, Message: '{"eventType":"Bounce"}', MessageId: 'synthetic-id', Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-test.pem' };
  value.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(value)), key).toString('base64');
  return value;
}
function setup(bodies) {
  const transport = createExperimentalSyntheticSqsTransport({ anchor, bodies, holdReceive: false });
  let received = 0;
  const config = { queueArn, topicArn, anchor, timeoutMs: 1000, credentials, testRequestHandler: transport.handler,
    coordinator: { async submitSns() { received++; return { status: 'persisted', clean: false, httpAcknowledgementPermitted: false }; } },
    fetchCertificate: async () => new Response(cert) };
  return { config, transport, count: () => received };
}
test('direct queue composes signed ingress without any deletion path', async () => {
  process.env.NODE_ENV = 'test';
  const { config, transport, count } = setup([JSON.stringify(envelope())]);
  const consumer = createExperimentalDirectSesConsumer(config);
  try {
    assert.deepEqual(await consumer.pollOnce(), { status: 'persisted', deletePermitted: false, clean: false });
    assert.equal(count(), 1);
    assert.ok(!transport.status().actions.some(action => action.includes('Delete')));
    assert.deepEqual(await consumer.closeAndWait(), { closed: true, uncertain: false, clean: false, deletePermitted: false });
  } finally { await consumer.closeAndWait(); }
});
test('wrong identities and invalid signature fail closed', async () => {
  process.env.NODE_ENV = 'test';
  const signed = envelope(); signed.Signature = Buffer.from('invalid').toString('base64');
  const { config, count, transport } = setup([JSON.stringify(signed)]);
  assert.throws(() => createExperimentalDirectSesConsumer({ ...config, queueArn: queueArn + '-other' }));
  assert.throws(() => createExperimentalDirectSesConsumer({ ...config, topicArn: 'arn:aws:sns:us-east-2:999999999999:other' }));
  const consumer = createExperimentalDirectSesConsumer(config);
  try {
    await assert.rejects(consumer.pollOnce(), /reconciliation/);
    await assert.rejects(consumer.pollOnce());
    assert.equal(count(), 0);
    assert.ok(!transport.status().actions.some(action => action.includes('Delete')));
  } finally { await consumer.closeAndWait(); }
});
test('production and Lambda contexts reject initialization', () => {
  process.env.NODE_ENV = 'production';
  assert.throws(() => createExperimentalDirectSesConsumer({}));
  process.env.NODE_ENV = 'test'; process.env.AWS_LAMBDA_FUNCTION_NAME = 'fixture';
  try { assert.throws(() => createExperimentalDirectSesConsumer({})); } finally { delete process.env.AWS_LAMBDA_FUNCTION_NAME; }
});

test('direct composition persists a signed event in a synthetic SQLite spool and deduplicates', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createNonceAllocator } = await import('../server/intake/envelope.mjs');
  const { createSpoolStore } = await import('../server/intake/spool-store.mjs');
  const { createIntakeCoordinatorCore } = await import('../server/intake/coordinator-core.mjs');
  const { createSnsVerifier } = await import('../server/ses-events.mjs');
  process.env.NODE_ENV = 'test';
  const dir = mkdtempSync(join(tmpdir(), 'posta-direct-synthetic-'));
  const path = join(dir, 'spool.sqlite');
  let db = new DatabaseSync(path), consumer;
  const payloadKey = Buffer.alloc(32, 11), dedupKey = Buffer.alloc(32, 12);
  try {
    createNonceAllocator(db).initialize({ installationId: 'fixture-install', purpose: 'payload', epochId: 'fixture-epoch', prefix: Buffer.from([1, 2, 3, 4]) });
    let held = false;
    const barrier = { withAttempt(_context, run) { if (held) throw new Error('busy'); held = true; try { return run({ assertFence() { if (!held) throw new Error('closed'); } }); } finally { held = false; } } };
    const keyProvider = { activeWrite(_id, purpose) { return { key: purpose === 'payload' ? payloadKey : dedupKey, keyId: purpose, epochId: 'fixture-epoch', proof: 'fixture' }; }, readById(_id, purpose) { return { key: purpose === 'payload' ? payloadKey : dedupKey }; } };
    const spoolStore = createSpoolStore({ db, installationId: 'fixture-install', tenantId: 'fixture-tenant', generationId: 'fixture-generation', policyVersion: 'fixture-policy', maxRecords: 20, maxPayloadBytes: 262144, clock: { now: () => new Date('2026-11-05T12:00:00.000Z') }, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock(_id, run) { if (!held) throw new Error('closed'); return run(); } });
    const coordinator = createIntakeCoordinatorCore({ barrier, spoolStore, proof: 'fixture', resolveToken() { throw new Error('unused'); }, verifySns: createSnsVerifier({ topicArn, region: anchor.region, fetchCertificate: async () => new Response(cert) }) });
    const body = JSON.stringify(envelope());
    const transport = createExperimentalSyntheticSqsTransport({ anchor, bodies: [body, body], holdReceive: false });
    consumer = createExperimentalDirectSesConsumer({ queueArn, topicArn, anchor, timeoutMs: 1000, credentials, testRequestHandler: transport.handler, fetchCertificate: async () => new Response(cert), coordinator: { async submitSns(value) { return { ...await coordinator.submitSns(value), clean: false }; } } });
    assert.deepEqual(await consumer.pollOnce(), { status: 'persisted', deletePermitted: false, clean: false });
    assert.deepEqual(await consumer.pollOnce(), { status: 'duplicate', deletePermitted: false, clean: false });
    assert.equal(db.prepare("SELECT COUNT(*) n FROM intake_spool_intents WHERE kind='sns'").get().n, 1);
    assert.equal(transport.status().actions.some(action => action.includes('Delete')), false);
    await consumer.closeAndWait(); consumer = undefined;
    coordinator.close(); db.close();
    db = new DatabaseSync(path);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM intake_spool_intents WHERE kind='sns'").get().n, 1);
  } finally {
    await consumer?.closeAndWait();
    db.close(); payloadKey.fill(0); dedupKey.fill(0); rmSync(dir, { recursive: true, force: true });
  }
});
