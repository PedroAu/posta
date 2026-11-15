import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';

const tool = new URL('../scripts/inspect-sns-certificate-chain-input.mjs', import.meta.url);
const pem = readFileSync(new URL('./fixtures/sns-synthetic-cert/cert.pem', import.meta.url));
const invoke = (input, extra = []) => spawnSync(process.execPath, [tool.pathname, ...extra], { input, encoding: 'utf8', timeout: 5000 });

test('offline SNS certificate diagnostic reports fingerprints without claiming trust', () => {
  const result = invoke(pem);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  const output = JSON.parse(result.stdout);
  const cert = new X509Certificate(pem);
  assert.equal(output.certificateSha256, createHash('sha256').update(cert.raw).digest('hex'));
  assert.equal(output.status, 'inspected_only');
  assert.equal(output.trusted, false);
  assert.equal(output.chainValidated, false);
  assert.equal(typeof output.isCa, 'boolean');
  assert.deepEqual(Object.keys(output.issuerUriSchemes).sort(), ['http', 'https', 'other']);
  assert.equal(result.stdout.includes('BEGIN CERTIFICATE'), false);
});

test('offline diagnostic refuses ambiguous, oversized and noncertificate inputs', () => {
  for (const input of [Buffer.concat([pem, pem]), Buffer.concat([pem, Buffer.from('unexpected')]), Buffer.alloc(20001, 65), Buffer.from('not a certificate')]) {
    const result = invoke(input);
    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(result.stdout), { status: 'unavailable', trusted: false });
    assert.equal(result.stderr, '');
  }
  assert.equal(invoke(pem, ['unexpected']).status, 1);
});
