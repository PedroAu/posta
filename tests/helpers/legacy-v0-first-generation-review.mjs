// AC4 test-only recovery and signatures. The existing review test keeps its setup private.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, webcrypto } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { fileURLToPath } from 'node:url';
import { canonical, cutStatement, publicId, requireProof, sha, signStatement } from './legacy-v0-admin-contract.mjs';
import { authenticate, intentBody, ownerBody, scope, verifyIntent } from './legacy-v0-first-generation-contract.mjs';
import { openSyntheticConversionPlan } from './legacy-v0-conversion-seal.mjs';
import { createConversionAttempt, runConversion } from './legacy-v0-materialization-fixture.mjs';

const worker = fileURLToPath(new URL('./legacy-v0-review-witness.mjs', import.meta.url));
const { subtle } = webcrypto;
export const directory = (t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function invoke(dir, input) {
  const child = spawn(process.execPath, ['--no-warnings', worker], { cwd: dir, env: { TMPDIR: tmpdir() } });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; });
  child.stderr.on('data', bytes => { stderr += bytes; });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
    child.stdin.end(JSON.stringify(input));
  });
  assert.ok(!stderr);
  if (input.crashAt) {
    assert.ok(code === 42 && stdout === '');
    return null;
  }
  assert.ok(code === 0 && stdout.length <= 1024);
  return JSON.parse(stdout);
}

export async function reviewLab(t) {
  const dir = directory(t, 'posta-v0-witness-');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pins = await invoke(dir, { action: 'initialize', custodian: publicId(publicKey) });
  assert.ok(pins.custodian === publicId(publicKey) && pins.custodian !== pins.witness);
  return {
    dir, pins,
    sign: body => ({ body, signature: signStatement(body, privateKey) }),
    record: (request, crashAt) => invoke(dir, { action: 'record', request, crashAt }),
    lookup: request => invoke(dir, { action: 'lookup', request }),
  };
}

function identity(dir, file) {
  const stat = lstatSync(join(dir, file), { bigint: true });
  requireProof(stat.isFile() && stat.nlink === 1n && (stat.mode & 0o777n) === 0o400n);
  requireProof(!['-wal', '-shm', '-journal'].some(suffix => readdirSync(dir).includes(file + suffix)));
  return sha(canonical([String(stat.dev), String(stat.ino), String(stat.size)]));
}

async function assemble(t, authority, archiveKey) {
  const pair = createConversionAttempt(t);
  const { attempt, dir } = pair;
  const slot = authority.pins.slot;
  const contract = await openSyntheticConversionPlan();
  const file = name => readFileSync(join(dir, name));
  const offline = directory(t, 'posta-v0-recovery-review-');
  const at = new Date().toISOString();
  const cutIntent = canonical(['POSTA_TEST_CAPTURE_V1', slot, attempt, at, contract.sha256]);
  const marker = join(offline, 'cut-intent');
  writeFileSync(marker, cutIntent, { flag: 'wx', mode: 0o400, flush: true });
  const sourceId = identity(dir, 'source.sqlite');
  const sourceHash = sha(file('source.sqlite'));
  requireProof(pair.source.digest === sourceHash);
  const source = new DatabaseSync(join(dir, 'source.sqlite'), { readOnly: true });
  try { requireProof(contract.checkSource(source)); } finally { source.close(); }

  // The archive must contain this cut, not the inert credential fixture.
  const archive = join(offline, 'history.gcm');
  const restored = join(offline, 'restored.sqlite');
  const restoration = randomUUID();
  const key = archiveKey
    ? await subtle.importKey('raw', archiveKey, 'AES-GCM', false, ['encrypt', 'decrypt'])
    : await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const additionalData = Buffer.from(canonical(['POSTA_TEST_RESTORE_V1', slot, attempt, at, sourceId, sourceHash, contract.sha256]));
  const iv = randomBytes(12);
  const encrypted = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, file('source.sqlite'));
  writeFileSync(archive, Buffer.concat([iv, Buffer.from(encrypted)]), { flag: 'wx', mode: 0o400 });
  const refs = { pair, offline, slot, at, sourceId, sourceHash, restoration };
  const { recover, observe } = observer(refs, contract, key);
  writeFileSync(restored, await recover(), { flag: 'wx', mode: 0o400 });
  assert.equal((await runConversion(pair)).result, 'created');
  const request = authority.sign(await observe());
  return { request, observe, candidate: join(dir, 'candidate.sqlite'), refs: archiveKey ? refs : undefined };
}

