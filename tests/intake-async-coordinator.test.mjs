import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash, createPrivateKey, generateKeyPairSync, sign, X509Certificate } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from 'node:https';
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import test from "node:test";
import { createAsyncCommitExecutor, FRESHNESS_JOURNAL_SCHEMA } from "../server/intake/async-commit-executor.mjs";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import { createSpoolStore } from "../server/intake/spool-store.mjs";
import { createUnsubscribeReplay } from "../server/intake/replay.mjs";
import { createSnsReplay } from "../server/intake/sns-replay.mjs";
import { bindPrivateIntakeSendFence, claimPrivateConfirmedIntakePersistence, consumePrivateConfirmedIntakePersistence, createPrivateAsyncSpool, createPrivateAsyncRecovery, createBoundPrivateAsyncRecovery } from "../server/intake/private-async-spool.mjs";
import { createAsyncIntakeCoordinator } from "../server/intake/async-coordinator-core.mjs";
import { createSnsVerifier, snsStringToSign } from "../server/ses-events.mjs";
import { createExperimentalSnsDlqIngress } from "../server/intake/sns-dlq-ingress.mjs";
import { createExperimentalSqsDlqPoller } from "../server/intake/sqs-dlq-poller.mjs";
import { createExperimentalInspectedSqsReceiver } from "../server/intake/sqs-inspected-receiver.mjs";
import { GetQueueAttributesCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { TokenNotInIndex } from "../server/intake/token-reference-snapshot.mjs";
import { createExperimentalIntakeServer } from "../server/intake/receiver.mjs";
import { createAsyncRecoveryRunner } from "../server/intake/async-recovery-runner.mjs";
import { createFreshnessDynamoClientCore } from "../server/intake/freshness-dynamo-client-core.mjs";
import { dynamoFixture } from "./helpers/dynamo-fixture.mjs";
import { createMediatorClient } from '../server/intake/mediator-client.mjs';
import { createBoundDlqMediatorClient, dlqMediatorEndpointSigningBytes } from '../server/intake/bound-dlq-mediator-client.mjs';
import { createBoundMainMediatorClient, mainMediatorEndpointSigningBytes } from '../server/intake/bound-main-mediator-client.mjs';
import { createExperimentalOwnedCoordinator } from '../server/intake/experimental-owned-coordinator.mjs';
import { createExperimentalMediatorComposition, mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { createExperimentalDlqMediatorComposition, dlqMediatorBindingBytes } from '../server/intake/dlq-mediator-composition.mjs';
import { createExperimentalMediatedDlqPoller } from '../server/intake/mediated-dlq-poller.mjs';
import { createExperimentalMediatedIntakeRunner } from '../server/intake/mediated-intake-runner.mjs';
import { createExperimentalRecoveredIntakeRunner } from '../server/intake/recovered-intake-runner.mjs';
import { DescribeTableCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';

import { privateIntakeFixture as fixture } from "./helpers/private-intake-fixture.mjs";

const sns = () => ({ Type: "Notification", Message: '{"fixture":"sensitive"}', MessageId: "fixture-message", Timestamp: "2026-11-05T12:00:00.000Z", TopicArn: "arn:aws:sns:us-east-2:123456789012:fixture", SignatureVersion: "2", Signature: "fixture-signature", SigningCertURL: "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem" });

test('unsubscribe and signed SNS use the journalled mediator over mTLS', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'posta-coordinator-mtls-'));
  const originalEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  let server, intakeServer, f, ownedFixture, owned, mediator, dlqMediator, dlqClient, client, dynamo, runner, mainConnection, flipModeOnDlqClaim = false;
  try {
    for (const name of ['server', 'client']) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`), '-days', '1', '-subj', `/CN=${name === 'server' ? 'localhost' : 'sns.amazonaws.com'}`, '-addext', name === 'server' ? 'subjectAltName=DNS:localhost' : 'extendedKeyUsage=clientAuth'], { stdio: 'ignore' });
    const clientCert = readFileSync(join(dir, 'client.crt'), 'utf8');
    const privateKey = createPrivateKey(readFileSync(join(dir, 'client.key')));
    const serverCert = readFileSync(join(dir, 'server.crt'), 'utf8');
    server = createHttpsServer({ key: readFileSync(join(dir, 'server.key')), cert: serverCert, ca: clientCert, requestCert: true, rejectUnauthorized: true }, async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const pem = new X509Certificate(req.socket.getPeerCertificate().raw).toString();
      const target = req.url.startsWith('/v1/authority/dlq') ? dlqMediator : mediator;
      const result = await target.handler({ version: '2.0', isBase64Encoded: false, rawPath: req.url, headers: req.headers, requestContext: { apiId: 'abcde', http: { method: req.method }, authentication: { clientCert: { clientCertPem: pem } } }, body: Buffer.concat(chunks).toString('utf8') });
      if (flipModeOnDlqClaim && req.url === '/v1/authority/dlqClaimSession') process.env.NODE_ENV = 'production';
      res.writeHead(result.statusCode, result.headers); res.end(result.body);
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const verifySns = createSnsVerifier({ topicArn: sns().TopicArn, region: 'us-east-2', fetchCertificate: async () => new Response(clientCert) });
    f = fixture({ ordered: true, verifySns, authorityFactory(genesis) {
      dynamo = dynamoFixture(genesis);
      const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
      const identity = { table: table.tableName, installationId: 'i', storeId: 's', generationId: 'g', epochId: 'e' };
      const payload = { format: 1, installationId: 'i', storeId: 's', rootVersion: '1', table };
      const keys = generateKeyPairSync('ed25519');
      const anchorBytes = authorityAnchorSigningBytes(payload);
      const expectedAnchorDigest = createHash('sha256').update(anchorBytes).digest('hex');
      const binding = { installationId: 'i', storeId: 's', generationId: 'g', epochId: 'e', apiId: 'abcde', certificateSha256: new X509Certificate(clientCert).fingerprint256.replaceAll(':', '').toLowerCase(), anchorDigest: expectedAnchorDigest, rootVersion: '1' };
      const signedBinding = mediatorBindingBytes(binding);
      const bindingDigest = createHash('sha256').update(signedBinding).digest('hex');
      const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
      const envelope = { payload, signature: sign(null, anchorBytes, keys.privateKey).toString('base64url') };
      const bindingSignature = sign(null, signedBinding, keys.privateKey).toString('base64url');
      const mainOrigin = `https://localhost:${server.address().port}`, caDigest = createHash('sha256').update(serverCert).digest('hex');
      mainConnection = { bundleBytes: Buffer.from(JSON.stringify({ envelope, binding, bindingSignature, expectedAnchorDigest, expectedBindingDigest: bindingDigest, expectedRootVersion: '1', publicKeyPem })),
        trustedPins: { publicKeyPem, rootVersion: '1', anchorDigest: expectedAnchorDigest, bindingDigest, installationId: 'i', storeId: 's', generationId: 'g', epochId: 'e' },
        origin: mainOrigin, expectedOrigin: mainOrigin, privateKey, certificatePem: clientCert, serverCaPem: serverCert, expectedServerCaSha256: caDigest,
        endpointSignature: sign(null, mainMediatorEndpointSigningBytes({ bindingDigest, origin: mainOrigin, serverCaSha256: caDigest }), keys.privateKey).toString('base64url'), timeoutMs: 1000 };
      dynamo.setBinding({ rootVersion: '1', bindingDigest: createHash('sha256').update(signedBinding).digest('hex') });
      mediator = createExperimentalMediatorComposition({ client: dynamo, identity, envelope: { payload, signature: sign(null, anchorBytes, keys.privateKey).toString('base64url') }, publicKey: keys.publicKey, expectedRootVersion: '1', expectedAnchorDigest, binding, bindingSignature: sign(null, signedBinding, keys.privateKey).toString('base64url'), expectedBindingDigest: createHash('sha256').update(signedBinding).digest('hex'), timeoutMs: 1000 });
      client = createMediatorClient({ origin: `https://localhost:${server.address().port}`, apiId: 'abcde', privateKey, certificatePem: clientCert, serverCaPem: serverCert, timeoutMs: 1000 });
      return client;
    } });
    const gate = bindPrivateIntakeSendFence(f.spool, f.scope, f.withGlobalLock);
    // This runs the signed observeHead route over the TLS connection and
    // checks the DynamoDB fixture before entering the section.
    assert.equal(await gate.withSendFence(() => "entered", "t"), "entered");
    const signedMain = createBoundMainMediatorClient(mainConnection);
    assert.equal((await signedMain.discoverPrepared()).transport, 'RESPONSE_RECEIVED');
    assert.equal((await signedMain.closeAndWait()).uncertain, false);
    intakeServer = createExperimentalIntakeServer({ coordinator: f.coordinator, headersTimeoutMs: 1000, bodyTimeoutMs: 1000 });
    intakeServer.listen(0, '127.0.0.1'); await once(intakeServer, 'listening');
    const unsubscribe = await fetch(`http://127.0.0.1:${intakeServer.address().port}/u/fixture-secret-token/one-click`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    assert.equal(unsubscribe.status, 503);
    assert.deepEqual(await f.coordinator.submitUnsubscribe('fixture-secret-token'), { status: 'duplicate', clean: false, httpAcknowledgementPermitted: false });
    const event = { ...sns(), SignatureVersion: '2' };
    event.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(event)), privateKey).toString('base64');
    const ingress = createExperimentalSnsDlqIngress({ topicArn: event.TopicArn, region: 'us-east-2', coordinator: f.coordinator, fetchCertificate: async () => new Response(clientCert) });
    const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
    const payload = { format: 1, installationId: 'i', storeId: 'dlq', rootVersion: '1', table };
    const keys = generateKeyPairSync('ed25519');
    const anchorBytes = authorityAnchorSigningBytes(payload);
    const expectedAnchorDigest = createHash('sha256').update(anchorBytes).digest('hex');
    const binding = { installationId: 'i', generationId: 'g', epochId: 'e', sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', apiId: 'abcde', certificateSha256: new X509Certificate(clientCert).fingerprint256.replaceAll(':', '').toLowerCase(), anchorDigest: expectedAnchorDigest, rootVersion: '1' };
    const bindingBytes = dlqMediatorBindingBytes(binding);
    const writes = [];
    const dlqDynamo = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
      if (command instanceof TransactWriteItemsCommand) { writes.push(command); return { $metadata: { httpStatusCode: 200 } }; }
      assert.ok(command instanceof DescribeTableCommand);
      return { $metadata: { httpStatusCode: 200 }, Table: { TableName: table.tableName, TableId: table.tableId, TableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
    } };
    dlqMediator = createExperimentalDlqMediatorComposition({ client: dlqDynamo, envelope: { payload, signature: sign(null, anchorBytes, keys.privateKey).toString('base64url') }, publicKey: keys.publicKey, expectedRootVersion: '1', expectedAnchorDigest, binding, bindingSignature: sign(null, bindingBytes, keys.privateKey).toString('base64url'), expectedBindingDigest: createHash('sha256').update(bindingBytes).digest('hex'), timeoutMs: 1000 });
    const origin = `https://localhost:${server.address().port}`;
    const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
    const bindingDigest = createHash('sha256').update(bindingBytes).digest('hex');
    const bundleBytes = Buffer.from(JSON.stringify({ envelope: { payload, signature: sign(null, anchorBytes, keys.privateKey).toString('base64url') }, binding,
      bindingSignature: sign(null, bindingBytes, keys.privateKey).toString('base64url'), expectedAnchorDigest, expectedBindingDigest: bindingDigest,
      expectedRootVersion: '1', publicKeyPem }));
    const trustedPins = { publicKeyPem, rootVersion: '1', anchorDigest: expectedAnchorDigest, bindingDigest, installationId: 'i', generationId: 'g', epochId: 'e', sessionId: binding.sessionId };
    const caSha256 = createHash('sha256').update(serverCert).digest('hex');
    const endpointSignature = sign(null, dlqMediatorEndpointSigningBytes({ bindingDigest, origin, serverCaSha256: caSha256 }), keys.privateKey).toString('base64url');
    const connection = { origin, expectedOrigin: origin, privateKey, certificatePem: clientCert, serverCaPem: serverCert,
      expectedServerCaSha256: caSha256, endpointSignature, timeoutMs: 1000, bundleBytes, trustedPins };
    assert.throws(() => createBoundDlqMediatorClient({ ...connection, expectedOrigin: 'https://other.invalid' }), /unavailable/);
    assert.throws(() => createBoundDlqMediatorClient({ ...connection, origin: 'https://other.invalid', expectedOrigin: 'https://other.invalid' }), /unavailable/);
    assert.throws(() => createBoundDlqMediatorClient({ ...connection, expectedServerCaSha256: '0'.repeat(64) }), /unavailable/);
    assert.throws(() => createBoundDlqMediatorClient({ ...connection, serverCaPem: clientCert, expectedServerCaSha256: createHash('sha256').update(clientCert).digest('hex') }), /unavailable/);
    assert.throws(() => createBoundDlqMediatorClient({ ...connection, endpointSignature: 'A'.repeat(86) }), /unavailable/);
    assert.throws(() => createBoundDlqMediatorClient({ ...connection, certificatePem: serverCert }), /unavailable/);
    assert.throws(() => createBoundDlqMediatorClient({ ...connection, trustedPins: { ...trustedPins, generationId: 'old' } }), /unavailable/);
    assert.throws(() => createBoundDlqMediatorClient({ ...connection, privateKey: createPrivateKey(readFileSync(join(dir, 'server.key'))) }), /unavailable/);
    process.env.NODE_ENV = 'production';
    assert.throws(() => createBoundDlqMediatorClient(connection), /unavailable/);
    process.env.NODE_ENV = 'test';
    const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic';
    try { assert.throws(() => createBoundDlqMediatorClient(connection), /unavailable/); }
    finally { if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME; else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda; }
    const transitionClient = createBoundDlqMediatorClient(connection);
    process.env.NODE_ENV = 'production';
    await assert.rejects(transitionClient.dlqObserveSession(), /unavailable/);
    process.env.NODE_ENV = 'test';
    assert.equal(transitionClient.status().closed, true);
    await transitionClient.closeAndWait();
    const hiddenResultClient = createBoundDlqMediatorClient(connection);
    flipModeOnDlqClaim = true;
    const hidden = await hiddenResultClient.dlqClaimSession();
    flipModeOnDlqClaim = false;
    assert.equal(hidden.transport, 'UNKNOWN');
    assert.equal(hiddenResultClient.status().uncertain, true);
    assert.equal((await hiddenResultClient.closeAndWait()).uncertain, true);
    process.env.NODE_ENV = 'test';
    writes.length = 0;
    dlqClient = createBoundDlqMediatorClient(connection);
    const source = createExperimentalSqsDlqPoller({ receive: async () => ({ Messages: [{ Body: JSON.stringify(event) }] }), closeReceiveAndWait: async () => ({ closed: true, uncertain: false, clean: false, deletePermitted: false }), ingress });
    const poller = createExperimentalMediatedDlqPoller({ mediator: dlqClient, poller: source });
    const outcomes = [];
    let finished, failed;
    const twice = new Promise((resolve, reject) => { finished = resolve; failed = reject; });
    const observedReader = { start: poller.start, closeAndWait: poller.closeAndWait, async pollOnce() {
      const result = await poller.pollOnce();
      outcomes.push(result);
      if (outcomes.length === 2) finished();
      return result;
    } };
    runner = createExperimentalMediatedIntakeRunner({ reader: observedReader, coordinator: f.coordinator, idleDelayMs: 10, onFailure() { failed(new Error('runner failed')); } });
    await runner.start();
    await twice;
    assert.deepEqual(outcomes.map(result => result.status), ['persisted', 'duplicate']);
    assert.ok(outcomes.every(result => result.clean === false && result.deletePermitted === false));
    assert.equal(writes.length, 7);
    assert.equal((await runner.stop()).uncertain, false);
    assert.equal(dynamo.read('STATE').state.S, 'CONFIRMED');
    const spool = new DatabaseSync(f.spoolPath, { readOnly: true });
    try { assert.equal(spool.prepare('SELECT COUNT(*) AS n FROM intake_spool_intents').get().n, 2); }
    finally { spool.close(); }
    // The owner itself creates and drains the signed-bound mTLS client; the
    // caller does not inject an already-created mediator into this path.
    ownedFixture = fixture({ ordered: true });
    await ownedFixture.coordinator.close();
    const mainPath = join(ownedFixture.spoolPath, '..', 'owned-mtls-main.sqlite');
    new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
    let pollObserved;
    const polled = new Promise(resolve => { pollObserved = resolve; });
    const ownerConfig = { mainPath, dlqConnection: connection, spoolOptions: ownedFixture.spoolOptions, withGlobalLock: ownedFixture.withGlobalLock,
      resolveToken: () => { throw new Error('no ingress'); }, verifySns: async () => {}, policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2,
      topicArn: event.TopicArn, region: 'us-east-2', receive: async () => { pollObserved(); return { Messages: [] }; },
      closeReceiveAndWait: async () => ({ closed: true, uncertain: false, clean: false, deletePermitted: false }),
      onFailure() {}, idleDelayMs: 10000, maxRecoveryPasses: 2,
      mainExecutorOptions: { authority: { async reserve() {}, async confirm() {}, async observe() {} }, assertFence: () => true,
        installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9),
        genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) }, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true } };
    await assert.rejects(createExperimentalOwnedCoordinator({ ...ownerConfig, mainExecutorOptions: { ...ownerConfig.mainExecutorOptions, generationId: 'other' } }), /unavailable/);
    await assert.rejects(createExperimentalOwnedCoordinator({ ...ownerConfig, spoolOptions: { ...ownerConfig.spoolOptions, epochId: 'other' } }), /unavailable/);
    await assert.rejects(createExperimentalOwnedCoordinator({ ...ownerConfig, mediator: {} }), /unavailable/);
    const { authority: _authority, ...mainOptions } = ownerConfig.mainExecutorOptions;
    await assert.rejects(createExperimentalOwnedCoordinator({ ...ownerConfig, mainConnection }), /unavailable/);
    await assert.rejects(createExperimentalOwnedCoordinator({ ...ownerConfig, mainConnection, mainExecutorOptions: { ...mainOptions, storeId: 'wrong' } }), /unavailable/);
    const signedMainOptions = { ...mainOptions, storeId: 's' };
    const boundOwner = await createExperimentalOwnedCoordinator({ ...ownerConfig, mainConnection, mainExecutorOptions: signedMainOptions });
    assert.equal((await boundOwner.stop()).uncertain, false);
    owned = await createExperimentalOwnedCoordinator(ownerConfig);
    await owned.start(); await polled;
    // Stop as soon as receive begins: its mediated section may already be
    // in flight, so this is intentionally an uncertain shutdown.
    assert.equal((await owned.stop()).uncertain, true);
    // The stop did not establish complete local drain; retain the owned DB.
    assert.equal(owned.status().ownedDatabaseClosed, false);
  } finally {
    if (owned) await owned.stop();
    if (ownedFixture) await ownedFixture.close();
    if (intakeServer?.listening) await new Promise(resolve => intakeServer.close(resolve));
    if (runner) await runner.stop();
    if (f) await f.close();
    if (client) await client.closeAndWait();
    mediator?.close();
    if (dlqClient) await dlqClient.closeAndWait();
    dlqMediator?.close();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    if (originalEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("async coordinator awaits all journal phases and returns no HTTP permission", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await f.coordinator.submitUnsubscribe("fixture-secret-token"), { status: "persisted", clean: false, httpAcknowledgementPermitted: false });
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log WHERE state='CONFIRMED'").get().n, 4);
    assert.deepEqual(await f.coordinator.submitUnsubscribe("fixture-secret-token"), { status: "duplicate", clean: false, httpAcknowledgementPermitted: false });
    assert.deepEqual(f.coordinator.status(), { clean: false, httpAcknowledgementPermitted: false });
    await f.coordinator.close();
    const read = new DatabaseSync(f.spoolPath, { readOnly: true });
    try {
      const row = read.prepare("SELECT ciphertext FROM intake_spool_intents").get();
      assert.equal(Buffer.from(row.ciphertext).includes(Buffer.from("recipient@example.invalid")), false);
      assert.equal(Buffer.from(row.ciphertext).includes(Buffer.from("fixture-secret-token")), false);
    } finally { read.close(); }
  } finally { await f.close(); }
});

