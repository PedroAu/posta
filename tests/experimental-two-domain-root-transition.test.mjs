import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { after, before, test } from 'node:test';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { verifyFreshnessAdminBinding } from '../server/intake/freshness-admin-root-protocol.mjs';
import { buildExperimentalTwoDomainPlan, createExperimentalTwoDomainTransition } from '../server/intake/experimental-two-domain-root-transition.mjs';

const key = generateKeyPairSync('ed25519');
const originalNodeEnv = process.env.NODE_ENV;
before(() => { process.env.NODE_ENV = 'test'; });
after(() => { if (originalNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalNodeEnv; });
const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
function binding(version, generation, epoch) {
  const payload = { format: 1, installationId: 'install', storeId: 'main', rootVersion: version, table };
  const anchor = authorityAnchorSigningBytes(payload), anchorDigest = createHash('sha256').update(anchor).digest('hex');
  const value = { installationId: 'install', storeId: 'main', generationId: generation, epochId: epoch,
    apiId: 'abcde', certificateSha256: 'f'.repeat(64), anchorDigest, rootVersion: version };
  const bytes = mediatorBindingBytes(value), bindingDigest = createHash('sha256').update(bytes).digest('hex');
  const publicKeyPem = key.publicKey.export({ type: 'spki', format: 'pem' });
  const bundle = { envelope: { payload, signature: sign(null, anchor, key.privateKey).toString('base64url') },
    binding: value, bindingSignature: sign(null, bytes, key.privateKey).toString('base64url'),
    expectedAnchorDigest: anchorDigest, expectedBindingDigest: bindingDigest,
    expectedRootVersion: version, publicKeyPem };
  return verifyFreshnessAdminBinding(Buffer.from(JSON.stringify(bundle)), { publicKeyPem,
    rootVersion: version, anchorDigest, bindingDigest, installationId: 'install', storeId: 'main',
    generationId: generation, epochId: epoch });
}

function fixture({ advance = 'NEXT_VISIBLE', recovery = 'BARRIER_VISIBLE', loseResolve = false } = {}) {
  const previous = binding('1', 'g1', 'e1'), pending = binding('2', 'g2', 'e2'), barrier = binding('2', 'g3', 'e3');
  const plan = buildExperimentalTwoDomainPlan({ kind: 'main', previous, pending, barrier });
  let witnessState, resolves = 0, advances = 0, barriers = 0;
  const snapshot = () => Object.freeze({ operationId: plan.operationId, state: witnessState?.state ?? 'PREPARED',
    winner: witnessState?.winner ?? null, clean: false, admission: false, ack: false, send: false });
  const witness = {
    async reserve(value) { assert.equal(value, plan); witnessState ??= { state: 'PREPARED', winner: null }; return snapshot(); },
    async observe(operationId) { assert.equal(operationId, plan.operationId); if (!witnessState) throw new Error('absent'); return snapshot(); },
    async resolve(value) {
      resolves++;
      const identity = value.winner === 'PENDING' ? plan.pending : plan.barrier;
      assert.deepEqual(value, { operationId: plan.operationId, winner: value.winner,
        rootVersion: identity.rootVersion, bindingDigest: identity.digest });
      witnessState = { state: 'RESOLVED', winner: value.winner };
      if (loseResolve) throw new Error('response lost');
    },
  };
  const administrator = {
    async advance(a, b) { advances++; assert.equal(a, previous); assert.equal(b, pending); return { transport: 'UNKNOWN' }; },
    async observeAdvance(a, b) { assert.equal(a, previous); assert.equal(b, pending); return { transport: 'RESPONSE_RECEIVED', status: advance }; },
  };
  const recoveryAdministrator = {
    async observeAdvance(a, b) { assert.equal(a, previous); assert.equal(b, pending); return { transport: 'RESPONSE_RECEIVED', status: advance }; },
    async installRecoveryBarrier(a, p, b) { barriers++; assert.equal(a, previous); assert.equal(p, pending); assert.equal(b, barrier); return { transport: 'UNKNOWN' }; },
    async observeRecovery(a, p, b) { assert.equal(a, previous); assert.equal(p, pending); assert.equal(b, barrier); return { transport: 'RESPONSE_RECEIVED', status: recovery }; },
  };
  return { plan, witness, administrator, recoveryAdministrator,
    counters: () => ({ resolves, advances, barriers }), seed(value) { witnessState = value; } };
}

test('two-domain transition resolves the pending root only after atomic observation', async () => {
  const f = fixture();
  const transition = createExperimentalTwoDomainTransition(f);
  assert.deepEqual(await transition.start(), { status: 'RESOLVED', winner: 'PENDING', operationId: f.plan.operationId,
    clean: false, admission: false, ack: false, send: false });
  assert.deepEqual(f.counters(), { resolves: 1, advances: 1, barriers: 0 });
  assert.equal(transition.status().finished, true);
  await assert.rejects(transition.recover(), /unavailable/);
});

test('previous snapshot requires the competing barrier and selects its observed winner', async () => {
  const f = fixture({ advance: 'PREVIOUS_VISIBLE', recovery: 'BARRIER_VISIBLE' });
  const transition = createExperimentalTwoDomainTransition(f);
  assert.equal((await transition.start()).status, 'UNCERTAIN');
  assert.deepEqual(f.counters(), { resolves: 0, advances: 1, barriers: 0 });
  const result = await transition.recover();
  assert.equal(result.status, 'RESOLVED');
  assert.equal(result.winner, 'BARRIER');
  assert.deepEqual(f.counters(), { resolves: 1, advances: 1, barriers: 1 });
});

test('lost witness response is reconciled and divergence stays durably uncertain', async () => {
  const lost = fixture({ loseResolve: true });
  assert.equal((await createExperimentalTwoDomainTransition(lost).start()).winner, 'PENDING');
  const divergent = fixture({ advance: 'DIVERGED' });
  const transition = createExperimentalTwoDomainTransition(divergent);
  assert.deepEqual(await transition.start(), { status: 'UNCERTAIN', operationId: divergent.plan.operationId,
    clean: false, admission: false, ack: false, send: false });
  assert.deepEqual(divergent.counters(), { resolves: 0, advances: 1, barriers: 0 });
  assert.equal(transition.status().finished, false);
});

test('cold recovery observes the durable witness and never redispatches a resolved transition', async () => {
  const f = fixture();
  f.seed({ state: 'RESOLVED', winner: 'BARRIER' });
  const result = await createExperimentalTwoDomainTransition(f).recover();
  assert.equal(result.winner, 'BARRIER');
  assert.deepEqual(f.counters(), { resolves: 0, advances: 0, barriers: 0 });
});

test('cold recovery of a prepared transition observes DynamoDB without repeating advance', async () => {
  const f = fixture();
  f.seed({ state: 'PREPARED', winner: null });
  const result = await createExperimentalTwoDomainTransition(f).recover();
  assert.equal(result.winner, 'PENDING');
  assert.deepEqual(f.counters(), { resolves: 1, advances: 0, barriers: 0 });
});

test('operation identity is deterministic and a copied plan is not trusted', () => {
  const first = binding('1', 'g1', 'e1'), pending = binding('2', 'g2', 'e2'), barrier = binding('2', 'g3', 'e3');
  const one = buildExperimentalTwoDomainPlan({ kind: 'main', previous: first, pending, barrier });
  const two = buildExperimentalTwoDomainPlan({ kind: 'main', previous: first, pending, barrier });
  assert.equal(one.operationId, two.operationId);
  assert.throws(() => createExperimentalTwoDomainTransition({ plan: { ...one }, witness: {
    reserve() {}, observe() {}, resolve() {},
  }, administrator: { advance() {}, observeAdvance() {} },
  recoveryAdministrator: { observeAdvance() {}, installRecoveryBarrier() {}, observeRecovery() {} } }), /unavailable/);
  const shared = { advance() {}, observeAdvance() {}, installRecoveryBarrier() {}, observeRecovery() {} };
  assert.throws(() => createExperimentalTwoDomainTransition({ plan: one,
    witness: { reserve() {}, observe() {}, resolve() {} }, administrator: shared,
    recoveryAdministrator: shared }), /unavailable/);
});

test('plan and transition fail closed outside the laboratory context', () => {
  const prior = process.env.NODE_ENV;
  const previous = binding('1', 'g1', 'e1'), pending = binding('2', 'g2', 'e2'), barrier = binding('2', 'g3', 'e3');
  try {
    process.env.NODE_ENV = 'production';
    assert.throws(() => buildExperimentalTwoDomainPlan({ kind: 'main', previous, pending, barrier }), /unavailable/);
    process.env.NODE_ENV = 'test';
    const plan = buildExperimentalTwoDomainPlan({ kind: 'main', previous, pending, barrier });
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic';
    assert.throws(() => createExperimentalTwoDomainTransition({ plan, witness: {}, administrator: {}, recoveryAdministrator: {} }), /unavailable/);
  } finally {
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    if (prior === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prior;
  }
});
