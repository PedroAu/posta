import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { after, before, test } from 'node:test';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { dlqMediatorBindingBytes } from '../server/intake/dlq-mediator-composition.mjs';
import { verifyDlqAdminBinding } from '../server/intake/dlq-admin-root-protocol.mjs';
import { mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { verifyFreshnessAdminBinding } from '../server/intake/freshness-admin-root-protocol.mjs';
import { buildExperimentalTwoDomainPlan, createExperimentalTwoDomainTransition } from '../server/intake/experimental-two-domain-root-transition.mjs';
import { captureSignedWitnessPlan, createExperimentalSignedWitness, signedWitnessResponseBytes } from '../server/intake/experimental-signed-witness.mjs';

const originalNodeEnv = process.env.NODE_ENV;
const keys = generateKeyPairSync('ed25519');
const witnessKeys = generateKeyPairSync('ed25519');
const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
before(() => { process.env.NODE_ENV = 'test'; });
after(() => { if (originalNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalNodeEnv; });

function binding(version, generation, epoch) {
  const payload = { format: 1, installationId: 'install', storeId: 'main', rootVersion: version, table };
  const anchor = authorityAnchorSigningBytes(payload), anchorDigest = createHash('sha256').update(anchor).digest('hex');
  const value = { installationId: 'install', storeId: 'main', generationId: generation, epochId: epoch,
    apiId: 'abcde', certificateSha256: 'f'.repeat(64), anchorDigest, rootVersion: version };
  const bytes = mediatorBindingBytes(value), bindingDigest = createHash('sha256').update(bytes).digest('hex');
  const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
  const bundle = { envelope: { payload, signature: sign(null, anchor, keys.privateKey).toString('base64url') },
    binding: value, bindingSignature: sign(null, bytes, keys.privateKey).toString('base64url'),
    expectedAnchorDigest: anchorDigest, expectedBindingDigest: bindingDigest,
    expectedRootVersion: version, publicKeyPem };
  return verifyFreshnessAdminBinding(Buffer.from(JSON.stringify(bundle)), { publicKeyPem,
    rootVersion: version, anchorDigest, bindingDigest, installationId: 'install', storeId: 'main',
    generationId: generation, epochId: epoch });
}

function plan() {
  return buildExperimentalTwoDomainPlan({ kind: 'main', previous: binding('1', 'g1', 'e1'),
    pending: binding('2', 'g2', 'e2'), barrier: binding('2', 'g3', 'e3') });
}

function dlqBinding(version, generationId, epochId, sessionId) {
  const payload = { format: 1, installationId: 'install', storeId: 'dlq', rootVersion: version, table };
  const anchor = authorityAnchorSigningBytes(payload), anchorDigest = createHash('sha256').update(anchor).digest('hex');
  const bindingValue = { installationId: 'install', generationId, epochId, sessionId,
    apiId: 'abcde', certificateSha256: 'f'.repeat(64), anchorDigest, rootVersion: version };
  const bytes = dlqMediatorBindingBytes(bindingValue), bindingDigest = createHash('sha256').update(bytes).digest('hex');
  const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
  const bundle = { envelope: { payload, signature: sign(null, anchor, keys.privateKey).toString('base64url') },
    binding: bindingValue, bindingSignature: sign(null, bytes, keys.privateKey).toString('base64url'),
    expectedAnchorDigest: anchorDigest, expectedBindingDigest: bindingDigest,
    expectedRootVersion: version, publicKeyPem };
  return verifyDlqAdminBinding(Buffer.from(JSON.stringify(bundle)), { publicKeyPem,
    rootVersion: version, anchorDigest, bindingDigest, installationId: 'install', generationId,
    epochId, sessionId });
}

function dlqPlan() {
  return buildExperimentalTwoDomainPlan({ kind: 'dlq',
    previous: dlqBinding('1', 'g1', 'e1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
    pending: dlqBinding('2', 'g2', 'e2', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
    barrier: dlqBinding('2', 'g3', 'e3', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc') });
}

test('signed witness plans retain their identity after a sorted JSON transport roundtrip', () => {
  const sortedWire = value => Array.isArray(value) ? value.map(sortedWire)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedWire(value[key])]))
      : value;
  for (const original of [plan(), dlqPlan()]) {
    const captured = captureSignedWitnessPlan(original);
    for (const input of [original, captured]) {
      const received = JSON.parse(JSON.stringify(sortedWire(input)));
      assert.deepEqual(captureSignedWitnessPlan(received), captured);
      assert.equal(captureSignedWitnessPlan(received).operationId, original.operationId);
      received.pending.table.tableId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
      assert.throws(() => captureSignedWitnessPlan(received), /signed witness unavailable/);
    }
  }
});

function signedResponse(p, request, { version = '1', state = 'PREPARED', winner = null,
  challenge = request.challenge, signatureKey = witnessKeys.privateKey } = {}) {
  const identity = state === 'PREPARED' || winner === 'PENDING' ? p.pending : p.barrier;
  const response = { format: 1, witnessId: 'witness-fixture', witnessVersion: version,
    challenge, request: request.request, operationId: p.operationId, kind: p.kind, state, winner,
    installationId: identity.installationId, generationId: identity.generationId,
    epochId: identity.epochId, subjectId: identity.storeId ?? identity.sessionId, account: identity.table.account,
    region: identity.table.region, tableName: identity.table.tableName, tableId: identity.table.tableId,
    rootVersion: identity.rootVersion, bindingDigest: identity.digest };
  return { response, signature: sign(null, signedWitnessResponseBytes(response), signatureKey).toString('base64url') };
}

function rootFixture() {
  return {
    administrator: { async advance() {}, async observeAdvance() {
      return { transport: 'RESPONSE_RECEIVED', status: 'NEXT_VISIBLE' };
    } },
    recoveryAdministrator: { async observeAdvance() {
      return { transport: 'RESPONSE_RECEIVED', status: 'NEXT_VISIBLE' };
    }, async installRecoveryBarrier() {}, async observeRecovery() {
      return { transport: 'RESPONSE_RECEIVED', status: 'PENDING_VISIBLE' };
    } },
  };
}

test('signed witness binds a fresh challenge and completes the closed two-domain transition', async () => {
  const p = plan();
  let state = 'PREPARED', resolvedWinner = null, version = 1n;
  const witness = createExperimentalSignedWitness({ plan: p, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange: async request => {
      assert.equal(request.expectedRootVersion, p.pending.rootVersion);
      assert.equal(request.expectedBindingDigest, p.pending.digest);
      if (request.request === 'resolve') { state = 'RESOLVED'; resolvedWinner = request.winner; version++; }
      return signedResponse(p, request, { version: version.toString(), state,
        winner: state === 'RESOLVED' ? resolvedWinner : null });
    } });
  const result = await createExperimentalTwoDomainTransition({ plan: p, witness, ...rootFixture() }).start();
  assert.deepEqual(result, { status: 'RESOLVED', winner: 'PENDING', operationId: p.operationId,
    clean: false, admission: false, ack: false, send: false });
  assert.deepEqual(witness.status(), { closed: false, busy: false, pending: 0, uncertain: false,
    witnessVersion: '2', monotonicFloorDurable: false, clean: false, admission: false, ack: false, send: false });
  await witness.closeAndWait();
});

test('the same signed contract binds the independent DLQ session identity', async () => {
  const p = dlqPlan();
  const witness = createExperimentalSignedWitness({ plan: p, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange: async request => signedResponse(p, request) });
  assert.deepEqual(await witness.reserve(p), { operationId: p.operationId, state: 'PREPARED', winner: null,
    clean: false, admission: false, ack: false, send: false });
  assert.equal((await witness.observe(p.operationId)).state, 'PREPARED');
  await witness.closeAndWait();
});

test('replayed challenge, wrong signer and extra response fields fail closed', async () => {
  const p = plan();
  let first;
  const replay = createExperimentalSignedWitness({ plan: p, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange: async request => (first ??= signedResponse(p, request)) });
  await replay.reserve(p);
  await assert.rejects(replay.observe(p.operationId), /unavailable/);
  assert.equal(replay.status().uncertain, true);

  const wrong = generateKeyPairSync('ed25519');
  const badSignature = createExperimentalSignedWitness({ plan: p, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange: async request => signedResponse(p, request, { signatureKey: wrong.privateKey }) });
  await assert.rejects(badSignature.reserve(p), /unavailable/);

  const extra = createExperimentalSignedWitness({ plan: p, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange: async request => {
      const envelope = signedResponse(p, request);
      return { ...envelope, unexpected: true };
    } });
  await assert.rejects(extra.reserve(p), /unavailable/);
});

test('witness version cannot regress or change state at the same version', async () => {
  const p = plan();
  let call = 0;
  const rollback = createExperimentalSignedWitness({ plan: p, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange: async request => signedResponse(p, request,
      { version: call++ === 0 ? '4' : '3' }) });
  await rollback.reserve(p);
  await assert.rejects(rollback.observe(p.operationId), /unavailable/);

  call = 0;
  const aba = createExperimentalSignedWitness({ plan: p, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange: async request => signedResponse(p, request,
      call++ === 0 ? { version: '4' } : { version: '4', state: 'RESOLVED', winner: 'PENDING' }) });
  await aba.reserve(p);
  await assert.rejects(aba.observe(p.operationId), /unavailable/);
});

test('lost reserve response is reconciled without redispatching the root advance', async () => {
  const p = plan();
  let first = true, advances = 0, state = 'PREPARED', resolvedWinner = null, version = 1n;
  const witness = createExperimentalSignedWitness({ plan: p, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange: async request => {
      if (first) { first = false; throw new Error('response lost'); }
      if (request.request === 'resolve') { state = 'RESOLVED'; resolvedWinner = request.winner; version++; }
      return signedResponse(p, request, { version: version.toString(), state,
        winner: state === 'RESOLVED' ? resolvedWinner : null });
    } });
  const roots = rootFixture();
  roots.administrator.advance = async () => { advances++; };
  const transition = createExperimentalTwoDomainTransition({ plan: p, witness, ...roots });
  assert.equal((await transition.start()).status, 'UNCERTAIN');
  assert.equal(advances, 0);
  const recovered = await transition.recover();
  assert.equal(recovered.winner, 'PENDING');
  assert.equal(advances, 0);
  assert.equal(witness.status().uncertain, false);
});

test('production, Lambda, altered plans and divergent resolution are refused', async () => {
  const p = plan();
  const make = () => createExperimentalSignedWitness({ plan: p, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange: async request => signedResponse(p, request) });
  const prior = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    assert.throws(make, /unavailable/);
    process.env.NODE_ENV = 'test';
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'fixture';
    assert.throws(make, /unavailable/);
  } finally {
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    process.env.NODE_ENV = prior;
  }
  assert.throws(() => createExperimentalSignedWitness({ plan: { ...p,
    pending: { ...p.pending, generationId: 'altered' } }, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange() {} }), /unavailable/);
  const witness = make();
  assert.throws(() => witness.resolve({ operationId: p.operationId, winner: 'PENDING',
    rootVersion: p.pending.rootVersion, bindingDigest: p.barrier.digest }), /unavailable/);
});