test("confirmed persistence transfers through an opaque one-shot capability without granting ACK or delete", async () => {
  const f = fixture();
  try {
    const first = await f.coordinator.submitUnsubscribe("fixture-secret-token");
    assert.deepEqual(first, { status: "persisted", clean: false, httpAcknowledgementPermitted: false });
    assert.throws(
      () => claimPrivateConfirmedIntakePersistence(f.coordinator, { ...first }),
      /confirmed intake persistence unavailable/,
    );

    const firstCapability = claimPrivateConfirmedIntakePersistence(f.coordinator, first);
    assert.throws(
      () => claimPrivateConfirmedIntakePersistence(f.coordinator, first),
      /confirmed intake persistence unavailable/,
    );
    assert.throws(
      () => consumePrivateConfirmedIntakePersistence(firstCapability, f.coordinator, "sns"),
      /confirmed intake persistence unavailable/,
    );
    assert.throws(
      () => consumePrivateConfirmedIntakePersistence(firstCapability, f.coordinator, "unsubscribe"),
      /confirmed intake persistence unavailable/,
    );

    const duplicate = await f.coordinator.submitUnsubscribe("fixture-secret-token");
    const duplicateCapability = claimPrivateConfirmedIntakePersistence(f.coordinator, duplicate);
    assert.deepEqual(
      consumePrivateConfirmedIntakePersistence(duplicateCapability, f.coordinator, "unsubscribe"),
      {
        kind: "unsubscribe",
        status: "duplicate",
        persistenceConfirmed: true,
        authorityAndFenceConfirmedAtCommit: true,
        authorityAndFenceCurrent: false,
        recoveryValidated: false,
        clean: false,
        httpAcknowledgementPermitted: false,
        deletePermitted: false,
      },
    );
    assert.throws(
      () => consumePrivateConfirmedIntakePersistence(duplicateCapability, f.coordinator, "unsubscribe"),
      /confirmed intake persistence unavailable/,
    );
  } finally { await f.close(); }
});

