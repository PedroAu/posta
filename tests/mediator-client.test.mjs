import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMediatorClient } from '../server/intake/mediator-client.mjs';
import { createExperimentalMediatorHandler } from '../server/intake/mediator-http-candidate.mjs';

test('mTLS client signs the exact request and blocks new writes after uncertainty', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-mtls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['server', 'client']) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`), '-days', '1', '-subj', `/CN=${name === 'server' ? 'localhost' : 'fixture'}`, '-addext', name === 'server' ? 'subjectAltName=DNS:localhost' : 'extendedKeyUsage=clientAuth'], { stdio: 'ignore' });
  const clientCert = readFileSync(join(dir, 'client.crt'), 'utf8');
  const clientKey = createPrivateKey(readFileSync(join(dir, 'client.key')));
  const serverCert = readFileSync(join(dir, 'server.crt'), 'utf8');
  let calls = 0, requests = 0, mode = 'ok';
  let markReceived;
  const slowRequestReceived = new Promise(resolve => { markReceived = resolve; });
  const handler = createExperimentalMediatorHandler({ apiId: 'abcde', certificateSha256: new X509Certificate(clientCert).fingerprint256.replaceAll(':', '').toLowerCase(), dlqAuthority: {
    async observeSession() {
      if (mode === 'orphan-authority') return { transport: 'RESPONSE_RECEIVED', owner: 'ABSENT', head: 'PREPARED', reservation: 'OCCUPIED', reservationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'read', clean: false, admission: false, ack: false };
      return { transport: 'RESPONSE_RECEIVED', owner: 'MATCHING', head: mode === 'bad-authority' ? 'PREPARED' : 'READY', reservation: 'ABSENT', clean: false, admission: false, ack: false };
    },
    async claimSession() { return { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false }; },
    async begin(input) { assert.equal(input.kind, 'read'); return { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false }; },
  }, authority: {
    async reserve() { calls++; return { transport: 'RESPONSE_RECEIVED', remoteState: 'UNCERTAIN', clean: false, admission: false, ack: false }; },
    async observe(input) { assert.equal(input.position, '1'); assert.equal(input.nextCommitment, 'b'.repeat(64)); return { transport: 'RESPONSE_RECEIVED', remoteState: 'CONFIRMED', clean: false, admission: false, ack: false }; },
    async discoverPrepared() { return { transport: 'RESPONSE_RECEIVED', remoteState: 'PREPARED', clean: false, admission: false, ack: false, operation: { operationId: 'op', operationType: 'nonce', expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) } }; },
  } });
  const server = createServer({ key: readFileSync(join(dir, 'server.key')), cert: serverCert, ca: clientCert, requestCert: true, rejectUnauthorized: true }, async (req, res) => {
    requests++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (mode === 'delay') { markReceived(); return; }
    if (mode === 'malformed') { res.setHeader('content-type', 'application/json'); res.end('{"transport":"RESPONSE_RECEIVED","transport":"RESPONSE_RECEIVED"}'); return; }
    if (mode === 'contradictory') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ transport: 'RESPONSE_RECEIVED', owner: 'MATCHING', head: 'PREPARED', reservation: 'ABSENT', clean: false, admission: false, ack: false })); return; }
    if (mode === 'orphan-response') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ transport: 'RESPONSE_RECEIVED', owner: 'ABSENT', head: 'PREPARED', reservation: 'OCCUPIED', reservationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'read', clean: false, admission: false, ack: false })); return; }
    const cert = new X509Certificate(req.socket.getPeerCertificate().raw).toString();
    const result = await handler({ version: '2.0', isBase64Encoded: false, rawPath: req.url, headers: req.headers, requestContext: { apiId: 'abcde', http: { method: req.method }, authentication: { clientCert: { clientCertPem: cert } } }, body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(result.statusCode, result.headers); res.end(result.body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `https://localhost:${server.address().port}`;
  const options = { origin, apiId: 'abcde', privateKey: clientKey, certificatePem: clientCert, serverCaPem: serverCert, timeoutMs: 1000 };
  const op = { operationId: 'op', operationType: 'nonce', expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) };
  const client = createMediatorClient(options);
  assert.deepEqual(await client.reserve(op), { transport: 'RESPONSE_RECEIVED', remoteState: 'UNCERTAIN', clean: false, admission: false, ack: false });
  assert.equal((await client.observe({ ...op, position: '1', nextCommitment: 'b'.repeat(64) })).remoteState, 'CONFIRMED');
  assert.deepEqual((await client.discoverPrepared()).operation, op);
  const dlq = { reservationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'read' };
  assert.deepEqual(await client.dlqClaimSession(), { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false });
  assert.deepEqual(await client.dlqObserveSession(), { transport: 'RESPONSE_RECEIVED', owner: 'MATCHING', head: 'READY', reservation: 'ABSENT', clean: false, admission: false, ack: false });
  assert.deepEqual(await client.dlqBegin(dlq), { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false });
  await assert.rejects(client.dlqBegin({ ...dlq, installationId: 'other' }));
  await assert.rejects(client.observe({ ...op, position: '1' }), /unavailable/);
  assert.equal(calls, 1);
  client.close();
  const untrusted = createMediatorClient({ ...options, serverCaPem: clientCert });
  assert.equal((await untrusted.reserve(op)).transport, 'UNKNOWN');
  assert.equal(untrusted.status().uncertain, true);
  assert.equal(requests, 6);
  untrusted.close();
  mode = 'malformed';
  const malformed = createMediatorClient(options);
  assert.equal((await malformed.reserve(op)).transport, 'UNKNOWN');
  await assert.rejects(malformed.reserve(op), /unavailable/);
  assert.equal(requests, 7);
  malformed.close();
  mode = 'delay';
  const slow = createMediatorClient({ ...options, timeoutMs: 2000 });
  const slowResult = slow.reserve(op);
  // Confirm that TLS and request parsing finished before exercising a lost response.
  assert.equal(await Promise.race([slowRequestReceived.then(() => 'received'), slowResult.then(() => 'finished')]), 'received');
  assert.equal((await slowResult).transport, 'UNKNOWN');
  await assert.rejects(slow.reserve(op), /unavailable/);
  await assert.rejects(slow.dlqBegin(dlq), /unavailable/);
  assert.equal(requests, 8);
  assert.equal(slow.status().uncertain, true);
  slow.close();
  // Closing during a request must wait for the local request's close event;
  // it cannot establish whether the remote side already applied the write.
  let closeReceived;
  const receivedBeforeClose = new Promise(resolve => { closeReceived = resolve; });
  markReceived = closeReceived;
  const closing = createMediatorClient({ ...options, timeoutMs: 2000 });
  const pending = closing.reserve(op);
  await receivedBeforeClose;
  assert.equal(closing.status().busy, true);
  const drained = await closing.closeAndWait();
  assert.deepEqual(drained, { closed: true, uncertain: true, clean: false, admission: false, ack: false });
  assert.equal((await pending).transport, 'UNKNOWN');
  assert.equal(closing.status().busy, false);
  await assert.rejects(closing.reserve(op), /unavailable/);
  assert.deepEqual(await closing.closeAndWait(), drained);
  for (const badMode of ['bad-authority', 'contradictory', 'orphan-authority', 'orphan-response']) {
    mode = badMode;
    const inconsistent = createMediatorClient(options);
    assert.equal((await inconsistent.dlqObserveSession()).transport, 'UNKNOWN');
    inconsistent.close();
  }
  assert.throws(() => createMediatorClient({ ...options, origin: 'http://localhost' }), /unavailable/);
});
