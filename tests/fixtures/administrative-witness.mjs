import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { captureProvisionedAdministrativeWitnessState } from '../../server/intake/administrative-witness-state.mjs';
import { authorityAnchorSigningBytes } from '../../server/intake/signed-authority-anchor.mjs';
import { mediatorBindingBytes } from '../../server/intake/mediator-composition-candidate.mjs';
import { verifyFreshnessAdminBinding } from '../../server/intake/freshness-admin-root-protocol.mjs';
import { buildExperimentalTwoDomainPlan } from '../../server/intake/experimental-two-domain-root-transition.mjs';

const adminKeys = generateKeyPairSync('ed25519');
const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };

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

export function fixtureAdministrativeWitness() {
  const plan = buildExperimentalTwoDomainPlan({ kind: 'main',
    previous: binding('1', 'g1', 'e1'), pending: binding('2', 'g2', 'e2'),
    barrier: binding('2', 'g3', 'e3') });
  const state = captureProvisionedAdministrativeWitnessState({ format: 1,
    witnessId: 'witness-fixture', witnessVersion: '1', authorizationDigest: 'a'.repeat(64),
    operationId: plan.operationId, kind: plan.kind, plan, state: 'PROVISIONED', winner: null });
  return { plan, state };
}

export function requestAdministrativeWitness(plan, kind, overrides = {}) {
  return { format: 1, request: kind, challenge: Buffer.alloc(32, 7).toString('base64url'),
    operationId: plan.operationId, kind: plan.kind, winner: kind === 'resolve' ? 'PENDING' : null,
    minimumWitnessVersion: '0', expectedRootVersion: plan.pending.rootVersion,
    expectedBindingDigest: plan.pending.digest, ...overrides };
}