test("response loss and retry produce a fresh capability while shutdown preserves the request", async () => {
  const f = fixture();
  try {
    // Simulate a response lost after the confirmed commit: the first transient
    // result is intentionally discarded. The source retries the same identity.
    await f.coordinator.submitUnsubscribe("fixture-secret-token");
    const retry = await f.coordinator.submitUnsubscribe("fixture-secret-token");
    const retryCapability = claimPrivateConfirmedIntakePersistence(f.coordinator, retry);
    assert.equal(
      consumePrivateConfirmedIntakePersistence(retryCapability, f.coordinator, "unsubscribe").status,
      "duplicate",
    );

    const beforeShutdown = await f.coordinator.submitSns(sns());
    const claimedBeforeShutdown = claimPrivateConfirmedIntakePersistence(f.coordinator, beforeShutdown);
    await f.coordinator.close();
    assert.throws(
      () => consumePrivateConfirmedIntakePersistence(claimedBeforeShutdown, f.coordinator, "sns"),
      /intake unavailable/,
    );
    assert.equal(beforeShutdown.httpAcknowledgementPermitted, false);
  } finally { await f.close(); }
});

test("a confirmed result cannot cross coordinator identity and closing invalidates an unclaimed result", async () => {
  const first = fixture();
  const second = fixture();
  try {
    const result = await first.coordinator.submitUnsubscribe("fixture-secret-token");
    assert.throws(
      () => claimPrivateConfirmedIntakePersistence(second.coordinator, result),
      /confirmed intake persistence unavailable/,
    );
    await first.coordinator.close();
    assert.throws(
      () => claimPrivateConfirmedIntakePersistence(first.coordinator, result),
      /intake unavailable/,
    );
  } finally {
    await first.close();
    await second.close();
  }
});

test("missing token ends before persistence and the next valid unsubscribe can commit", async () => {
  for (const asyncLookup of [false, true]) {
    const resolve = token => {
      if (token === "missing") throw new TokenNotInIndex();
      if (token === "outage") throw new Error("token index unavailable");
      return { deliveryId: "fixture-id", reference: Buffer.from("fixture-reference") };
    };
    const f = fixture({ resolveToken: asyncLookup ? async token => resolve(token) : resolve });
    try {
      await assert.rejects(f.coordinator.submitUnsubscribe("missing"), TokenNotInIndex);
      assert.equal(f.spool.status().uncertain, false);
      assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, 0);
      assert.equal((await f.coordinator.submitUnsubscribe("valid")).status, "persisted");
      await assert.rejects(f.coordinator.submitUnsubscribe("outage"));
      assert.equal(f.spool.status().uncertain, true);
      await assert.rejects(f.coordinator.submitUnsubscribe("valid"));
    } finally { await f.close(); }
  }
});

test("confirmed token-miss classification is scoped and single-use for peer delivery", async () => {
  const f = fixture({ resolveToken: () => { throw new TokenNotInIndex(); } });
  try {
    let error;
    try { await f.coordinator.submitUnsubscribe('missing'); } catch (caught) { error = caught; }
    assert.ok(error instanceof TokenNotInIndex);
    assert.equal(f.coordinator.consumePeerTokenMiss(error), false);
    assert.equal(f.coordinator.consumeConfirmedTokenMiss(new TokenNotInIndex(), true), false);
    assert.equal(f.coordinator.consumeConfirmedTokenMiss(error, true), true);
    assert.equal(f.coordinator.consumeConfirmedTokenMiss(error, true), false);
    assert.equal(f.coordinator.consumePeerTokenMiss(error), true);
    assert.equal(f.coordinator.consumePeerTokenMiss(error), false);
  } finally { await f.close(); }
});

test("guard loss after a token miss still marks the spool uncertain", async () => {
  let held = true;
  const f = fixture({
    resolveToken: async () => { held = false; throw new TokenNotInIndex(); },
    withGlobalLock: async callback => callback({ assertHeld: () => held }),
  });
  try {
    await assert.rejects(f.coordinator.submitUnsubscribe("missing"), error => !(error instanceof TokenNotInIndex));
    assert.equal(f.spool.status().uncertain, true);
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, 0);
  } finally { await f.close(); }
});

test("async token lookup remains under the global guard before spool writes", async () => {
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ resolveToken: async () => { enter(); await gate; return { deliveryId: 'fixture-id', reference: Buffer.from('fixture-reference') }; } });
  try {
    const pending = f.coordinator.submitUnsubscribe('fixture-secret-token');
    await started;
    assert.equal(f.external.prepare('SELECT COUNT(*) n FROM log').get().n, 0);
    release();
    assert.deepEqual(await pending, { status: 'persisted', clean: false, httpAcknowledgementPermitted: false });
    assert.equal(f.external.prepare('SELECT COUNT(*) n FROM log').get().n, 4);
  } finally { await f.close(); }
});

test("lost global guard during async token lookup blocks every spool write", async () => {
  let enter, release, held = true;
  const started = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({
    withGlobalLock: async fn => fn({ assertHeld: () => held }),
    resolveToken: async () => { enter(); await gate; return { deliveryId: 'fixture-id', reference: Buffer.from('fixture-reference') }; },
  });
  try {
    const pending = f.coordinator.submitUnsubscribe('fixture-secret-token');
    const observed = pending.then(value => ({ value }), error => ({ error }));
    await started; held = false; release();
    assert.ok((await observed).error);
    assert.equal(f.external.prepare('SELECT COUNT(*) n FROM log').get().n, 0);
    assert.equal(f.spool.status().uncertain, true);
  } finally { await f.close(); }
});

test("closing during async token lookup cannot write after the lookup resolves", async () => {
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ resolveToken: async () => { enter(); await gate; return { deliveryId: 'fixture-id', reference: Buffer.from('fixture-reference') }; } });
  try {
    const pending = f.coordinator.submitUnsubscribe('fixture-secret-token');
    const observed = pending.then(value => ({ value }), error => ({ error }));
    await started;
    await f.coordinator.close();
    release();
    assert.ok((await observed).error);
    assert.equal(f.external.prepare('SELECT COUNT(*) n FROM log').get().n, 0);
  } finally { await f.close(); }
});

test("live private spool shares its journal and guard with bounded recovery", async () => {
  const f = fixture();
  const mainDb = new DatabaseSync(join(f.spoolPath, "..", "main-private.sqlite"));
  let recovery;
  try {
    // The fixture reference is deliberately invalid, so recovery must move it
    // to quarantine without ever invoking the principal transaction runner.
    await f.coordinator.submitUnsubscribe("fixture-secret-token");
    recovery = createPrivateAsyncRecovery({ spool: f.spool, mainDb,
      mainTransactionRunner: async () => { throw new Error("unexpected principal mutation"); },
      policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 2 });
    assert.deepEqual(await recovery.drain(), { examined: 1, applied: 0, quarantined: 1, clean: false, httpAcknowledgementPermitted: false });
    const before = f.external.prepare("SELECT COUNT(*) n FROM log").get().n;
    await assert.rejects(f.coordinator.submitSns(sns()));
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, before);
    await assert.rejects(recovery.drain(), /reconciliation/);
    await assert.rejects(f.coordinator.submitUnsubscribe("fixture-secret-token"));
    await f.coordinator.close();
    assert.equal(recovery.status().closed, true);
    // The quarantine remains authoritative after reopening, not only in RAM.
    const reopenedSpool = createPrivateAsyncSpool(f.spoolOptions);
    const reopened = createAsyncIntakeCoordinator({ spool: reopenedSpool, withGlobalLock: f.withGlobalLock,
      resolveToken: () => { throw new Error("unexpected token"); }, verifySns: async () => {} });
    try {
      await assert.rejects(reopened.submitSns(sns()));
      assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, before);
      assert.equal(reopenedSpool.status().uncertain, true);
    } finally { await reopened.close(); }
  } finally {
    await recovery?.close(); mainDb.close(); await f.close();
  }
});

