// Story 1.1.2. Detached synthetic statements. There is deliberately no
// approval, genesis, authenticated predecessor or selection vocabulary.
import { createHash, createPublicKey, sign, verify } from 'node:crypto';

const cutDomain = 'POSTA_TEST_V0_CUT_V1';
const witnessDomain = 'POSTA_TEST_V0_REVIEW_WITNESS_V1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hash = /^[a-f0-9]{64}$/;
const plan = 'e69c15b9d009f460e3a9c8f5bf57f88df3c0cee3d3b32c9e474c9b4759ebb9c7';
export const sha = data => createHash('sha256').update(data).digest('hex');
export const canonical = values => JSON.stringify(values) + '\n';
export const requireProof = ok => { if (!ok) throw new Error('synthetic_review_unavailable'); };
export const publicId = key => key.export({ type: 'spki', format: 'der' }).toString('hex');

function fields(bytes) {
  requireProof(typeof bytes === 'string' && bytes.length < 4096);
  const values = JSON.parse(bytes);
  requireProof(Array.isArray(values) && values.every(v => typeof v === 'string') && canonical(values) === bytes);
  return values;
}

export function cutStatement({ slot, attempt, at, sourceId, sourceHash, archiveHash, restoration,
  restoredId, restoredHash, targetId, targetHash, intentHash, preparedHash, verifiedHash }) {
  requireProof([slot, attempt, restoration].every(id => typeof id === 'string' && uuid.test(id)) &&
    new Set([slot, attempt, restoration]).size === 3);
  requireProof(typeof at === 'string' && new Date(at).toISOString() === at);
  const hashes = [sourceId, sourceHash, archiveHash, restoredId, restoredHash, targetId, targetHash,
    intentHash, preparedHash, verifiedHash];
  requireProof(hashes.every(value => typeof value === 'string' && hash.test(value)) &&
    sourceHash === restoredHash && new Set(hashes).size === hashes.length - 1);
  const reviewDue = new Date(Date.parse(at) + 30 * 86_400_000).toISOString();
  return canonical([cutDomain, slot, attempt, at, restoration, plan, ...hashes, reviewDue,
    'LEGACY_UNANCHORED', 'LAB_QUIESCENT_NO_INGRESS', 'NO_WAL_SHM_JOURNAL',
    'REVIEW_IN_30_DAYS_NO_AUTO_DELETE', 'LAB_SELECTION_OBSERVED_EMPTY',
    'HISTORY_NOT_AUTHENTICATED', 'PENDING_OWNER']);
}

export function signStatement(body, privateKey) {
  requireProof(privateKey.asymmetricKeyType === 'ed25519' && privateKey.type === 'private');
  return sign(null, Buffer.from(body), privateKey).toString('hex');
}

function check(body, signature, publicHex) {
  requireProof(typeof signature === 'string' && /^[a-f0-9]{128}$/.test(signature));
  const key = createPublicKey({ key: Buffer.from(publicHex, 'hex'), type: 'spki', format: 'der' });
  requireProof(key.asymmetricKeyType === 'ed25519' && publicId(key) === publicHex &&
    verify(null, Buffer.from(body), key, Buffer.from(signature, 'hex')));
}

export function verifyCut({ body, signature }, slot, custodian) {
  const [, observed, attempt, at, restoration, , sourceId, sourceHash, archiveHash, restoredId,
    restoredHash, targetId, targetHash, intentHash, preparedHash, verifiedHash] = fields(body);
  requireProof(slot === observed && body === cutStatement({ slot, attempt, at, restoration,
    sourceId, sourceHash, archiveHash, restoredId, restoredHash, targetId, targetHash,
    intentHash, preparedHash, verifiedHash }));
  check(body, signature, custodian);
  return sha(canonical([body, signature]));
}

export function witnessStatement(slot, cut, custodian, witness) {
  requireProof(custodian !== witness && uuid.test(slot) && hash.test(cut));
  return canonical([witnessDomain, slot, 'EMPTY_REVIEW_SLOT_0', 'RECORDED_1', cut,
    sha(custodian), sha(witness), 'PENDING_OWNER']);
}

export function inspectReview(request, reply, pins, independentlyObservedBody) {
  let result = 'unknown';
  try {
    const { slot, custodian, witness } = pins;
    const cut = verifyCut(request, slot, custodian);
    requireProof(request.body === independentlyObservedBody &&
      reply.body === witnessStatement(slot, cut, custodian, witness));
    check(reply.body, reply.signature, witness);
    result = 'fixture_evidence_matched';
  } catch { /* Missing, replayed or conflicting evidence remains unknown. */ }
  return Object.freeze({ result, state: 'UNKNOWN', decision: 'PENDING_OWNER', authenticatedHistory: false,
    baselineAccepted: false, selection: false, migrationSourceEligible: false,
    activationPermitted: false, ack: false, send: false });
}
