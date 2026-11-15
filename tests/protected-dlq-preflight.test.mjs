import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, X509Certificate } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareDlqBinding } from '../scripts/prepare-mediator-binding.mjs';
import { prepareDlqEndpoint } from '../scripts/prepare-dlq-endpoint.mjs';
import { inspectProtectedDlqPublicBinding, runProtectedDlqPreflight } from '../server/intake/protected-dlq-preflight.mjs';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'posta-dlq-preflight-'));
  const caKey = join(directory, 'ca.key'), caPath = join(directory, 'ca.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caPath, '-days', '30', '-subj', '/CN=fixture', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'], { stdio: 'ignore' });
  chmodSync(caKey, 0o600);
  const issued = join(directory, 'client');
  execFileSync('python3', ['scripts/issue-mediator-client-cert.py', '--ca-cert', caPath, '--ca-key', caKey, '--output-dir', issued, '--generation', 'generation-a', '--days', '7'], { stdio: 'ignore' });
  const signer = generateKeyPairSync('ed25519');
  const certificatePem = readFileSync(join(issued, 'client.crt'), 'utf8');
  const serverCaPem = readFileSync(caPath, 'utf8');
  const config = { installationId: 'install-a', storeId: 'dlq', generationId: 'generation-a', epochId: 'epoch-a', sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', apiId: 'abcde', rootVersion: '1', table: { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' } };
  const bundle = prepareDlqBinding({ config, clientCertificate: new X509Certificate(certificatePem), issuerCertificate: new X509Certificate(serverCaPem), privateKey: signer.privateKey });
  const bundleBytes = Buffer.from(JSON.stringify(bundle));
  const trustedPins = { publicKeyPem: signer.publicKey.export({ type: 'spki', format: 'pem' }), rootVersion: '1', anchorDigest: bundle.expectedAnchorDigest, bindingDigest: bundle.expectedBindingDigest, installationId: config.installationId, generationId: config.generationId, epochId: config.epochId, sessionId: config.sessionId };
  const origin = 'https://mediator.invalid';
  const endpoint = prepareDlqEndpoint({ bundleBytes, trustedPins, origin, serverCaPem, privateKey: signer.privateKey });
  const publicFiles = { bundleBytes, ...endpoint, serverCaPem, certificatePem };
  const trust = { trustedPins, expectedOrigin: origin, expectedServerCaSha256: createHash('sha256').update(serverCaPem).digest('hex') };
  return { directory, publicFiles, trust, certificatePem };
}

test('closed preflight verifies public package without granting any capability', () => {
  const f = fixture();
  try {
    const result = inspectProtectedDlqPublicBinding(f.publicFiles, f.trust);
    assert.deepEqual(result, { installationId: 'install-a', generationId: 'generation-a', epochId: 'epoch-a', sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', bindingDigest: f.trust.trustedPins.bindingDigest, admission: false, ack: false, deletePermitted: false, send: false });
    assert.equal(Object.isFrozen(result), true);
    assert.equal('privateKey' in result, false);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test('preflight rejects package fields that do not match independent trust', () => {
  const f = fixture();
  try {
    const cases = [
      [f.publicFiles, { ...f.trust, expectedOrigin: 'https://other.invalid' }],
      [{ ...f.publicFiles, expectedOrigin: 'https://other.invalid' }, f.trust],
      [{ ...f.publicFiles, expectedServerCaSha256: '0'.repeat(64) }, f.trust],
      [{ ...f.publicFiles, endpointSignature: 'A'.repeat(86) }, f.trust],
      [{ ...f.publicFiles, certificatePem: f.publicFiles.serverCaPem }, f.trust],
      [{ ...f.publicFiles, serverCaPem: f.certificatePem, expectedServerCaSha256: createHash('sha256').update(f.certificatePem).digest('hex') }, { ...f.trust, expectedServerCaSha256: createHash('sha256').update(f.certificatePem).digest('hex') }],
      [f.publicFiles, { ...f.trust, trustedPins: { ...f.trust.trustedPins, generationId: 'generation-b' } }],
    ];
    for (const [files, trust] of cases) assert.throws(() => inspectProtectedDlqPublicBinding(files, trust), /preflight unavailable/);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test('preflight interface accepts no path, key, database, AWS or transport input', () => {
  const f = fixture();
  try {
    for (const extra of ['path', 'privateKey', 'database', 'client', 'queueUrl']) {
      assert.throws(() => inspectProtectedDlqPublicBinding({ ...f.publicFiles, [extra]: 'forbidden' }, f.trust), /preflight unavailable/);
      assert.throws(() => inspectProtectedDlqPublicBinding(f.publicFiles, { ...f.trust, [extra]: 'forbidden' }), /preflight unavailable/);
    }
    assert.throws(() => inspectProtectedDlqPublicBinding(f.publicFiles, { get trustedPins() { throw new Error('getter executed'); }, expectedOrigin: f.trust.expectedOrigin, expectedServerCaSha256: f.trust.expectedServerCaSha256 }), /preflight unavailable/);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test('fixed host preflight fails closed when its Linux source is unavailable', () => {
  assert.throws(() => runProtectedDlqPreflight(Object.freeze({ trustedPins: {}, expectedOrigin: 'https://mediator.invalid', expectedServerCaSha256: '0'.repeat(64) })), /preflight unavailable/);
});