test('mediated recovery keeps reservation when the real private spool quarantines an intent', async () => {
  const f = fixture();
  const mainDb = new DatabaseSync(join(f.spoolPath, '..', 'mediated-quarantine.sqlite'));
  let recovery, reader;
  try {
    await f.coordinator.submitUnsubscribe('fixture-secret-token');
    recovery = createPrivateAsyncRecovery({ spool: f.spool, mainDb, mainTransactionRunner: async () => { throw new Error('unexpected principal mutation'); }, policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 2 });
    const operations = [];
    const ok = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
    const mediator = { async dlqClaimSession() { return ok; }, async dlqBegin(input) { operations.push(['begin', input.kind]); return ok; }, async dlqComplete(input) { operations.push(['complete', input.kind]); return ok; }, async dlqAcknowledge(input) { operations.push(['ack', input.kind]); return ok; } };
    const poller = { async pollOnce() { throw new Error('unexpected read'); }, async closeAndWait() { return { closed: true, uncertain: false, clean: false, deletePermitted: false }; } };
    reader = createExperimentalMediatedDlqPoller({ mediator, poller, recovery });
    await reader.start();
    await assert.rejects(reader.drain(), /reconciliation/);
    assert.deepEqual(operations, [['begin', 'recovery']]);
    await assert.rejects(reader.pollOnce(), /unavailable/);
    assert.equal((await reader.closeAndWait()).uncertain, true);
    assert.equal(f.spool.status().uncertain, true);
  } finally {
    if (reader) await reader.closeAndWait();
    if (recovery) recovery.close();
    mainDb.close();
    await f.close();
  }
});

test('recovered lifecycle blocks queue intake on persisted quarantine across restart', async () => {
  const f = fixture();
  const mainDb = new DatabaseSync(join(f.spoolPath, '..', 'lifecycle-quarantine.sqlite'));
  let recovery, lifecycle, polls = 0;
  try {
    await f.coordinator.submitUnsubscribe('fixture-secret-token');
    recovery = createPrivateAsyncRecovery({ spool: f.spool, mainDb, mainTransactionRunner: async () => { throw new Error('unexpected principal mutation'); }, policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 2 });
    const confirmed = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
    const operations = [];
    const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async input => { operations.push([name, input?.kind]); return confirmed; }]));
    const poller = { async pollOnce() { polls++; throw new Error('unexpected receive'); }, async closeAndWait() { return { closed: true, uncertain: false, clean: false, deletePermitted: false }; } };
    const reader = createExperimentalMediatedDlqPoller({ mediator, poller, recovery });
    lifecycle = createExperimentalRecoveredIntakeRunner({ reader, coordinator: f.coordinator, onFailure() {}, idleDelayMs: 10, maxRecoveryPasses: 3 });
    await assert.rejects(lifecycle.start(), /reconciliation/);
    assert.equal((await lifecycle.stop()).uncertain, true);
    assert.equal(polls, 0);
    assert.deepEqual(operations, [['dlqClaimSession', undefined], ['dlqBegin', 'recovery']]);
    const reopenedSpool = createPrivateAsyncSpool(f.spoolOptions);
    const reopened = createAsyncIntakeCoordinator({ spool: reopenedSpool, withGlobalLock: f.withGlobalLock,
      resolveToken: () => { throw new Error('unexpected token'); }, verifySns: async () => {} });
    try {
      await assert.rejects(reopened.submitSns(sns()));
      assert.equal(reopenedSpool.status().uncertain, true);
      assert.equal(polls, 0);
    } finally { await reopened.close(); }
  } finally {
    await lifecycle?.stop();
    await recovery?.close();
    mainDb.close();
    await f.close();
  }
});

test("private ingress and recovery fail closed when the shared guard is occupied", async () => {
  const f = fixture();
  const mainDb = new DatabaseSync(join(f.spoolPath, "..", "main-contention.sqlite"));
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  try {
    const recovery = createPrivateAsyncRecovery({ spool: f.spool, mainDb,
      mainTransactionRunner: async () => { throw new Error("unexpected principal mutation"); },
      policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 2 });
    const held = f.withGlobalLock(async () => { entered(); await gate; });
    await started;
    await assert.rejects(recovery.drain());
    await assert.rejects(f.coordinator.submitSns(sns()));
    release(); await held;
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, 0);
    assert.equal(f.spool.status().uncertain, true);
    await assert.rejects(f.coordinator.submitSns(sns()));
  } finally { release?.(); mainDb.close(); await f.close(); }
});

test('private recovery rejects non-boolean guard results before creating a journal barrier', async () => {
  for (const makeValue of [()=>null, ()=>'held', ()=>({}), ()=>Promise.resolve(false), ()=>Promise.reject(new Error('invalid async guard'))]) {
    const f=fixture({withGlobalLock:async fn=>fn({assertHeld:makeValue})});
    const mainDb=new DatabaseSync(join(f.spoolPath,'..','invalid-guard-main.sqlite'));
    let recovery;
    try {
      recovery=createPrivateAsyncRecovery({spool:f.spool,mainDb,mainTransactionRunner:async()=>{throw new Error('unexpected mutation');},policy:{allowCurrent:true,allowHistorical:false},verifySns:async()=>{},batchSize:1});
      await assert.rejects(recovery.drain());
      assert.equal(f.external.prepare('SELECT count(*) n FROM log').get().n,0);
      const read=new DatabaseSync(f.spoolPath,{readOnly:true});
      try {assert.equal(read.prepare('SELECT count(*) n FROM intake_spool_conflicts').get().n,0);} finally {read.close();}
    } finally {await recovery?.close();mainDb.close();await f.close();}
  }
});

test('bound recovery rejects an unrecognized main runner before creating its spool barrier', async () => {
  const f = fixture();
  const mainDb = new DatabaseSync(join(f.spoolPath, '..', 'invalid-main-runner.sqlite'));
  let recovery, calls = 0;
  try {
    recovery = createBoundPrivateAsyncRecovery({ spool: f.spool, mainDb, getMainRunner: () => { calls++; return async () => {}; },
      policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 1 });
    await assert.rejects(recovery.drain(), /reconciliation/);
    assert.equal(calls, 1);
    assert.equal(f.external.prepare('SELECT count(*) n FROM log').get().n, 0);
    const read = new DatabaseSync(f.spoolPath, { readOnly: true });
    try { assert.equal(read.prepare('SELECT count(*) n FROM intake_spool_conflicts').get().n, 0); }
    finally { read.close(); }
  } finally { await recovery?.close(); mainDb.close(); await f.close(); }
});

test('bound recovery rejects a main executor from a different installation before creating its spool barrier', async () => {
  const f = fixture();
  const mainDb = new DatabaseSync(join(f.spoolPath, '..', 'wrong-installation.sqlite'));
  const authority = { async reserve() {}, async confirm() {}, async observe() {} };
  const mainExecutor = createAsyncCommitExecutor({ db: mainDb, authority, assertFence: () => true,
    installationId: 'different-installation', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p',
    integrityKey: Buffer.alloc(32, 9), genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) },
    maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true });
  let recovery;
  try {
    recovery = createBoundPrivateAsyncRecovery({ spool: f.spool, mainDb, getMainRunner: () => mainExecutor.run,
      policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 1 });
    await assert.rejects(recovery.drain(), /reconciliation/);
    assert.equal(f.external.prepare('SELECT count(*) n FROM log').get().n, 0);
    const read = new DatabaseSync(f.spoolPath, { readOnly: true });
    try { assert.equal(read.prepare('SELECT count(*) n FROM intake_spool_conflicts').get().n, 0); }
    finally { read.close(); }
  } finally { await recovery?.close(); mainExecutor.close(); mainDb.close(); await f.close(); }
});

test('bound recovery rejects stale generation, stale epoch and shared authority store before any barrier', async () => {
  for (const identity of [
    { storeId: 'main', generationId: 'old', epochId: 'e' },
    { storeId: 'main', generationId: 'g', epochId: 'old' },
    { storeId: 's', generationId: 'g', epochId: 'e' },
  ]) {
    const f = fixture();
    const mainDb = new DatabaseSync(join(f.spoolPath, '..', 'wrong-generation-main.sqlite'));
    const authority = { async reserve() {}, async confirm() {}, async observe() {} };
    const executor = createAsyncCommitExecutor({ db: mainDb, authority, assertFence: () => true,
      installationId: 'i', ...identity, policyVersion: 'p', integrityKey: Buffer.alloc(32, 9),
      genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) },
      maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true });
    let recovery;
    try {
      recovery = createBoundPrivateAsyncRecovery({ spool: f.spool, mainDb, getMainRunner: () => executor.run,
        policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 1 });
      await assert.rejects(recovery.drain(), /reconciliation/);
      assert.equal(f.external.prepare('SELECT count(*) n FROM log').get().n, 0);
      const read = new DatabaseSync(f.spoolPath, { readOnly: true });
      try { assert.equal(read.prepare('SELECT count(*) n FROM intake_spool_conflicts').get().n, 0); }
      finally { read.close(); }
    } finally { await recovery?.close(); executor.close(); mainDb.close(); await f.close(); }
  }
});

test('bound recovery rejects missing provenance schema before creating its spool barrier', async () => {
  const f = fixture();
  const mainDb = new DatabaseSync(join(f.spoolPath, '..', 'missing-provenance.sqlite'));
  const authority = { async reserve() {}, async confirm() {}, async observe() {} };
  const mainExecutor = createAsyncCommitExecutor({ db: mainDb, authority, assertFence: () => true,
    installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p',
    integrityKey: Buffer.alloc(32, 9), genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) },
    maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true });
  let recovery;
  try {
    recovery = createBoundPrivateAsyncRecovery({ spool: f.spool, mainDb, getMainRunner: () => mainExecutor.run,
      policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 1, candidateProvenance: true });
    await assert.rejects(recovery.drain(), /reconciliation/);
    assert.equal(f.external.prepare('SELECT count(*) n FROM log').get().n, 0);
    const read = new DatabaseSync(f.spoolPath, { readOnly: true });
    try { assert.equal(read.prepare('SELECT count(*) n FROM intake_spool_conflicts').get().n, 0); }
    finally { read.close(); }
  } finally { await recovery?.close(); mainExecutor.close(); mainDb.close(); await f.close(); }
});

test('private ingress rejects an accidentally asynchronous failing guard before any journal write', async () => {
  const f=fixture({withGlobalLock:async fn=>fn({assertHeld:()=>Promise.reject(new Error('invalid async guard'))})});
  try {
    await assert.rejects(f.coordinator.submitSns(sns()));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.external.prepare('SELECT count(*) n FROM log').get().n,0);
    assert.equal(f.spool.status().uncertain,true);
  } finally {await f.close();}
});

