import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { after, before, test } from 'node:test';
import { applyAdministrativeWitnessRequest, captureProvisionedAdministrativeWitnessState } from '../server/intake/administrative-witness-state.mjs';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { verifyFreshnessAdminBinding } from '../server/intake/freshness-admin-root-protocol.mjs';
import { buildExperimentalTwoDomainPlan } from '../server/intake/experimental-two-domain-root-transition.mjs';
import { createExperimentalSignedWitness, signedWitnessResponseBytes } from '../server/intake/experimental-signed-witness.mjs';

const previousNodeEnv = process.env.NODE_ENV;
const adminKeys = generateKeyPairSync('ed25519');
const witnessKeys = generateKeyPairSync('ed25519');
const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
before(() => { process.env.NODE_ENV = 'test'; });
after(() => { if (previousNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousNodeEnv; });

function binding(version, generationId, epochId) {
  const payload = { format: 1, installationId: 'install', storeId: 'main', rootVersion: version, table };
  const anchor = authorityAnchorSigningBytes(payload);
  const anchorDigest = createHash('sha256').update(anchor).digest('hex');
  const value = { installationId: 'install', storeId: 'main', generationId, epochId,
    apiId: 'abcde', certificateSha256: 'f'.repeat(64), anchorDigest, rootVersion: version };
  const bytes = mediatorBindingBytes(value);
  const bindingDigest = createHash('sha256').update(bytes).digest('hex');
  const publicKeyPem = adminKeys.publicKey.export({ type: 'spki', format: 'pem' });
  const bundle = { envelope: { payload, signature: sign(null, anchor, adminKeys.privateKey).toString('base64url') },
    binding: value, bindingSignature: sign(null, bytes, adminKeys.privateKey).toString('base64url'),
    expectedAnchorDigest: anchorDigest, expectedBindingDigest: bindingDigest,
    expectedRootVersion: version, publicKeyPem };
  return verifyFreshnessAdminBinding(Buffer.from(JSON.stringify(bundle)), { publicKeyPem,
    rootVersion: version, anchorDigest, bindingDigest, installationId: 'install', storeId: 'main',
    generationId, epochId });
}

function fixture() {
  const plan = buildExperimentalTwoDomainPlan({ kind: 'main',
    previous: binding('1', 'g1', 'e1'), pending: binding('2', 'g2', 'e2'),
    barrier: binding('2', 'g3', 'e3') });
  const state = captureProvisionedAdministrativeWitnessState({ format: 1,
    witnessId: 'witness-fixture', witnessVersion: '1', authorizationDigest: 'a'.repeat(64),
    operationId: plan.operationId, kind: plan.kind, plan, state: 'PROVISIONED', winner: null });
  return { plan, state };
}

function request(plan, kind, overrides = {}) {
  return { format: 1, request: kind, challenge: Buffer.alloc(32, 7).toString('base64url'),
    operationId: plan.operationId, kind: plan.kind, winner: kind === 'resolve' ? 'PENDING' : null,
    minimumWitnessVersion: '0', expectedRootVersion: plan.pending.rootVersion,
    expectedBindingDigest: plan.pending.digest, ...overrides };
}

test('ordinary requests cannot provision a missing witness record', () => {
  const { plan } = fixture();
  assert.throws(() => applyAdministrativeWitnessRequest({ current: null, request: request(plan, 'reserve') }), /unavailable/);
  assert.throws(() => captureProvisionedAdministrativeWitnessState({}), /unavailable/);
});

test('reserve, observe and resolution are monotonic and idempotent', () => {
  const { plan, state } = fixture();
  const reserved = applyAdministrativeWitnessRequest({ current: state, request: request(plan, 'reserve') });
  assert.equal(reserved.changed, true);
  assert.equal(reserved.nextState.witnessVersion, '2');
  assert.equal(reserved.response.state, 'PREPARED');
  assert.equal(reserved.response.generationId, plan.pending.generationId);

  const duplicate = applyAdministrativeWitnessRequest({ current: reserved.nextState,
    request: request(plan, 'reserve', { minimumWitnessVersion: '2' }) });
  assert.equal(duplicate.changed, false);
  const observed = applyAdministrativeWitnessRequest({ current: duplicate.nextState,
    request: request(plan, 'observe', { minimumWitnessVersion: '2' }) });
  assert.equal(observed.nextState.witnessVersion, '2');

  const resolved = applyAdministrativeWitnessRequest({ current: observed.nextState,
    request: request(plan, 'resolve', { minimumWitnessVersion: '2' }) });
  assert.equal(resolved.nextState.witnessVersion, '3');
  assert.equal(resolved.response.winner, 'PENDING');
  const same = applyAdministrativeWitnessRequest({ current: resolved.nextState,
    request: request(plan, 'resolve', { minimumWitnessVersion: '3' }) });
  assert.equal(same.changed, false);
  assert.throws(() => applyAdministrativeWitnessRequest({ current: resolved.nextState,
    request: request(plan, 'resolve', { winner: 'BARRIER' }) }), /unavailable/);
});

test('plan, challenge, minimum version and expected binding are mandatory', () => {
  const { plan, state } = fixture();
  for (const changed of [
    { operationId: '0'.repeat(64) }, { kind: 'dlq' }, { challenge: 'x'.repeat(43) },
    { minimumWitnessVersion: '2' }, { expectedRootVersion: '3' },
    { expectedBindingDigest: '0'.repeat(64) }, { unexpected: true },
  ]) assert.throws(() => applyAdministrativeWitnessRequest({ current: state,
    request: { ...request(plan, 'reserve'), ...changed } }), /unavailable/);
});

test('state core interoperates with the signed witness client without provisioning over the request path', async () => {
  const { plan, state: initial } = fixture();
  let durable = initial;
  const witness = createExperimentalSignedWitness({ plan, publicKey: witnessKeys.publicKey,
    witnessId: 'witness-fixture', exchange: async input => {
      const applied = applyAdministrativeWitnessRequest({ current: durable, request: input });
      durable = applied.nextState;
      return { response: applied.response,
        signature: sign(null, signedWitnessResponseBytes(applied.response), witnessKeys.privateKey).toString('base64url') };
    } });
  assert.equal((await witness.reserve(plan)).state, 'PREPARED');
  assert.equal((await witness.observe(plan.operationId)).state, 'PREPARED');
  const resolved = await witness.resolve({ operationId: plan.operationId, winner: 'BARRIER',
    rootVersion: plan.barrier.rootVersion, bindingDigest: plan.barrier.digest });
  assert.equal(resolved.winner, 'BARRIER');
  assert.equal(durable.witnessVersion, '3');
  assert.equal(durable.authorizationDigest, 'a'.repeat(64));
  await witness.closeAndWait();
});
