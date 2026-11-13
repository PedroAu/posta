import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sign } from 'node:crypto';
import { snsStringToSign } from '../server/ses-events.mjs';

test('synthetic AWS drill verifier checks RSA without disclosing its input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-dlq-verify-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=sns.amazonaws.com'], { stdio: 'ignore' });
    const bootstrap = join(dir, 'mock.mjs');
    writeFileSync(bootstrap, "import { readFileSync } from 'node:fs'; globalThis.fetch=async()=>new Response(readFileSync(process.env.POSTA_TEST_CERT));\n");
    const bundle = join(dir, 'verifier.mjs');
    execFileSync('node_modules/.bin/esbuild', ['scripts/verify-sns-drill-signature.mjs', '--bundle', '--platform=node', '--format=esm', '--target=node22', `--outfile=${bundle}`], { stdio: 'ignore' });
    const topic = 'arn:aws:sns:us-east-2:620444453976:posta-sns-dlq-drill-12345678-DrillTopic-fixture';
    const envelope = { Type: 'Notification', TopicArn: topic, MessageId: 'test-message', Message: 'SYNTHETIC_PRIVATE_MARKER', Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-test.pem' };
    envelope.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(envelope)), readFileSync(join(dir, 'key.pem'))).toString('base64');
    for (const [candidate, expected] of [[envelope, 'valid'], [{ ...envelope, Message: 'altered' }, 'invalid'], [{ ...envelope, SigningCertURL: 'https://example.invalid/fake.pem' }, 'invalid']]) {
      const result = spawnSync(process.execPath, ['--import', bootstrap, bundle], { input: JSON.stringify({ topic, envelope: candidate }), encoding: 'utf8', env: { ...process.env, POSTA_TEST_CERT: join(dir, 'cert.pem') } });
      assert.equal(result.status, 0);
      assert.deepEqual(JSON.parse(result.stdout), { signature_verification: expected });
      assert.doesNotMatch(result.stdout + result.stderr, /SYNTHETIC_PRIVATE_MARKER|fake\.pem/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