test("nonce or intent confirmation failure never produces acceptance", async () => {
  for (const phase of ["nonce", "intent"]) {
    const f = fixture();
    try {
      f.fail(phase);
      await assert.rejects(f.coordinator.submitUnsubscribe("fixture-secret-token"));
      assert.equal(f.external.prepare("SELECT state FROM state").get().state, "PREPARED");
      await f.coordinator.close();
      const read = new DatabaseSync(f.spoolPath, { readOnly: true });
      try {
        assert.equal(read.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, phase === "intent" ? 1 : 0);
        assert.equal(Buffer.from(read.prepare("SELECT counter FROM intake_nonce_epochs").get().counter).readBigUInt64BE(), 1n);
      } finally { read.close(); }
    } finally { await f.close(); }
  }
});

test("SNS verifier receives an immutable copy and close blocks delayed verification", async () => {
  let release;
  let inspected;
  const wait = new Promise((resolve) => { release = resolve; });
  const f = fixture({ verifySns: async (copy) => { inspected = copy; await wait; } });
  try {
    const input = sns();
    const request = f.coordinator.submitSns(input);
    input.Message = "changed";
    input.MessageId = "changed";
    await f.coordinator.close();
    release();
    await assert.rejects(request, /unavailable/);
    assert.equal(inspected.Message, '{"fixture":"sensitive"}');
    assert.equal(inspected.MessageId, "fixture-message");
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, 0);
  } finally { await f.close(); }
});

test("close while a confirmation is pending never reports an internal success", async () => {
  const f = fixture();
  try {
    f.wait("nonce");
    const pending = f.coordinator.submitUnsubscribe("fixture-secret-token");
    const observed = pending.then((value) => ({ value }), (error) => ({ error }));
    for (let i = 0; i < 1000 && !f.external.prepare("SELECT 1 FROM log WHERE phase='nonce'").get(); i++) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(f.external.prepare("SELECT 1 FROM log WHERE phase='nonce'").get());
    const closing = f.coordinator.close();
    f.release();
    const result = await observed;
    assert.ok(result.error);
    await closing;
  } finally { await f.close(); }
});

test("direct persistence cannot borrow an active or lost global guard", async () => {
  const f = fixture();
  try {
    const attempt = { kind: "unsubscribe", deliveryFields: ["bypass"], verifiedDigest: Buffer.alloc(32), plaintext: Buffer.from("fixture") };
    await assert.rejects(f.spool.persist(attempt, { assertHeld: () => true }));
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, 0);
    f.wait("nonce");
    const pending = f.coordinator.submitUnsubscribe("fixture-secret-token");
    for (let i = 0; i < 1000 && !f.external.prepare("SELECT 1 FROM log WHERE phase='nonce'").get(); i++) await new Promise((resolve) => setImmediate(resolve));
    const before = f.external.prepare("SELECT COUNT(*) n FROM log").get().n;
    await assert.rejects(f.spool.persist(attempt, () => true));
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, before);
    f.release();
    assert.equal((await pending).status, "persisted");
    await assert.rejects(f.spool.persist(attempt, { assertHeld: () => true }));
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, 4);
  } finally { await f.close(); }
});

