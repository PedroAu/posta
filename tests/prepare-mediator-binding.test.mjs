import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createExperimentalMediatorComposition, mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { verifySignedAuthorityAnchor } from '../server/intake/signed-authority-anchor.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import { loadMediatorBinding } from '../server/intake/mediator-binding-loader.mjs';
import { createDlqMediatorRuntime, createMediatorRuntime } from '../server/intake/mediator-runtime.mjs';
import { loadDlqMediatorBinding } from '../server/intake/dlq-mediator-binding-loader.mjs';
import { createExperimentalDlqMediatorComposition } from '../server/intake/dlq-mediator-composition.mjs';
import { DescribeTableCommand, DynamoDBClient, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { createMediatorRequestSigner } from '../server/intake/mediator-request-signer.mjs';

test('offline provisioning binds an issued client certificate to the signed authority', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-binding-'));
  try {
    const caKey = join(dir, 'ca.key'), caCert = join(dir, 'ca.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCert, '-days', '365', '-subj', '/CN=fixture', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'], { stdio: 'ignore' });
    chmodSync(caKey, 0o600);
    const issued = join(dir, 'client');
    execFileSync('python3', ['scripts/issue-mediator-client-cert.py', '--ca-cert', caCert, '--ca-key', caKey, '--output-dir', issued, '--generation', 'gen', '--days', '7']);
    const keys = generateKeyPairSync('ed25519');
    const signingKey = join(dir, 'signer.pem');
    writeFileSync(signingKey, keys.privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'fixture' }), { mode: 0o600 });
    const config = { installationId: 'i', storeId: 's', generationId: 'gen', epochId: 'e', apiId: 'abcde', rootVersion: '1', table: { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' } };
    const configPath = join(dir, 'config.json'); writeFileSync(configPath, JSON.stringify(config));
    const output = join(dir, 'binding');
    const args = ['scripts/prepare-mediator-binding.mjs', configPath, join(issued, 'client.crt'), caCert, signingKey, output, '--passphrase-stdin'];
    const issuedBinding = execFileSync(process.execPath, args, { input: 'fixture' });
    const summary = JSON.parse(issuedBinding);
    const raw = readFileSync(join(output, 'binding.json'), 'utf8');
    assert.equal(raw.includes('PRIVATE KEY'), false);
    const bundle = JSON.parse(raw);
    const publicKey = createPublicKey(bundle.publicKeyPem);
    const result = verifySignedAuthorityAnchor({ envelope: bundle.envelope, publicKey, expectedInstallationId: 'i', expectedStoreId: 's', expectedRootVersion: '1', expectedAnchorDigest: summary.expectedAnchorDigest });
    assert.equal(result.table.tableId, config.table.tableId);
    assert.equal(verify(null, mediatorBindingBytes(bundle.binding), publicKey, Buffer.from(bundle.bindingSignature, 'base64url')), true);
    assert.equal(bundle.binding.generationId, 'gen');
    assert.equal(bundle.binding.certificateSha256, summary.certificateSha256);
    const pins = { publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }), rootVersion: '1', anchorDigest: summary.expectedAnchorDigest, bindingDigest: summary.expectedBindingDigest, installationId: 'i', storeId: 's', generationId: 'gen', epochId: 'e' };
    const loaded = loadMediatorBinding(Buffer.from(raw), pins);
    assert.equal(loaded.identity.table, config.table.tableName);
    assert.equal(Object.isFrozen(loaded.binding), true);
    assert.equal(Object.isFrozen(loaded.envelope.payload.table), true);
    assert.throws(() => loadMediatorBinding(Buffer.from(raw), { ...pins, generationId: 'old' }), /unavailable/);
    assert.throws(() => loadMediatorBinding(Buffer.from(raw), { ...pins, bindingDigest: '0'.repeat(64) }), /unavailable/);
    const attacker = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
    assert.throws(() => loadMediatorBinding(Buffer.from(JSON.stringify({ ...bundle, publicKeyPem: attacker })), pins), /unavailable/);
    assert.throws(() => loadMediatorBinding(Buffer.from('{"binding":{},"binding":{}}'), pins));
    let calls = 0;
    const authorityClient = { config: { retryStrategy: async () => singleAttemptRetryStrategy }, send() { calls++; throw new Error('unexpected request'); } };
    const options = { client: authorityClient, ...loaded, timeoutMs: 100 };
    assert.throws(() => createExperimentalMediatorComposition({ ...options, expectedBindingDigest: '0'.repeat(64) }), /unavailable/);
    const composition = createExperimentalMediatorComposition(options);
    composition.close();
    assert.equal(calls, 0);
    const runtimeOptions = { bundleBytes: Buffer.from(raw), trustedPins: pins, timeoutMs: 100 };
    assert.throws(() => createMediatorRuntime({ ...runtimeOptions, client: authorityClient }));
    assert.throws(() => createMediatorRuntime({ ...runtimeOptions, bundleBytes: Buffer.alloc(16385) }), /unavailable/);
    assert.throws(() => createMediatorRuntime({ ...runtimeOptions, timeoutMs: 25001 }), /unavailable/);
    assert.throws(() => createMediatorRuntime({ ...runtimeOptions, trustedPins: { ...pins, generationId: 'old' } }), /unavailable/);
    const boundaryRuntime = createMediatorRuntime({ ...runtimeOptions, timeoutMs: 25000 });
    boundaryRuntime.close();
    const runtime = createMediatorRuntime(runtimeOptions);
    assert.equal((await runtime.handle({})).statusCode, 403);
    assert.equal((await runtime.handleWithDeadline({}, { getRemainingTimeInMillis: () => 4100 })).statusCode, 503);
    assert.equal((await runtime.handleWithDeadline({}, { getRemainingTimeInMillis: () => 5000 })).statusCode, 403);
    let reads = 0;
    assert.equal((await runtime.handleWithDeadline({}, { getRemainingTimeInMillis: () => ++reads === 1 ? 5000 : 3999 })).statusCode, 503);
    assert.equal((await runtime.handle({})).statusCode, 503);
    runtime.close();
    assert.equal((await runtime.handle({})).statusCode, 503);
    const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
    try {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'fixture';
      assert.throws(() => createMediatorRuntime(runtimeOptions), /unavailable/);
    } finally {
      if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
      else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
    }
    assert.notEqual(spawnSync(process.execPath, args, { input: 'fixture' }).status, 0);
    const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const dlqConfig = { ...config, storeId: 'dlq', sessionId };
    const dlqConfigPath = join(dir, 'dlq-config.json'); writeFileSync(dlqConfigPath, JSON.stringify(dlqConfig));
    const dlqOutput = join(dir, 'dlq-binding');
    const dlqSummary = JSON.parse(execFileSync(process.execPath, ['scripts/prepare-mediator-binding.mjs', dlqConfigPath, join(issued, 'client.crt'), caCert, signingKey, dlqOutput, '--passphrase-stdin'], { input: 'fixture' }));
    const dlqRaw = readFileSync(join(dlqOutput, 'binding.json'));
    assert.equal(dlqRaw.includes('PRIVATE KEY'), false);
    const dlqPins = { publicKeyPem: pins.publicKeyPem, rootVersion: '1', anchorDigest: dlqSummary.expectedAnchorDigest, bindingDigest: dlqSummary.expectedBindingDigest, installationId: 'i', generationId: 'gen', epochId: 'e', sessionId };
    const dlqLoaded = loadDlqMediatorBinding(dlqRaw, dlqPins);
    assert.equal(dlqLoaded.binding.sessionId, sessionId);
    assert.equal(Object.isFrozen(dlqLoaded.envelope.payload.table), true);
    assert.throws(() => loadDlqMediatorBinding(dlqRaw, { ...dlqPins, sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }), /unavailable/);
    assert.throws(() => loadDlqMediatorBinding(dlqRaw, { ...dlqPins, generationId: 'old' }), /unavailable/);
    assert.throws(() => loadDlqMediatorBinding(dlqRaw, { ...dlqPins, bindingDigest: '0'.repeat(64) }), /unavailable/);
    assert.throws(() => loadDlqMediatorBinding(Buffer.from(JSON.stringify({ ...JSON.parse(dlqRaw), publicKeyPem: attacker })), dlqPins), /unavailable/);
    assert.throws(() => loadDlqMediatorBinding(Buffer.from(JSON.stringify({ ...JSON.parse(dlqRaw), binding: { ...JSON.parse(dlqRaw).binding, sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } })), dlqPins), /unavailable/);
    assert.throws(() => loadDlqMediatorBinding(Buffer.from('{"binding":{},"binding":{}}'), dlqPins));
    const dlqAuthorityClient = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, send() { throw new Error('unexpected request'); } };
    const dlqComposition = createExperimentalDlqMediatorComposition({ client: dlqAuthorityClient, ...dlqLoaded, timeoutMs: 100 });
    dlqComposition.close();
    const dlqRuntimeOptions = { bundleBytes: dlqRaw, trustedPins: dlqPins, timeoutMs: 100 };
    assert.throws(() => createDlqMediatorRuntime({ ...dlqRuntimeOptions, trustedPins: { ...dlqPins, sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } }), /unavailable/);
    const dlqRuntime = createDlqMediatorRuntime(dlqRuntimeOptions);
    assert.equal((await dlqRuntime.handle({})).statusCode, 403);
    assert.equal((await dlqRuntime.handleWithDeadline({}, { getRemainingTimeInMillis: () => 4100 })).statusCode, 503);
    dlqRuntime.close();
    assert.equal((await dlqRuntime.handle({})).statusCode, 503);
    await Promise.all([boundaryRuntime.closeAndWait(), runtime.closeAndWait(), dlqRuntime.closeAndWait()]);
    const certificatePem = readFileSync(join(issued, 'client.crt'), 'utf8');
    const signer = createMediatorRequestSigner({ privateKey: createPrivateKey(readFileSync(join(issued, 'client.key'))), certificatePem, apiId: 'abcde' });
    for (const dlq of [false, true]) {
      const calls = [];
      let remaining = 10000;
      const sendMock = t.mock.method(DynamoDBClient.prototype, 'send', async command => {
        calls.push(command);
        assert.ok(command instanceof DescribeTableCommand);
        remaining = 4999;
        return { $metadata: { httpStatusCode: 200 }, Table: { TableName: config.table.tableName, TableId: config.table.tableId, TableArn: `arn:aws:dynamodb:us-east-2:620444453976:table/${config.table.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
      });
      try {
        const candidate = (dlq ? createDlqMediatorRuntime : createMediatorRuntime)({ ...(dlq ? dlqRuntimeOptions : runtimeOptions), timeoutMs: 1000 });
        const event = { version: '2.0', rawPath: dlq ? '/v1/authority/dlqClaimSession' : '/v1/authority/reserve', isBase64Encoded: false, requestContext: { apiId: 'abcde', http: { method: 'POST' }, authentication: { clientCert: { clientCertPem: certificatePem } } }, body: JSON.stringify(dlq ? {} : { operationId: 'op', operationType: 'nonce', expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) }) };
        event.headers = signer.sign(event.rawPath, event.body);
        assert.equal((await candidate.handleWithDeadline(event, { getRemainingTimeInMillis: () => remaining })).statusCode, 503);
        assert.deepEqual(calls.map(command => command.constructor), [DescribeTableCommand]);
        assert.equal(candidate.status().authority.uncertain, true);
        await candidate.closeAndWait();
      } finally { sendMock.mock.restore(); }
    }
    for (const dlq of [false, true]) {
      const calls = [];
      let remaining = 10000, release, entered;
      const started = new Promise(resolve => { entered = resolve; });
      const sendMock = t.mock.method(DynamoDBClient.prototype, 'send', async command => {
        calls.push(command);
        if (command instanceof TransactWriteItemsCommand) { entered(); return new Promise(resolve => { release = resolve; }); }
        assert.ok(command instanceof DescribeTableCommand);
        return { $metadata: { httpStatusCode: 200 }, Table: { TableName: config.table.tableName, TableId: config.table.tableId, TableArn: `arn:aws:dynamodb:us-east-2:620444453976:table/${config.table.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
      });
      try {
        const candidate = (dlq ? createDlqMediatorRuntime : createMediatorRuntime)({ ...(dlq ? dlqRuntimeOptions : runtimeOptions), timeoutMs: 1000 });
        const event = { version: '2.0', rawPath: dlq ? '/v1/authority/dlqClaimSession' : '/v1/authority/reserve', isBase64Encoded: false, requestContext: { apiId: 'abcde', http: { method: 'POST' }, authentication: { clientCert: { clientCertPem: certificatePem } } }, body: JSON.stringify(dlq ? {} : { operationId: 'op', operationType: 'nonce', expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) }) };
        event.headers = signer.sign(event.rawPath, event.body);
        const pending = candidate.handleWithDeadline(event, { getRemainingTimeInMillis: () => remaining });
        await started;
        assert.equal((await candidate.handle(event)).statusCode, 503);
        remaining = 3999;
        release({ $metadata: { httpStatusCode: 200 } });
        assert.equal((await pending).statusCode, 503);
        assert.deepEqual(calls.map(command => command.constructor), [DescribeTableCommand, TransactWriteItemsCommand]);
        assert.equal(candidate.status().authority.uncertain, true);
        await candidate.closeAndWait();
      } finally { sendMock.mock.restore(); }
    }
    for (const dlq of [false, true]) for (const timeout of [false, true]) {
      const calls = [];
      let release, entered;
      const started = new Promise(resolve => { entered = resolve; });
      const sendMock = t.mock.method(DynamoDBClient.prototype, 'send', async command => {
        calls.push(command);
        if (command instanceof TransactWriteItemsCommand) { entered(); return new Promise(resolve => { release = resolve; }); }
        assert.ok(command instanceof DescribeTableCommand);
        return { $metadata: { httpStatusCode: 200 }, Table: { TableName: config.table.tableName, TableId: config.table.tableId, TableArn: `arn:aws:dynamodb:us-east-2:620444453976:table/${config.table.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
      });
      const destroyMock = t.mock.method(DynamoDBClient.prototype, 'destroy', () => {});
      try {
        const candidate = (dlq ? createDlqMediatorRuntime : createMediatorRuntime)({ ...(dlq ? dlqRuntimeOptions : runtimeOptions), timeoutMs: timeout ? 30 : 1000 });
        const event = { version: '2.0', rawPath: dlq ? '/v1/authority/dlqClaimSession' : '/v1/authority/reserve', isBase64Encoded: false, requestContext: { apiId: 'abcde', http: { method: 'POST' }, authentication: { clientCert: { clientCertPem: certificatePem } } }, body: JSON.stringify(dlq ? {} : { operationId: 'op', operationType: 'nonce', expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) }) };
        event.headers = signer.sign(event.rawPath, event.body);
        const request = candidate.handle(event);
        await started;
        if (timeout) assert.equal((await request).statusCode, 503);
        candidate.close();
        let drained = false;
        const stopping = candidate.closeAndWait().then(value => { drained = true; return value; });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(drained, false);
        assert.equal(candidate.status().sdkDestroyed, false);
        assert.equal(destroyMock.mock.callCount(), 0);
        assert.equal((await candidate.handle(event)).statusCode, 503);
        release({ $metadata: { httpStatusCode: 200 } });
        assert.equal((await request).statusCode, 503);
        assert.equal((await stopping).uncertain, true);
        assert.equal(candidate.status().sdkDestroyed, true);
        assert.equal(destroyMock.mock.callCount(), 1);
        assert.deepEqual(calls.map(command => command.constructor), [DescribeTableCommand, TransactWriteItemsCommand]);
      } finally { sendMock.mock.restore(); destroyMock.mock.restore(); }
    }
    chmodSync(signingKey, 0o644);
    const forbidden = join(dir, 'forbidden');
    assert.notEqual(spawnSync(process.execPath, [...args.slice(0, 5), forbidden, '--passphrase-stdin'], { input: 'fixture' }).status, 0);
    assert.equal(existsSync(forbidden), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
