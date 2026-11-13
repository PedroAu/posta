import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, sign, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createExperimentalMediatorHandler, mediatorRequestSigningBytes } from '../server/intake/mediator-http-candidate.mjs';

test('mediator binds requests to the configured gateway and client certificate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-mediator-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key'), '-out', join(dir, 'cert'), '-days', '1', '-subj', '/CN=fixture'], { stdio: 'ignore' });
    const pem = readFileSync(join(dir, 'cert'), 'utf8');
    const fingerprint = new X509Certificate(pem).fingerprint256.replaceAll(':', '').toLowerCase();
    let calls = 0;
    const authority = { async reserve() { calls++; return { transport: 'RESPONSE_RECEIVED', remoteState: 'UNCERTAIN', clean: false, admission: false, ack: false }; } };
    const handler = createExperimentalMediatorHandler({ authority, certificateSha256: fingerprint, apiId: 'abcde' });
    const request = { version: '2.0', rawPath: '/v1/authority/reserve', isBase64Encoded: false, requestContext: { apiId: 'abcde', http: { method: 'POST' }, authentication: { clientCert: { clientCertPem: pem } } }, body: JSON.stringify({ operationId: 'one', operationType: 'intent', expectedVersion: '1', previousCommitment: 'a'.repeat(64), previousPosition: '0' }) };
    const key = readFileSync(join(dir, 'key'));
    const signed = item => ({ ...item, headers: { 'x-posta-signature': sign('sha256', mediatorRequestSigningBytes('abcde', item.rawPath, item.body), { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }).toString('base64url') } });
    const valid = signed(request);
    assert.equal((await handler(valid)).statusCode, 200);
    assert.equal((await handler({ ...valid, requestContext: { ...request.requestContext, apiId: 'other' } })).statusCode, 403);
    assert.equal((await handler(signed({ ...request, body: '{"operationId":"x","operationId":"y"}' }))).statusCode, 503);
    assert.equal((await handler(signed({ ...request, body: JSON.stringify({ ...JSON.parse(request.body), table: 'attacker' }) }))).statusCode, 400);
    assert.equal((await handler({ ...valid, body: `${request.body} ` })).statusCode, 403);
    assert.equal((await handler({ ...valid, headers: {} })).statusCode, 403);
    const different = createExperimentalMediatorHandler({ authority, certificateSha256: '0'.repeat(64), apiId: 'abcde' });
    assert.equal((await different(valid)).statusCode, 403);
    const originalNow = Date.now;
    try {
      Date.now = () => Date.parse(new X509Certificate(pem).validTo);
      assert.equal((await handler(valid)).statusCode, 403);
      Date.now = () => Date.parse(new X509Certificate(pem).validFrom) - 1;
      assert.equal((await handler(valid)).statusCode, 403);
    } finally { Date.now = originalNow; }
    assert.equal(calls, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DLQ domain requests require the bound certificate, exact route and restricted input', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-dlq-http-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key'), '-out', join(dir, 'cert'), '-days', '1', '-subj', '/CN=fixture'], { stdio: 'ignore' });
    const pem = readFileSync(join(dir, 'cert'), 'utf8');
    const key = readFileSync(join(dir, 'key'));
    const fingerprint = new X509Certificate(pem).fingerprint256.replaceAll(':', '').toLowerCase();
    const calls = [];
    const dlqAuthority = Object.fromEntries(['begin', 'complete', 'acknowledge'].map(name => [name, async input => { calls.push({ name, input }); return { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false }; }]));
    const handler = createExperimentalMediatorHandler({ authority: {}, dlqAuthority, certificateSha256: fingerprint, apiId: 'abcde' });
    const base = { version: '2.0', rawPath: '/v1/authority/dlqBegin', isBase64Encoded: false, requestContext: { apiId: 'abcde', http: { method: 'POST' }, authentication: { clientCert: { clientCertPem: pem } } }, body: JSON.stringify({ reservationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'read' }) };
    const signed = item => ({ ...item, headers: { 'x-posta-signature': sign('sha256', mediatorRequestSigningBytes('abcde', item.rawPath, item.body), { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }).toString('base64url') } });
    const valid = signed(base);
    assert.equal((await handler(valid)).statusCode, 200);
    assert.equal((await handler({ ...valid, rawPath: '/v1/authority/dlqComplete' })).statusCode, 403);
    assert.equal((await handler({ ...valid, requestContext: { ...base.requestContext, apiId: 'other' } })).statusCode, 403);
    assert.equal((await handler(signed({ ...base, body: JSON.stringify({ ...JSON.parse(base.body), installationId: 'other' }) }))).statusCode, 400);
    assert.equal((await handler(signed({ ...base, body: JSON.stringify({ reservationId: 'invalid', kind: 'read' }) }))).statusCode, 400);
    assert.equal((await handler(signed({ ...base, rawPath: '/v1/authority/dlqComplete' }))).statusCode, 200);
    assert.deepEqual(calls.map(call => call.name), ['begin', 'complete']);
    const withoutDlq = createExperimentalMediatorHandler({ authority: {}, certificateSha256: fingerprint, apiId: 'abcde' });
    assert.equal((await withoutDlq(valid)).statusCode, 404);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
