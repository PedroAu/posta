import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snsStringToSign } from '../server/ses-events.mjs';
import { reconcileSyntheticEnvelope } from '../scripts/sns-dlq-reconcile.mjs';

test('reconciliation requires independently recorded hashes and a valid SNS signature', async () => {
  const cert = readFileSync(new URL('./fixtures/sns-synthetic-cert/cert.pem', import.meta.url));
  const key = readFileSync(new URL('./fixtures/sns-synthetic-cert/key.pem', import.meta.url));
  const topic = 'arn:aws:sns:us-east-2:620444453976:posta-sns-dlq-drill-12345678-DrillTopic-abc';
  const envelope = { Type: 'Notification', TopicArn: topic, Message: 'POSTA_SYNTHETIC_DLQ_DRILL_0123456789abcdef0123456789abcdef', MessageId: 'synthetic-id', Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-test.pem' };
  envelope.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(envelope)), key).toString('base64');
  const hash = value => createHash('sha256').update(value).digest('hex');
  const publication = { marker_sha256: hash(envelope.Message), message_id_sha256: hash(envelope.MessageId) };
  const args = { topic, envelope, publication, fetchCertificate: async () => new Response(cert) };
  assert.deepEqual(await reconcileSyntheticEnvelope(args), { status: 'verified', signatureVerified: true, deletePermitted: false });
  for (const changed of [
    { publication: { ...publication, marker_sha256: 'a'.repeat(64) } },
    { publication: { ...publication, message_id_sha256: 'b'.repeat(64) } },
    { envelope: { ...envelope, Signature: Buffer.from('bad').toString('base64') } },
    { envelope: { ...envelope, TopicArn: 'other' } },
    { topic: 'arn:aws:sns:us-east-2:620444453976:production' },
  ]) assert.deepEqual(await reconcileSyntheticEnvelope({ ...args, ...changed }), { status: 'inconclusive', signatureVerified: false, deletePermitted: false });
  assert.deepEqual(await reconcileSyntheticEnvelope({ ...args, fetchCertificate: async () => { throw new Error('unavailable'); } }), { status: 'inconclusive', signatureVerified: false, deletePermitted: false });
});

test('reconciliation CLI fails closed without echoing input', () => {
  const result = spawnSync(process.execPath, ['scripts/run-sns-dlq-reconcile.mjs'], { input: '{"secret":"DO_NOT_PRINT"}', encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), { status: 'inconclusive', signatureVerified: false, deletePermitted: false });
  assert.doesNotMatch(result.stdout + result.stderr, /DO_NOT_PRINT/);
});

test('packaged reconciliation verifies a fixture without echoing the envelope', () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-reconcile-'));
  try {
    const bundle = join(dir, 'reconcile.mjs');
    const bootstrap = join(dir, 'fixture-fetch.mjs');
    const certPath = new URL('./fixtures/sns-synthetic-cert/cert.pem', import.meta.url).pathname;
    const key = readFileSync(new URL('./fixtures/sns-synthetic-cert/key.pem', import.meta.url));
    writeFileSync(bootstrap, "import { readFileSync } from 'node:fs'; globalThis.fetch=async()=>new Response(readFileSync(process.env.POSTA_TEST_CERT));\n");
    execFileSync('node_modules/.bin/esbuild', ['scripts/run-sns-dlq-reconcile.mjs', '--bundle', '--platform=node', '--format=esm', '--target=node20', `--outfile=${bundle}`], { stdio: 'ignore' });
    const topic = 'arn:aws:sns:us-east-2:620444453976:posta-sns-dlq-drill-12345678-DrillTopic-abc';
    const envelope = { Type: 'Notification', TopicArn: topic, Message: 'POSTA_SYNTHETIC_DLQ_DRILL_0123456789abcdef0123456789abcdef', MessageId: 'synthetic-id', Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-test.pem' };
    envelope.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(envelope)), key).toString('base64');
    const hash = value => createHash('sha256').update(value).digest('hex');
    const publication = { marker_sha256: hash(envelope.Message), message_id_sha256: hash(envelope.MessageId) };
    const result = spawnSync(process.execPath, ['--import', bootstrap, bundle], { input: JSON.stringify({ topic, publication, envelope }), encoding: 'utf8', env: { ...process.env, POSTA_TEST_CERT: certPath } });
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), { status: 'verified', signatureVerified: true, deletePermitted: false });
    assert.doesNotMatch(result.stdout + result.stderr, /POSTA_SYNTHETIC_DLQ_DRILL_|synthetic-id/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
