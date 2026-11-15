import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  sign,
  X509Certificate,
} from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DescribeTableCommand,
  TransactWriteItemsCommand,
} from '@aws-sdk/client-dynamodb';
import { createExperimentalUnifiedMediatorComposition, createOperationalUnifiedMediatorComposition } from '../server/intake/experimental-unified-mediator-composition.mjs';
import { createExperimentalUnifiedMediatorRuntime } from '../server/intake/experimental-unified-mediator-runtime.mjs';
import { dlqMediatorBindingBytes } from '../server/intake/dlq-mediator-composition.mjs';
import { mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { createMediatorRequestSigner } from '../server/intake/mediator-request-signer.mjs';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';

const defaultTable = Object.freeze({
  account: '620444453976',
  region: 'us-east-2',
  tableName: 'posta-fixture',
  tableId: '01234567-89ab-cdef-0123-456789abcdef',
});

function authority(storeId, rootVersion, table, keys) {
  const payload = { format: 1, installationId: 'install', storeId, rootVersion, table };
  const bytes = authorityAnchorSigningBytes(payload);
  return {
    envelope: { payload, signature: sign(null, bytes, keys.privateKey).toString('base64url') },
    digest: createHash('sha256').update(bytes).digest('hex'),
  };
}

function fixture({ certificatePem, keys = generateKeyPairSync('ed25519'),
  dlqKeys = keys, dlqGeneration = 'gen', dlqEpoch = 'epoch', dlqApiId = 'abcde',
  dlqCertificateSha256, dlqRootVersion = '7', dlqTable = defaultTable } = {}) {
  const certificateSha256 = new X509Certificate(certificatePem).fingerprint256
    .replaceAll(':', '').toLowerCase();
  const mainRoot = authority('main', '7', defaultTable, keys);
  const dlqRoot = authority('dlq', dlqRootVersion, dlqTable, dlqKeys);
  const mainBinding = {
    installationId: 'install',
    storeId: 'main',
    generationId: 'gen',
    epochId: 'epoch',
    apiId: 'abcde',
    certificateSha256,
    anchorDigest: mainRoot.digest,
    rootVersion: '7',
  };
  const dlqBinding = {
    installationId: 'install',
    generationId: dlqGeneration,
    epochId: dlqEpoch,
    sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    apiId: dlqApiId,
    certificateSha256: dlqCertificateSha256 ?? certificateSha256,
    anchorDigest: dlqRoot.digest,
    rootVersion: dlqRootVersion,
  };
  const mainBytes = mediatorBindingBytes(mainBinding);
  const dlqBytes = dlqMediatorBindingBytes(dlqBinding);
  const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
  const dlqPublicKeyPem = dlqKeys.publicKey.export({ type: 'spki', format: 'pem' });
  const mainBundle = {
    envelope: mainRoot.envelope,
    binding: mainBinding,
    bindingSignature: sign(null, mainBytes, keys.privateKey).toString('base64url'),
    expectedAnchorDigest: mainRoot.digest,
    expectedBindingDigest: createHash('sha256').update(mainBytes).digest('hex'),
    expectedRootVersion: '7',
    publicKeyPem,
  };
  const dlqBundle = {
    envelope: dlqRoot.envelope,
    binding: dlqBinding,
    bindingSignature: sign(null, dlqBytes, dlqKeys.privateKey).toString('base64url'),
    expectedAnchorDigest: dlqRoot.digest,
    expectedBindingDigest: createHash('sha256').update(dlqBytes).digest('hex'),
    expectedRootVersion: dlqRootVersion,
    publicKeyPem: dlqPublicKeyPem,
  };
  const mainTrustedPins = {
    publicKeyPem,
    rootVersion: '7',
    anchorDigest: mainBundle.expectedAnchorDigest,
    bindingDigest: mainBundle.expectedBindingDigest,
    installationId: 'install',
    storeId: 'main',
    generationId: 'gen',
    epochId: 'epoch',
  };
  const dlqTrustedPins = {
    publicKeyPem: dlqPublicKeyPem,
    rootVersion: dlqRootVersion,
    anchorDigest: dlqBundle.expectedAnchorDigest,
    bindingDigest: dlqBundle.expectedBindingDigest,
    installationId: 'install',
    generationId: dlqGeneration,
    epochId: dlqEpoch,
    sessionId: dlqBinding.sessionId,
  };
  return {
    main: {
      identity: { table: defaultTable.tableName, installationId: 'install', storeId: 'main',
        generationId: 'gen', epochId: 'epoch' },
      envelope: mainRoot.envelope,
      publicKey: keys.publicKey,
      expectedRootVersion: '7',
      expectedAnchorDigest: mainBundle.expectedAnchorDigest,
      binding: mainBinding,
      bindingSignature: mainBundle.bindingSignature,
      expectedBindingDigest: mainBundle.expectedBindingDigest,
    },
    dlq: {
      envelope: dlqRoot.envelope,
      publicKey: dlqKeys.publicKey,
      expectedRootVersion: dlqRootVersion,
      expectedAnchorDigest: dlqBundle.expectedAnchorDigest,
      binding: dlqBinding,
      bindingSignature: dlqBundle.bindingSignature,
      expectedBindingDigest: dlqBundle.expectedBindingDigest,
    },
    mainBundle,
    dlqBundle,
    mainTrustedPins,
    dlqTrustedPins,
  };
}

function event(path, body, certificatePem, privateKey) {
  const signer = createMediatorRequestSigner({
    privateKey,
    certificatePem,
    apiId: 'abcde',
  });
  return {
    version: '2.0',
    rawPath: path,
    isBase64Encoded: false,
    requestContext: {
      apiId: 'abcde',
      http: { method: 'POST' },
      authentication: { clientCert: { clientCertPem: certificatePem } },
    },
    headers: signer.sign(path, body),
    body,
  };
}

test('one mediator composition binds main and DLQ routes to the same signed generation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'posta-unified-mediator-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', join(directory, 'key'), '-out', join(directory, 'cert'), '-days', '1',
      '-subj', '/CN=fixture'], { stdio: 'ignore' });
    const certificatePem = readFileSync(join(directory, 'cert'), 'utf8');
    const privateKey = createPrivateKey(readFileSync(join(directory, 'key')));
    const configuration = fixture({ certificatePem });
    const calls = [];
    const client = {
      config: {
        maxAttempts: async () => 1,
        retryStrategy: async () => singleAttemptRetryStrategy,
      },
      async send(command) {
        calls.push(command);
        if (command instanceof TransactWriteItemsCommand) {
          return { $metadata: { httpStatusCode: 200 } };
        }
        assert.ok(command instanceof DescribeTableCommand);
        return { $metadata: { httpStatusCode: 200 }, Table: {
          TableName: defaultTable.tableName,
          TableId: defaultTable.tableId,
          TableArn: `arn:aws:dynamodb:${defaultTable.region}:${defaultTable.account}:table/${defaultTable.tableName}`,
          TableStatus: 'ACTIVE',
          DeletionProtectionEnabled: true,
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'sk', KeyType: 'RANGE' }],
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' },
            { AttributeName: 'sk', AttributeType: 'S' }],
        } };
      },
    };
    const mediator = createExperimentalUnifiedMediatorComposition({
      client,
      main: configuration.main,
      dlq: configuration.dlq,
      timeoutMs: 200,
      assertDispatchAllowed: () => {},
    });
    const reserveBody = JSON.stringify({ operationId: 'op', operationType: 'nonce',
      expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) });
    const reserved = await mediator.handler(event('/v1/authority/reserve', reserveBody,
      certificatePem, privateKey));
    assert.equal(reserved.statusCode, 200);
    assert.equal(JSON.parse(reserved.body).ack, false);
    const claimed = await mediator.handler(event('/v1/authority/dlqClaimSession', '{}',
      certificatePem, privateKey));
    assert.equal(claimed.statusCode, 200);
    assert.equal(JSON.parse(claimed.body).ack, false);
    assert.deepEqual(calls.map(command => command.constructor), [
      DescribeTableCommand, TransactWriteItemsCommand, DescribeTableCommand,
      DescribeTableCommand, TransactWriteItemsCommand, DescribeTableCommand,
    ]);
    assert.equal(mediator.status().uncertain, false);
    assert.deepEqual(await mediator.closeAndWait(), {
      closed: true, uncertain: false, clean: false, admission: false, ack: false,
    });
    assert.equal(mediator.status().closed, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('operational composition exists only inside the production Lambda runtime', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'posta-operational-unified-mediator-'));
  const previousNodeEnv = process.env.NODE_ENV;
  const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', join(directory, 'key'), '-out', join(directory, 'cert'), '-days', '1',
      '-subj', '/CN=fixture'], { stdio: 'ignore' });
    const certificatePem = readFileSync(join(directory, 'cert'), 'utf8');
    const privateKey = createPrivateKey(readFileSync(join(directory, 'key')));
    const configuration = fixture({ certificatePem });
    let calls = 0;
    const client = {
      config: {
        maxAttempts: async () => 1,
        retryStrategy: async () => singleAttemptRetryStrategy,
      },
      async send(command) {
        calls += 1;
        if (command instanceof TransactWriteItemsCommand) {
          return { $metadata: { httpStatusCode: 200 } };
        }
        assert.ok(command instanceof DescribeTableCommand);
        return { $metadata: { httpStatusCode: 200 }, Table: {
          TableName: defaultTable.tableName,
          TableId: defaultTable.tableId,
          TableArn: `arn:aws:dynamodb:${defaultTable.region}:${defaultTable.account}:table/${defaultTable.tableName}`,
          TableStatus: 'ACTIVE',
          DeletionProtectionEnabled: true,
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'sk', KeyType: 'RANGE' }],
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' },
            { AttributeName: 'sk', AttributeType: 'S' }],
        } };
      },
    };
    assert.throws(() => createOperationalUnifiedMediatorComposition({
      client,
      main: configuration.main,
      dlq: configuration.dlq,
      timeoutMs: 200,
      assertDispatchAllowed: () => {},
    }), /unavailable/);
    process.env.NODE_ENV = 'production';
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'posta-mediator-fixture';
    assert.throws(() => createExperimentalUnifiedMediatorComposition({
      client,
      main: configuration.main,
      dlq: configuration.dlq,
      timeoutMs: 200,
      assertDispatchAllowed: () => {},
    }), /unavailable/);
    const mediator = createOperationalUnifiedMediatorComposition({
      client,
      main: configuration.main,
      dlq: configuration.dlq,
      timeoutMs: 200,
      assertDispatchAllowed: () => {},
    });
    const reserveBody = JSON.stringify({ operationId: 'op', operationType: 'nonce',
      expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) });
    const result = await mediator.handler(event('/v1/authority/reserve', reserveBody,
      certificatePem, privateKey));
    assert.equal(result.statusCode, 200);
    assert.equal(JSON.parse(result.body).ack, false);
    assert.equal(calls, 3);
    await mediator.closeAndWait();
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('unified composition refuses any cross-domain identity divergence before dispatch', () => {
  const directory = mkdtempSync(join(tmpdir(), 'posta-unified-mediator-mismatch-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', join(directory, 'key'), '-out', join(directory, 'cert'), '-days', '1',
      '-subj', '/CN=fixture'], { stdio: 'ignore' });
    const certificatePem = readFileSync(join(directory, 'cert'), 'utf8');
    const differentKeys = generateKeyPairSync('ed25519');
    const cases = [
      fixture({ certificatePem, dlqGeneration: 'old' }),
      fixture({ certificatePem, dlqEpoch: 'old' }),
      fixture({ certificatePem, dlqApiId: 'other' }),
      fixture({ certificatePem, dlqCertificateSha256: '0'.repeat(64) }),
      fixture({ certificatePem, dlqRootVersion: '8' }),
      fixture({ certificatePem, dlqTable: { ...defaultTable,
        tableId: '11111111-2222-3333-4444-555555555555' } }),
      fixture({ certificatePem, dlqKeys: differentKeys }),
    ];
    let calls = 0;
    const client = { config: { maxAttempts: async () => 1,
      retryStrategy: async () => singleAttemptRetryStrategy }, send() { calls += 1; } };
    for (const configuration of cases) {
      assert.throws(() => createExperimentalUnifiedMediatorComposition({
        client,
        main: configuration.main,
        dlq: configuration.dlq,
        timeoutMs: 200,
        assertDispatchAllowed: () => {},
      }), /unavailable/);
    }
    assert.equal(calls, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('unified runtime validates both bundles but keeps AWS transport and Lambda closed', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'posta-unified-runtime-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', join(directory, 'key'), '-out', join(directory, 'cert'), '-days', '1',
      '-subj', '/CN=fixture'], { stdio: 'ignore' });
    const certificatePem = readFileSync(join(directory, 'cert'), 'utf8');
    const privateKey = createPrivateKey(readFileSync(join(directory, 'key')));
    const configuration = fixture({ certificatePem });
    const options = {
      mainBundleBytes: Buffer.from(JSON.stringify(configuration.mainBundle)),
      mainTrustedPins: configuration.mainTrustedPins,
      dlqBundleBytes: Buffer.from(JSON.stringify(configuration.dlqBundle)),
      dlqTrustedPins: configuration.dlqTrustedPins,
      timeoutMs: 100,
    };
    assert.throws(() => createExperimentalUnifiedMediatorRuntime({ ...options,
      timeoutMs: 25001 }), /unavailable/);
    assert.throws(() => createExperimentalUnifiedMediatorRuntime({ ...options,
      dlqTrustedPins: { ...options.dlqTrustedPins, generationId: 'old' } }), /unavailable/);
    const short = createExperimentalUnifiedMediatorRuntime(options);
    assert.equal((await short.handleWithDeadline({}, {
      getRemainingTimeInMillis: () => 4100,
    })).statusCode, 503);
    await short.closeAndWait();
    const runtime = createExperimentalUnifiedMediatorRuntime(options);
    const reserveBody = JSON.stringify({ operationId: 'op', operationType: 'nonce',
      expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) });
    const response = await runtime.handleWithDeadline(event('/v1/authority/reserve', reserveBody,
      certificatePem, privateKey), { getRemainingTimeInMillis: () => 10000 });
    assert.equal(response.statusCode, 503);
    assert.equal(runtime.status().closed, true);
    assert.equal(runtime.status().authority.uncertain, true);
    await runtime.closeAndWait();
    assert.equal(runtime.status().sdkDestroyed, true);
    const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
    try {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'posta-mediator-fixture';
      assert.throws(() => createExperimentalUnifiedMediatorRuntime(options), /unavailable/);
    } finally {
      if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
      else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