// Recheck the exact same evidence after losing the entire custodian process.
// The restored observer has neither a signing key nor a conversion entrypoint.
export async function restoreObserver(refs, archiveKey) {
  const key = await subtle.importKey('raw', archiveKey, 'AES-GCM', false, ['decrypt']);
  const { observe } = observer(refs, await openSyntheticConversionPlan(), key);
  return { observe };
}

function observer({ pair, offline, slot, at, sourceId, sourceHash, restoration }, contract, key) {
  const { attempt, dir } = pair;
  const file = name => readFileSync(join(dir, name));
  const cutIntent = canonical(['POSTA_TEST_CAPTURE_V1', slot, attempt, at, contract.sha256]);
  const marker = join(offline, 'cut-intent');
  const archive = join(offline, 'history.gcm');
  const restored = join(offline, 'restored.sqlite');
  const additionalData = Buffer.from(canonical(['POSTA_TEST_RESTORE_V1', slot, attempt, at, sourceId, sourceHash, contract.sha256]));
  const recover = async () => {
    const image = readFileSync(archive);
    return Buffer.from(await subtle.decrypt({ name: 'AES-GCM', iv: image.subarray(0, 12), additionalData },
      key, image.subarray(12)));
  };
  async function observe() {
    requireProof(readFileSync(marker, 'utf8') === cutIntent);
    requireProof(identity(dir, 'source.sqlite') === sourceId && sha(file('source.sqlite')) === sourceHash);
    requireProof(sha(await recover()) === sourceHash && sha(readFileSync(restored)) === sourceHash);
    const restoredId = identity(offline, 'restored.sqlite');
    const targetId = identity(dir, 'candidate.sqlite');
    const targetHash = sha(file('candidate.sqlite'));
    requireProof((await runConversion(pair, 'reconcile')).result === 'reconciled');
    const history = new DatabaseSync(restored, { readOnly: true });
    const target = new DatabaseSync(join(dir, 'candidate.sqlite'), { readOnly: true });
    try { requireProof(contract.checkDestination(history, target, pair.witness)); }
    finally { history.close(); target.close(); }
    return cutStatement({
      slot, attempt, at, sourceId, sourceHash, restoration, restoredId, restoredHash: sha(readFileSync(restored)),
      targetId, targetHash, archiveHash: sha(readFileSync(archive)), intentHash: sha(file('intent.json')),
      preparedHash: sha(file('prepared.json')), verifiedHash: sha(file('verified.json')),
    });
  }
  return { recover, observe };
}

export async function prepare(t, owner, archiveKey) {
  const reviewer = await reviewLab(t);
  const evidence = await assemble(t, reviewer, archiveKey);
  const { request } = evidence;
  await reviewer.record(request);
  const review = await reviewer.lookup(request);
  const pins = { ...reviewer.pins, owner: publicId(owner.publicKey), observed: await evidence.observe() };
  const key = randomBytes(32);
  t.after(() => key.fill(0));
  const input = { request, review, candidate: sha(readFileSync(evidence.candidate)),
    identity: [...scope, randomUUID(), randomUUID(), 'lab-v0-1'], keyHash: sha(key) };
  function sign(authority) {
    pins.authority = authority;
    input.ownerSignature = signStatement(ownerBody(input, pins), owner.privateKey);
    const intent = reviewer.sign(intentBody(input, pins));
    input.intentSignature = intent.signature;
    input.t = authenticate(pins.custodian, intent.body, intent.signature);
    verifyIntent(input, pins);
    return input;
  }
  return { pins, key, reviewer, evidence, sign };
}
