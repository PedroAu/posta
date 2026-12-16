// Exact AC4 laboratory byte strings. Trusted pins come from the test controller,
// never from the SQLite image or an alleged genesis.
import { createPublicKey, verify } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { canonical, inspectReview, publicId, requireProof, sha, verifyCut } from './legacy-v0-admin-contract.mjs';
import { plan } from './legacy-v0-first-generation-checkpoint.mjs';

const hash = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const scope = ['synthetic-first-generation', 'synthetic-tenant', 'main'];

export function authenticate(pin, body, signature) {
  const key = createPublicKey({ key: Buffer.from(pin, 'hex'), type: 'spki', format: 'der' });
  requireProof(key.asymmetricKeyType === 'ed25519' && publicId(key) === pin && typeof signature === 'string' &&
    /^[a-f0-9]{128}$/.test(signature) && verify(null, Buffer.from(body), key, Buffer.from(signature, 'hex')));
  return sha(canonical([body, signature]));
}

export function ownerBody(input, pins) {
  const { request, review, identity } = input;
  const { custodian, witness, owner, authority, slot, observed } = pins;
  const ids = [custodian, witness, owner, authority];
  requireProof(new Set(ids).size === 4 && inspectReview(request, review, pins, observed).result === 'fixture_evidence_matched');
  const cut = verifyCut(request, slot, custodian);
  const fields = JSON.parse(observed);
  const attempt = fields[2], candidate = fields[12];
  const receipt = authenticate(witness, review.body, review.signature);
  requireProof(identity.length === 6 && scope.every((s, i) => s === identity[i]) && identity[5] === 'lab-v0-1' &&
    identity[3] !== identity[4] && identity.slice(3, 5).every(id => typeof id === 'string' && uuid.test(id)) &&
    hash.test(candidate) && candidate === input.candidate);
  return canonical(['POSTA_TEST_V0_OWNER_V1', slot, attempt, cut, receipt, candidate, ...ids.map(sha),
    ...identity, plan.planSha256, 'HISTORY_NOT_AUTHENTICATED', 'LAB_BASELINE_ONLY']);
}

export function intentBody(input, pins) {
  const body = ownerBody(input, pins);
  const u = authenticate(pins.owner, body, input.ownerSignature);
  requireProof(typeof input.keyHash === 'string' && hash.test(input.keyHash));
  return canonical(['POSTA_TEST_V0_INTENT_V1', ...JSON.parse(body).slice(1, -2), u, input.keyHash]);
}

export function verifyIntent(input, pins) {
  requireProof(input.t === authenticate(pins.custodian, intentBody(input, pins), input.intentSignature));
}

export function fileBody(input) {
  const { commitment, snapshot, position, version } = input.genesis;
  const [dev, ino, size, digest] = input.file;
  requireProof(position === '0' && version === '1' && input.file.length === 4 &&
    [dev, ino, size].every(n => typeof n === 'string' && /^(0|[1-9][0-9]*)$/.test(n)) &&
    [commitment, snapshot, digest].every(h => typeof h === 'string' && hash.test(h)));
  return canonical(['POSTA_TEST_V0_FILE_V1', ...input.identity, input.t, commitment, snapshot, ...input.file]);
}

export function verifyFile(input, pins) {
  verifyIntent(input, pins);
  requireProof(input.f === authenticate(pins.custodian, fileBody(input), input.fileSignature));
}

export function image(file) {
  const stat = lstatSync(file, { bigint: true });
  requireProof(stat.isFile() && stat.nlink === 1n && (stat.mode & 0o777n) === 0o400n &&
    !['-journal', '-wal', '-shm'].some(suffix => readdirSync(new URL('.', file)).includes('main.sqlite' + suffix)));
  return [String(stat.dev), String(stat.ino), String(stat.size), sha(readFileSync(file))];
}

export function current(nonce, revision, t, f) {
  requireProof(typeof nonce === 'string' && hash.test(nonce) && [0, 1, 2].includes(revision) &&
    (revision === 0 ? t === '-' : hash.test(t)) && (revision === 2 ? hash.test(f) : f === '-'));
  return canonical(['POSTA_TEST_V0_CURRENT_V1', ...scope, nonce, String(revision), ['EMPTY', 'RESERVED', 'BOUND'][revision], t, f]);
}
