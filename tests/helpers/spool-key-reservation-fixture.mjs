import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { frame } from '../../server/intake/envelope.mjs';
import { canonicalOperationalSpoolKeyRegistryBytes, operationalSpoolKeyRegistrySigningBytes } from '../../server/intake/operational-spool-key-registry.mjs';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export function createSpoolKeyReservationFixture(options = {}) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('fixture unavailable');
  const pair = options.pair ?? generateKeyPairSync('ed25519');
  const keys = options.keys ?? { payload: randomBytes(32), dedup: randomBytes(32) };
  const installationId = options.installationId ?? 'installation-a';
  const entries = ['payload', 'dedup'].map(purpose => ({ purpose, keyId: `${purpose}-key`, epochId: `${purpose}-epoch`,
    materialCommitment: createHmac('sha256', keys[purpose]).update(frame(['posta/key-material-commitment/v1', installationId])).digest('hex'), firstGenerationId: 'generation' }));
  const payload = { protocol: 'POSTA_SPOOL_KEY_REGISTRY_V1', registryId: 'registry', installationId, storeId: 'spool', version: '0', previousDigest: null,
    generationId: 'generation', epochId: 'generation-epoch', policyVersion: 'policy', authorityDomainId: 'fixture-domain', objectId: `registry-${installationId}`, witnessId: 'fixture-witness', observerKeySha256: 'a'.repeat(64), entries,
    nonceHead: { position: '0', version: '2', commitment: 'b'.repeat(64), snapshot: 'c'.repeat(64) } };
  const registry = canonicalOperationalSpoolKeyRegistryBytes({ payload, signature: sign(null, operationalSpoolKeyRegistrySigningBytes(payload), pair.privateKey).toString('base64url') });
  const input = { table: { account: '620444453976', region: 'us-east-2', tableName: 'posta_spool_registry_fixture', tableId: '00000000-0000-4000-8000-000000000001' },
    root: { protocol: 'POSTA_SPOOL_KEY_ROOT_V1', authorityDomainId: 'fixture-domain', signerSha256: sha(pair.publicKey.export({ type: 'spki', format: 'der' })), witnessPinsSha256: options.witnessPinsSha256 ?? 'd'.repeat(64), phase: 'ACTIVE' },
    globalHead: options.globalHead ?? { version: '0', digest: 'e'.repeat(64) },
    operationId: options.operationId ?? '00000000-0000-4000-8000-000000000001',
    registryRecords: [registry], administrativePublicKey: pair.publicKey,
    materialFingerprints: ['payload', 'dedup'].map(purpose => ({ purpose, materialSha256: sha(keys[purpose]) })) };
  return { input, pair, keys };
}