test("real SNS signatures v1/v2 gate the same private journalled spool", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "posta-async-sns-cert-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=sns.amazonaws.com"], { stdio: "ignore" });
    const key = readFileSync(join(dir, "key.pem"));
    const cert = readFileSync(join(dir, "cert.pem"));
    const verifySns = createSnsVerifier({ topicArn: sns().TopicArn, region: "us-east-2", fetchCertificate: async () => new Response(cert) });
    const f = fixture({ verifySns });
    try {
      for (const version of ["1", "2"]) {
        const input = { ...sns(), MessageId: `fixture-${version}`, SignatureVersion: version, Subject: "" };
        input.Signature = sign(version === "2" ? "RSA-SHA256" : "RSA-SHA1", Buffer.from(snsStringToSign(input)), key).toString("base64");
        assert.equal((await f.coordinator.submitSns(input)).status, "persisted");
        await assert.rejects(f.coordinator.submitSns({ ...input, Message: "tampered" }));
      }
      assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log WHERE state='CONFIRMED'").get().n, 8);
    } finally { await f.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("DLQ bridge verifies RSA before journalled persistence and never permits delete", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "posta-dlq-cert-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=sns.amazonaws.com"], { stdio: "ignore" });
    const key = readFileSync(join(dir, "key.pem")), cert = readFileSync(join(dir, "cert.pem"));
    const verifySns = createSnsVerifier({ topicArn: sns().TopicArn, region: "us-east-2", fetchCertificate: async () => new Response(cert) });
    const f = fixture({ verifySns });
    try {
      const ingress = createExperimentalSnsDlqIngress({ topicArn: sns().TopicArn, region: "us-east-2", coordinator: f.coordinator, fetchCertificate: async () => new Response(cert) });
      const envelope = { ...sns(), SignatureVersion: "2", UnsubscribeURL: "synthetic-unsigned-extra" };
      envelope.Signature = sign("RSA-SHA256", Buffer.from(snsStringToSign(envelope)), key).toString("base64");
      const body = Buffer.from(JSON.stringify(envelope));
      const receives = [];
      const queue = { account: '620444453976', region: 'us-east-2', name: 'synthetic-queue', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:620444453976:key/11111111-2222-3333-4444-555555555555' };
      const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
        if (command instanceof GetQueueAttributesCommand) return { $metadata: { httpStatusCode: 200 }, Attributes: { QueueArn: `arn:aws:sqs:${queue.region}:${queue.account}:${queue.name}`, CreatedTimestamp: queue.createdTimestamp, MessageRetentionPeriod: queue.retentionSeconds, KmsMasterKeyId: queue.kmsKeyArn } };
        assert.ok(command instanceof ReceiveMessageCommand);
        receives.push(command.input);
        return { $metadata: { httpStatusCode: 200 }, Messages: [{ Body: body.toString('utf8'), ReceiptHandle: 'secret-fixture-handle' }] };
      } };
      const receiver = createExperimentalInspectedSqsReceiver({ client, anchor: queue, timeoutMs: 500 });
      const poller = createExperimentalSqsDlqPoller({ receive: receiver.receive, ingress });
      assert.deepEqual(await poller.pollOnce(), { status: "persisted", clean: false, deletePermitted: false });
      assert.deepEqual(await poller.pollOnce(), { status: "duplicate", clean: false, deletePermitted: false });
      assert.equal(receives.length, 2);
      assert.ok(receives.every(item => item.MaxNumberOfMessages === 1 && item.WaitTimeSeconds === 0 && item.VisibilityTimeout === 30));
      assert.equal(Object.hasOwn(poller, 'delete'), false);
      const before = f.external.prepare("SELECT COUNT(*) n FROM log").get().n;
      await assert.rejects(ingress.submitBody(Buffer.from(JSON.stringify({ ...envelope, Message: "tampered" }))));
      await assert.rejects(ingress.submitBody(Buffer.from('{"Type":"Notification","Type":"Notification"}')));
      assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, before);
    } finally { await f.close(); }
    const failing = fixture({ verifySns });
    try {
      failing.fail("intent");
      const ingress = createExperimentalSnsDlqIngress({ topicArn: sns().TopicArn, region: "us-east-2", coordinator: failing.coordinator, fetchCertificate: async () => new Response(cert) });
      const input = { ...sns(), SignatureVersion: "2" };
      input.Signature = sign("RSA-SHA256", Buffer.from(snsStringToSign(input)), key).toString("base64");
      await assert.rejects(ingress.submitBody(Buffer.from(JSON.stringify(input))), /reconciliation/);
      assert.equal(failing.spool.status().clean, false);
    } finally { await failing.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SDK SQS integration persists signed events only after both queue inspections", async (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "posta-dlq-sdk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=sns.amazonaws.com"], { stdio: "ignore" });
  const key = readFileSync(join(dir, "key.pem")), cert = readFileSync(join(dir, "cert.pem"));
  const verifySns = createSnsVerifier({ topicArn: sns().TopicArn, region: "us-east-2", fetchCertificate: async () => new Response(cert) });
  const f = fixture({ verifySns });
  t.after(() => f.close());
  const queue = { account: '620444453976', region: 'us-east-2', name: 'synthetic-queue', createdTimestamp: '1700000000', retentionSeconds: '3600', kmsKeyArn: 'arn:aws:kms:us-east-2:620444453976:key/11111111-2222-3333-4444-555555555555' };
  const envelope = { ...sns(), SignatureVersion: '2' };
  envelope.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(envelope)), key).toString('base64');
  const body = JSON.stringify(envelope);
  let inspections = 0, driftAt = 0;
  const actions = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const action = request.headers['x-amz-target'];
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    actions.push(action);
    response.setHeader('content-type', 'application/x-amz-json-1.0');
    if (action === 'AmazonSQS.GetQueueAttributes') {
      inspections++;
      if (input.AttributeNames.includes('FifoQueue')) { response.statusCode = 400; response.end(JSON.stringify({ __type: 'InvalidAttributeName', message: 'Unknown Attribute FifoQueue' })); return; }
      response.end(JSON.stringify({ Attributes: { QueueArn: `arn:aws:sqs:${queue.region}:${queue.account}:${queue.name}`, CreatedTimestamp: queue.createdTimestamp, MessageRetentionPeriod: queue.retentionSeconds, KmsMasterKeyId: inspections === driftAt ? 'changed' : queue.kmsKeyArn } }));
    } else if (action === 'AmazonSQS.ReceiveMessage') {
      response.end(JSON.stringify({ Messages: [{ Body: body, MD5OfBody: createHash('md5').update(body).digest('hex'), MessageId: 'fixture', ReceiptHandle: 'private' }] }));
    } else { response.statusCode = 400; response.end('{}'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = new SQSClient({ region: queue.region, endpoint: `http://127.0.0.1:${server.address().port}`, useQueueUrlAsEndpoint: false, credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' }, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy });
  t.after(() => client.destroy());
  const receiver = createExperimentalInspectedSqsReceiver({ client, anchor: queue, timeoutMs: 1000 });
  const ingress = createExperimentalSnsDlqIngress({ topicArn: sns().TopicArn, region: queue.region, coordinator: f.coordinator, fetchCertificate: async () => new Response(cert) });
  const poller = createExperimentalSqsDlqPoller({ receive: receiver.receive, ingress });
  assert.deepEqual(await poller.pollOnce(), { status: 'persisted', clean: false, deletePermitted: false });
  assert.deepEqual(await poller.pollOnce(), { status: 'duplicate', clean: false, deletePermitted: false });
  const before = f.external.prepare('SELECT COUNT(*) n FROM log').get().n;
  driftAt = inspections + 2;
  await assert.rejects(poller.pollOnce(), /reconciliation/);
  assert.equal(f.external.prepare('SELECT COUNT(*) n FROM log').get().n, before);
  assert.equal(receiver.status().poisoned, true);
  assert.deepEqual(actions.slice(-3), ['AmazonSQS.GetQueueAttributes', 'AmazonSQS.ReceiveMessage', 'AmazonSQS.GetQueueAttributes']);
  assert.equal(actions.includes('AmazonSQS.DeleteMessage'), false);
});

test("early lock release or callback retention never produces a success", async () => {
  let retained;
  const coordinator = createAsyncIntakeCoordinator({
    spool: { persist: async () => ({ status: "persisted", clean: false, httpAcknowledgementPermitted: false }), close: async () => {} },
    withGlobalLock(callback) { retained = callback; return undefined; },
    resolveToken: () => ({ deliveryId: "x", reference: Buffer.from("fixture") }),
    verifySns: async () => {},
  });
  try {
    await assert.rejects(coordinator.submitUnsubscribe("token"));
    assert.throws(() => retained({ assertHeld: () => true }), /unavailable/);
    assert.deepEqual(coordinator.status(), { clean: false, httpAcknowledgementPermitted: false });
  } finally { await coordinator.close(); }
});

test("experimental HTTP awaits the journalled async coordinator but never returns 2xx", async () => {
  const f = fixture();
  const server = createExperimentalIntakeServer({ headersTimeoutMs: 1000, bodyTimeoutMs: 1000, coordinator: f.coordinator });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const click = await fetch(`${base}/u/fixture-secret-token/one-click`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
    assert.equal(click.status, 503);
    assert.equal((await click.text()).includes("fixture-secret-token"), false);
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log WHERE state='CONFIRMED'").get().n, 4);
    const event = await fetch(`${base}/webhooks/ses`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(sns()) });
    assert.equal(event.status, 503);
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log WHERE state='CONFIRMED'").get().n, 8);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await f.close();
  }
});

for (const scenario of ['normal', 'quarantine', 'broken-lock', 'close', 'production-transition', 'lambda-transition', 'production-after-lock', 'lambda-after-lock', 'live', 'main-unknown', 'early-sns', 'verifier-offline', 'ordered-live', 'ordered-recovered', 'ordered-deferred', 'ordered-deferred-lost']) test(`HTTP ingress and journalled replay ${scenario}`, async () => {
  const malformedFirst = scenario === 'quarantine';
  const deferredOrdered = scenario.startsWith('ordered-deferred');
  const reference = { version: 2, installationId: "i", tenantId: "t", jobId: "j", contactId: "c", email: "person@example.invalid", subscriptionEpochId: "epoch", purposeId: "purpose", consentSnapshot: [{ epochId: "epoch", purposeId: "purpose", active: true }] };
  let spoolNow = Date.parse("2026-11-05T12:00:00Z");
  const f = fixture({ ordered:scenario.startsWith('ordered-'), spoolClock: { now: () => new Date(spoolNow) }, resolveToken: token => {
    if (token === "invalid-reference") return { deliveryId: "bad-delivery", reference: Buffer.from('{}') };
    if (token !== "fixture-secret-token") throw Error("unknown token");
    return { deliveryId: "delivery", reference: Buffer.from(JSON.stringify(reference)) };
  } });
  const server = createExperimentalIntakeServer({ headersTimeoutMs: 5000, bodyTimeoutMs: 5000, coordinator: f.coordinator });
  let spoolDb, mainDb, mainExecutor, spoolExecutor, mainDynamoClient, mainDynamo;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" };
    if (malformedFirst) {
      assert.equal((await fetch(`${base}/u/invalid-reference/one-click`, request)).status, 503);
      spoolNow += 1000;
    }
    const event = { ...sns(), MessageId: "event-1", Message: JSON.stringify({ eventType: "Complaint", mail: { messageId: "provider" }, complaint: { complainedRecipients: [{ emailAddress: "person@example.invalid" }] } }) };
    if (!['early-sns', 'verifier-offline'].includes(scenario) && !deferredOrdered) assert.equal((await fetch(`${base}/u/fixture-secret-token/one-click`, request)).status, 503);
    assert.equal((await fetch(`${base}/webhooks/ses`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(event) })).status, 503);
    if (['early-sns', 'verifier-offline'].includes(scenario) || deferredOrdered) { if (!deferredOrdered) spoolNow += 1000; assert.equal((await fetch(`${base}/u/fixture-secret-token/one-click`, request)).status, 503); }
    if (!['live', 'main-unknown','ordered-live','ordered-recovered'].includes(scenario) && !deferredOrdered) await f.coordinator.close();
    spoolDb = new DatabaseSync(f.spoolPath);
    mainDb = new DatabaseSync(join(f.spoolPath, "..", "main.sqlite"));
    mainDb.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,email TEXT,status TEXT,mode TEXT,provider_id TEXT);
      CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER);
      CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,PRIMARY KEY(tenant,email));
      CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,current INTEGER,PRIMARY KEY(tenant,contact,epoch_id,purpose_id));
      CREATE TABLE intake_replay_effects(installation TEXT,tenant TEXT,epoch_id TEXT,purpose_id TEXT,PRIMARY KEY(installation,tenant,epoch_id,purpose_id));
      CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT,PRIMARY KEY(installation,intent_id));
      CREATE TABLE job_feedback(job TEXT PRIMARY KEY,status TEXT,created TEXT);
      CREATE TABLE provider_events(id TEXT PRIMARY KEY,provider_id TEXT,type TEXT,created TEXT);
      CREATE TABLE sns_event_identities(topic_arn TEXT,message_id TEXT,digest_version INTEGER,digest BLOB,mapping_digest BLOB,PRIMARY KEY(topic_arn,message_id));
      INSERT INTO jobs VALUES('j','t','c','person@example.invalid','queued','ses','provider');
      INSERT INTO contacts VALUES('c','t','person@example.invalid','subscribed',1);
      INSERT INTO intake_subscription_epochs VALUES('t','c','epoch','purpose',1);`);
    if (scenario === 'early-sns' || deferredOrdered) mainDb.exec("UPDATE jobs SET provider_id=NULL WHERE id='j'");
    if (deferredOrdered) mainDb.exec("ALTER TABLE jobs ADD COLUMN error TEXT; UPDATE jobs SET status='processing' WHERE id='j'; CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE maintenance_operations(operation_id TEXT PRIMARY KEY,lease_key TEXT,installation_id TEXT,kind TEXT,state TEXT); CREATE TABLE maintenance_send_attempts(attempt_id TEXT PRIMARY KEY,operation_id TEXT,tenant_id TEXT,job_id TEXT,channel TEXT,state TEXT,finished_at TEXT,provider_id TEXT); INSERT INTO maintenance_operations VALUES('op','lease','i','worker','open'); INSERT INTO meta VALUES('lease','worker'); INSERT INTO maintenance_send_attempts VALUES('attempt','op','t','j','worker','prepared',NULL,NULL)");
    mainDb.exec(FRESHNESS_JOURNAL_SCHEMA.head); mainDb.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    mainDb.exec("CREATE TABLE intake_job_consent(job TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,created TEXT); CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT); INSERT INTO intake_job_consent VALUES('j','t','c','epoch','purpose','fixture')");
    const mainIdentity = { ...f.identity, storeId: "main" };
    const common = { integrityKey: f.integrityKey, assertFence: () => {}, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 };
    mainDb.exec("BEGIN");
    const mainSnapshot = computeMainCommitment({ db: mainDb, ...mainIdentity, ...common });
    mainDb.exec("ROLLBACK");
    const mainGenesis = { position: "0", version: "0", commitment: "b".repeat(64), snapshot: mainSnapshot.commitment };
    mainDb.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(mainGenesis.position, mainGenesis.version, mainGenesis.commitment, mainGenesis.snapshot);
    const mainState = { state: "CONFIRMED", version: "0", position: "0", commitment: mainGenesis.commitment };
    const mainAuthority = {
      async reserve(r) { if (mainState.state !== "CONFIRMED" || mainState.version !== r.expectedVersion || mainState.position !== r.previousPosition || mainState.commitment !== r.previousCommitment) return { transport: "UNKNOWN" }; Object.assign(mainState, { state: "PREPARED", operationId: r.operationId }); return { transport: "RESPONSE_RECEIVED" }; },
      async confirm(r) { if (mainState.state !== "PREPARED" || mainState.operationId !== r.operationId || scenario === 'main-unknown') return { transport: "UNKNOWN" }; Object.assign(mainState, { state: "CONFIRMED", version: (BigInt(r.expectedVersion) + 2n).toString(), position: r.position, commitment: r.nextCommitment }); return { transport: "RESPONSE_RECEIVED" }; },
      async observe(r) { return { transport: "RESPONSE_RECEIVED", remoteState: mainState.state === "PREPARED" && mainState.operationId === r.operationId ? "PREPARED" : mainState.state === "CONFIRMED" && mainState.commitment === r.nextCommitment ? "CONFIRMED" : "UNCERTAIN" }; },
    };
    if (deferredOrdered) {
      mainDynamo = dynamoFixture(mainGenesis, 'main');
      mainDynamoClient = createFreshnessDynamoClientCore({ client: mainDynamo, identity: { table: 'posta-fixture', installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e' }, timeoutMs: 1000 });
    }
    mainExecutor = createAsyncCommitExecutor({ db: mainDb, ...mainIdentity, ...common, authority: mainDynamoClient || mainAuthority, genesis: mainGenesis, resourceKind: "main" });
    if (['live', 'main-unknown','ordered-live','ordered-recovered'].includes(scenario) || deferredOrdered) {
      const runner = createPrivateAsyncRecovery({ spool: f.spool, mainDb, mainTransactionRunner: deferredOrdered ? (...args) => mainExecutor.run(...args) : mainExecutor.run,
        policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: scenario.startsWith('ordered-') ? 1 : 2 });
      if (scenario === 'ordered-recovered') {
        const operations = [];
        const confirmed = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
        const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async input => { operations.push([name, input?.kind]); return confirmed; }]));
        let firstPoll;
        const received = new Promise(resolve => { firstPoll = resolve; });
        const poller = { async pollOnce() {
          assert.equal(mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 2);
          assert.equal(mainDb.prepare('SELECT status FROM contacts').get().status, 'unsubscribed');
          assert.equal(spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_intents WHERE state='applied'").get().n, 2);
          operations.push(['receive']); firstPoll();
          return { status: 'empty', clean: false, deletePermitted: false };
        }, async closeAndWait() { return { closed: true, uncertain: false, clean: false, deletePermitted: false }; } };
        const reader = createExperimentalMediatedDlqPoller({ mediator, poller, recovery: runner });
        const lifecycle = createExperimentalRecoveredIntakeRunner({ reader, coordinator: f.coordinator, onFailure() {}, idleDelayMs: 10000, maxRecoveryPasses: 3 });
        try {
          await lifecycle.start(); await received;
          assert.equal(operations.filter(([name, kind]) => name === 'dlqBegin' && kind === 'recovery').length, 2);
          assert.equal(operations.at(-1)[0], 'receive');
        } finally { await lifecycle.stop(); }
        assert.equal(runner.status().closed, true);
        return;
      }
      if (scenario === 'main-unknown') {
        await assert.rejects(runner.drain(), /reconciliation/);
        assert.equal(mainState.state, 'PREPARED');
        assert.equal(mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 1);
        assert.equal(spoolDb.prepare('SELECT COUNT(*) n FROM intake_spool_conflicts').get().n, 1);
        await f.coordinator.close();
        const before = f.external.prepare('SELECT COUNT(*) n FROM log').get().n;
        const reopenedSpool = createPrivateAsyncSpool(f.spoolOptions);
        const reopened = createAsyncIntakeCoordinator({ spool: reopenedSpool, withGlobalLock: f.withGlobalLock,
          resolveToken: () => { throw new Error('unexpected token'); }, verifySns: async () => {} });
        try {
          await assert.rejects(reopened.submitSns({ ...sns(), MessageId: 'later-event' }));
          assert.equal(f.external.prepare('SELECT COUNT(*) n FROM log').get().n, before);
          assert.equal(mainState.state, 'PREPARED');
        } finally { await reopened.close(); }
        return;
      }
      let result = await runner.drain();
      if (deferredOrdered) {
        assert.deepEqual(result,{ examined:1,applied:0,quarantined:0,deferred:1,deferredReason:'provider_mapping_unavailable',clean:false,httpAcknowledgementPermitted:false });
        assert.deepEqual(spoolDb.prepare('SELECT i.kind FROM intake_candidate_receipt_order o JOIN intake_spool_intents i ON i.id=o.intent_id ORDER BY o.sequence').all().map(row=>row.kind),['sns','unsubscribe']);
        assert.equal(mainDb.prepare('SELECT status FROM contacts').get().status,'subscribed');
        const gate = bindPrivateIntakeSendFence(f.spool, f.scope, f.withGlobalLock);
        let sends = 0;
        await assert.rejects(gate.withSendFence(() => { sends++; }, "t"));
        assert.equal(sends, 0);
        const oldSend=process.env.SEND_ENABLED, oldTest=process.env.TEST_SEND_ENABLED;
        try {
          process.env.SEND_ENABLED='false'; process.env.TEST_SEND_ENABLED='false';
          if (scenario === 'ordered-deferred-lost') mainDynamo.loseResponseAfter('confirm');
          const complete = () => f.withGlobalLock(async capability=>{
            assert.equal(capability.assertHeld(),true);
            const value=await mainExecutor.rehearseAcceptedProvider({tenantId:'t',jobId:'j',attemptId:'attempt',providerId:'provider'});
            assert.equal(capability.assertHeld(),true);
            return value;
          });
          if (scenario === 'ordered-deferred-lost') {
            await assert.rejects(complete(), /uncertain/);
            assert.equal(mainDb.prepare("SELECT COUNT(*) n FROM posta_freshness_log WHERE operation_type='provider-completion'").get().n, 1);
            assert.equal(mainDb.prepare("SELECT status FROM jobs WHERE id='j'").get().status, 'accepted');
            mainExecutor.close(); mainDynamoClient.close();
            const identity = { table: 'posta-fixture', installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e' };
            mainDynamoClient = createFreshnessDynamoClientCore({ client: mainDynamo, identity, timeoutMs: 1000 });
            mainExecutor = createAsyncCommitExecutor({ db: mainDb, ...mainIdentity, ...common, authority: mainDynamoClient, genesis: mainGenesis, resourceKind: 'main' });
            const recovered = await f.withGlobalLock(() => mainExecutor.reconcileCommitted());
            assert.equal(recovered.reconciled, true); assert.equal(recovered.httpAcknowledgementPermitted, false);
            mainExecutor.close(); mainDynamoClient.close();
            mainDynamoClient = createFreshnessDynamoClientCore({ client: mainDynamo, identity, timeoutMs: 1000 });
            mainExecutor = createAsyncCommitExecutor({ db: mainDb, ...mainIdentity, ...common, authority: mainDynamoClient, genesis: mainGenesis, resourceKind: 'main' });
          } else {
            const completion = await complete();
            assert.equal(completion.confirmed,true); assert.equal(completion.httpAcknowledgementPermitted,false);
          }
          const log = mainDb.prepare("SELECT operation_id,operation_type FROM posta_freshness_log ORDER BY CAST(position AS INTEGER)").all();
          assert.equal(log.at(-1).operation_type, 'provider-completion');
          assert.equal(mainDynamo.read(`OP#${log.at(-1).operation_id}`).state.S, 'CONFIRMED');
        } finally {
          if(oldSend===undefined) delete process.env.SEND_ENABLED; else process.env.SEND_ENABLED=oldSend;
          if(oldTest===undefined) delete process.env.TEST_SEND_ENABLED; else process.env.TEST_SEND_ENABLED=oldTest;
        }
        result=await runner.drain();
        assert.deepEqual(result,{examined:1,applied:1,quarantined:0,remaining:true,clean:false,httpAcknowledgementPermitted:false});
        assert.deepEqual(spoolDb.prepare('SELECT i.kind,i.state FROM intake_candidate_receipt_order o JOIN intake_spool_intents i ON i.id=o.intent_id ORDER BY o.sequence').all().map(row=>[row.kind,row.state]),[['sns','applied'],['unsubscribe','pending']]);
        await assert.rejects(gate.withSendFence(() => { sends++; }, "t"));
        assert.equal(sends, 0);

        result=await runner.drain();
        assert.deepEqual(result,{examined:1,applied:1,quarantined:0,remaining:false,clean:false,httpAcknowledgementPermitted:false});
        assert.deepEqual(spoolDb.prepare('SELECT i.kind,i.state FROM intake_candidate_receipt_order o JOIN intake_spool_intents i ON i.id=o.intent_id ORDER BY o.sequence').all().map(row=>[row.kind,row.state]),[['sns','applied'],['unsubscribe','applied']]);
        assert.equal(await gate.withSendFence(() => "reconciled", "t"), "reconciled");

        assert.equal(mainDb.prepare('SELECT status FROM contacts').get().status,'unsubscribed');
        assert.equal(mainDb.prepare('SELECT count(*) n FROM intake_replay_applied').get().n,2);
        await f.coordinator.close();
        return;
      }
      if (scenario === 'ordered-live') {
        assert.deepEqual(result,{examined:1,applied:1,quarantined:0,remaining:true,clean:false,httpAcknowledgementPermitted:false});
        assert.deepEqual(spoolDb.prepare('SELECT i.kind,i.state FROM intake_candidate_receipt_order o JOIN intake_spool_intents i ON i.id=o.intent_id ORDER BY o.sequence').all().map(row=>[row.kind,row.state]),[['unsubscribe','applied'],['sns','pending']]);
        result=await runner.drain();
        assert.deepEqual(result,{examined:1,applied:1,quarantined:0,remaining:false,clean:false,httpAcknowledgementPermitted:false});
      } else assert.deepEqual(result, { examined: 2, applied: 2, quarantined: 0, remaining: false, clean: false, httpAcknowledgementPermitted: false });
      assert.equal(mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 2);
      assert.equal(mainDb.prepare("SELECT status FROM contacts").get().status, 'unsubscribed');
      assert.equal(spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_intents WHERE state='applied'").get().n, 2);
      assert.equal((await fetch(`${base}/u/fixture-secret-token/one-click`, request)).status, 503);
      await f.coordinator.close();
      assert.equal(runner.status().closed, true);
      return;
    }
    spoolExecutor = createAsyncCommitExecutor({ db: spoolDb, ...f.identity, ...common, authority: f.authority, genesis: f.genesis });
    const clock = { now: () => new Date("2026-11-05T12:00:00Z") };
    const spoolStore = createSpoolStore({ db: spoolDb, installationId: "i", tenantId: "t", generationId: "g", policyVersion: "p", maxRecords: 20, maxPayloadBytes: 262144, clock, keyProvider: f.keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock: (_id, fn) => fn(), schemaMode: "managed" });
    let held = false;
    const withAsyncIdentityLock = async (_id, fn) => { if (held) throw Error("busy"); held = true; try { return await fn({ assertHeld: () => held }); } finally { held = false; } };
    const replayOptions = { spoolDb, mainDb, spoolStore, installationId: "i", tenantId: "t", policyVersion: "p", clock, withIdentityLock: (_id, fn) => fn(), withAsyncIdentityLock, withGlobalLock: f.withGlobalLock, mainTransactionRunner: mainExecutor.run, spoolTransactionRunner: spoolExecutor.run };
    const unsubscribe = createUnsubscribeReplay({ ...replayOptions, policy: { allowCurrent: true, allowHistorical: false } });
    const snsReplay = createSnsReplay({ ...replayOptions, verifySns: async () => {} });
    const rows = spoolDb.prepare("SELECT id,kind FROM intake_spool_intents ORDER BY kind").all();
    assert.equal(rows.length, malformedFirst ? 3 : 2);
    if (['production-after-lock', 'lambda-after-lock'].includes(scenario)) {
      const envName = scenario === 'lambda-after-lock' ? 'AWS_LAMBDA_FUNCTION_NAME' : 'NODE_ENV';
      const disallowed = scenario === 'lambda-after-lock' ? 'synthetic-lambda' : 'production';
      const previous = process.env[envName];
      let callbackCompleted = false;
      const runner = createAsyncRecoveryRunner({ ...replayOptions, policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 2,
        withGlobalLock: async fn => { const result = await f.withGlobalLock(fn); callbackCompleted = true; process.env[envName] = disallowed; return result; } });
      try {
        await assert.rejects(runner.drain(), /reconciliation/);
        assert.equal(callbackCompleted, true);
        assert.equal(runner.status().poisoned, true);
        // Both commits happened before context changed: never infer rollback.
        assert.equal(mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 2);
      } finally {
        if (previous === undefined) delete process.env[envName]; else process.env[envName] = previous;
        await runner.close();
      }
      return;
    }
    if (['production-transition', 'lambda-transition'].includes(scenario)) {
      const envName = scenario === 'lambda-transition' ? 'AWS_LAMBDA_FUNCTION_NAME' : 'NODE_ENV';
      const disallowed = scenario === 'lambda-transition' ? 'synthetic-lambda' : 'production';
      const previous = process.env[envName];
      let entered = 0;
      const runner = createAsyncRecoveryRunner({ ...replayOptions, policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 2,
        withGlobalLock: async fn => { entered++; return f.withGlobalLock(fn); } });
      try {
        process.env[envName] = disallowed;
        const inaccessible = new Proxy({}, { get() { throw new Error('options unexpectedly read'); } });
        assert.throws(() => createAsyncRecoveryRunner(inaccessible), /async recovery unavailable/);
        await assert.rejects(runner.drain(), /unavailable/);
        assert.equal(entered, 0);
        if (previous === undefined) delete process.env[envName]; else process.env[envName] = previous;
        const changesDuringLock = createAsyncRecoveryRunner({ ...replayOptions, policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 2,
          withGlobalLock: async fn => f.withGlobalLock(async capability => { process.env[envName] = disallowed; return fn(capability); }) });
        await assert.rejects(changesDuringLock.drain(), /reconciliation/);
        assert.equal(changesDuringLock.status().poisoned, true);
        await changesDuringLock.close();
        if (previous === undefined) delete process.env[envName]; else process.env[envName] = previous;
        let signalEntered, signalRelease;
        const enteredIdentity = new Promise(resolve => { signalEntered = resolve; });
        const releaseIdentity = new Promise(resolve => { signalRelease = resolve; });
        const changesDuringWait = createAsyncRecoveryRunner({ ...replayOptions, policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 2,
          withAsyncIdentityLock: async (id, fn) => { signalEntered(); await releaseIdentity; return withAsyncIdentityLock(id, fn); } });
        const pending = changesDuringWait.drain();
        await enteredIdentity;
        process.env[envName] = disallowed;
        signalRelease();
        await assert.rejects(pending, /reconciliation/);
        assert.equal(changesDuringWait.status().poisoned, true);
        await changesDuringWait.close();
        assert.equal(mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
        assert.equal(spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_intents WHERE state='pending'").get().n, 2);
      } finally {
        if (previous === undefined) delete process.env[envName]; else process.env[envName] = previous;
        await runner.close();
      }
      return;
    }
    if (['early-sns', 'verifier-offline'].includes(scenario)) {
      const verifySns = scenario === 'verifier-offline' ? async () => { throw new Error('unavailable'); } : async () => {};
      const runner = createAsyncRecoveryRunner({ ...replayOptions, policy: { allowCurrent: true, allowHistorical: false }, verifySns, batchSize: 2 });
      assert.deepEqual(await runner.drain(), { examined: 1, applied: 0, quarantined: 0, deferred: 1, deferredReason: scenario === 'early-sns' ? 'provider_mapping_unavailable' : 'verifier_unavailable', clean: false, httpAcknowledgementPermitted: false });
      // An unchanged deferred head is examined again: a later unsubscribe is
      // not reached by repeated calls, even when the batch has room for it.
      assert.deepEqual(await runner.drain(), { examined: 1, applied: 0, quarantined: 0, deferred: 1, deferredReason: scenario === 'early-sns' ? 'provider_mapping_unavailable' : 'verifier_unavailable', clean: false, httpAcknowledgementPermitted: false });
      assert.equal(spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_intents WHERE state='pending'").get().n, 2);
      assert.equal(mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
      assert.equal(mainDb.prepare("SELECT status FROM contacts WHERE id='c'").get().status, 'subscribed');
      await runner.close();
      return;
    }
    if (malformedFirst) {
      const options = { ...replayOptions, policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 10 };
      const firstRunner = createAsyncRecoveryRunner(options);
      assert.deepEqual(await firstRunner.drain(), { examined: 1, applied: 0, quarantined: 1, clean: false, httpAcknowledgementPermitted: false });
      assert.equal(spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_intents WHERE state='pending'").get().n, 2);
      assert.equal(mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 0);
      await firstRunner.close();
      const restarted = createAsyncRecoveryRunner(options);
      await assert.rejects(restarted.drain(), /reconciliation/);
      assert.equal(spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_intents WHERE state='pending'").get().n, 2);
      await restarted.close();
      return;
    }
    if (scenario === 'broken-lock') {
      let enter, release;
      const entered = new Promise(resolve => { enter = resolve; });
      const resume = new Promise(resolve => { release = resolve; });
      let globalHeld = false;
      const runner = createAsyncRecoveryRunner({ ...replayOptions, policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 2,
        withGlobalLock(callback) { globalHeld = true; callback({ assertHeld: () => globalHeld }); globalHeld = false; },
        withAsyncIdentityLock: async (id, operation) => { enter(); await resume; return withAsyncIdentityLock(id, operation); } });
      const pending = runner.drain();
      await entered;
      await assert.rejects(runner.drain());
      release();
      await assert.rejects(pending, /reconciliation/);
      assert.equal(mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
      assert.equal(spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_intents WHERE state='pending'").get().n, 2);
      assert.equal(runner.status().poisoned, true);
      await runner.close();
      return;
    }
    if (scenario === 'close') {
    let enterLock, releaseLock;
    const entered = new Promise(resolve => { enterLock = resolve; });
    const release = new Promise(resolve => { releaseLock = resolve; });
    const closingRunner = createAsyncRecoveryRunner({ ...replayOptions, policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 1,
      withAsyncIdentityLock: async (id, operation) => { enterLock(); await release; return withAsyncIdentityLock(id, operation); } });
    const pending = closingRunner.drain();
    await entered;
    // Ingress and replay must contend for the same global guard while replay
    // is inside its asynchronous identity-protected operation.
    await assert.rejects(f.withGlobalLock(async () => {}), /busy/);
    await assert.rejects(closingRunner.drain());
    const closing = closingRunner.close();
    releaseLock();
    await assert.rejects(pending);
    await closing;
    assert.equal(closingRunner.status().poisoned, true);
    assert.equal(mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
    assert.equal(spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_intents WHERE state='pending'").get().n, 2);
    return;
    }
    const runner = createAsyncRecoveryRunner({ ...replayOptions, policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 1 });
    assert.deepEqual(await runner.drain(), { examined: 1, applied: 1, quarantined: 0, remaining: true, clean: false, httpAcknowledgementPermitted: false });
    assert.deepEqual(await runner.drain(), { examined: 1, applied: 1, quarantined: 0, remaining: false, clean: false, httpAcknowledgementPermitted: false });
    assert.deepEqual(await runner.drain(), { examined: 0, applied: 0, quarantined: 0, remaining: false, clean: false, httpAcknowledgementPermitted: false });
    await runner.close();
    await assert.rejects(runner.drain());
    for (const row of rows) {
      const replay = row.kind === "unsubscribe" ? unsubscribe : snsReplay;
      assert.equal((await replay.replayAsync(row.id)).status, "already-applied");
    }
    assert.equal(mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 1);
    assert.equal(mainDb.prepare("SELECT status FROM contacts").get().status, "unsubscribed");
    assert.equal(mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 2);
    assert.equal(spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_intents WHERE state='applied'").get().n, 2);
    // There is no conflict resolution protocol: even an otherwise drained
    // spool must remain blocked after restart while a conflict is present.
    spoolDb.prepare('INSERT INTO intake_spool_conflicts(delivery,detected_at) VALUES(?,?)').run(Buffer.alloc(32, 42), '2026-11-05T12:00:00Z');
    const conflictRunner = createAsyncRecoveryRunner({ ...replayOptions, policy: { allowCurrent: true, allowHistorical: false }, verifySns: async () => {}, batchSize: 1 });
    await assert.rejects(conflictRunner.drain(), /reconciliation/);
    await conflictRunner.close();
  } finally {
    mainExecutor?.close(); mainDynamoClient?.close(); spoolExecutor?.close(); mainDb?.close(); spoolDb?.close();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await f.close();
  }
});

test("early release retains uncertainty and prevents later local phases", async () => {
  let held = false;
  const f = fixture({
    withGlobalLock(callback) {
      held = true;
      callback({ assertHeld: () => held });
      held = false;
      return undefined;
    },
  });
  try {
    await assert.rejects(f.coordinator.submitUnsubscribe("fixture-secret-token"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.spool.status().uncertain, true);
    assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log").get().n, 1);
    assert.equal(f.external.prepare("SELECT state FROM state").get().state, "PREPARED");
    await assert.rejects(f.coordinator.submitUnsubscribe("fixture-secret-token"));
    await f.coordinator.close();
    const read = new DatabaseSync(f.spoolPath, { readOnly: true });
    try { assert.equal(read.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 0); }
    finally { read.close(); }
  } finally { await f.close(); }
});

test("release after a local commit retains that effect and blocks the next phase", async () => {
  let held = false;
  let f;
  f = fixture({
    async withGlobalLock(callback) {
      held = true;
      callback({ assertHeld: () => held });
      for (let i = 0; i < 1000 && !f.external.prepare("SELECT 1 FROM log WHERE phase='nonce'").get(); i++) await new Promise((resolve) => setImmediate(resolve));
      held = false;
    },
  });
  try {
    f.wait("nonce");
    await assert.rejects(f.coordinator.submitUnsubscribe("fixture-secret-token"));
    assert.equal(f.spool.status().uncertain, true);
    f.release();
    await f.coordinator.close();
    const read = new DatabaseSync(f.spoolPath, { readOnly: true });
    try {
      assert.equal(Buffer.from(read.prepare("SELECT counter FROM intake_nonce_epochs").get().counter).readBigUInt64BE(), 1n);
      assert.equal(read.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 0);
      assert.equal(f.external.prepare("SELECT COUNT(*) n FROM log WHERE phase='intent'").get().n, 0);
    } finally { read.close(); }
  } finally { await f.close(); }
});
