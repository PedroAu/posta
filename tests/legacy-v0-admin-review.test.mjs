// Story 1.1.2. A synthetic custodian and a separate process attest only
// the review package. No operator signature, baseline or selection is issued.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, webcrypto } from 'node:crypto';
import { copyFileSync, lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonical, cutStatement, inspectReview, publicId, requireProof, sha, signStatement } from './helpers/legacy-v0-admin-contract.mjs';
import { openSyntheticConversionPlan } from './helpers/legacy-v0-conversion-seal.mjs';
import { createConversionAttempt, runConversion } from './helpers/legacy-v0-materialization-fixture.mjs';

const worker = fileURLToPath(new URL('./helpers/legacy-v0-review-witness.mjs', import.meta.url));
const { subtle } = webcrypto;
const directory = (t, prefix) => {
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

async function lab(t) {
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

async function assemble(t, authority) {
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
  const key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const additionalData = Buffer.from(canonical(['POSTA_TEST_RESTORE_V1', slot, attempt, at, sourceId, sourceHash, contract.sha256]));
  const iv = randomBytes(12);
  const encrypted = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, file('source.sqlite'));
  writeFileSync(archive, Buffer.concat([iv, Buffer.from(encrypted)]), { flag: 'wx', mode: 0o400 });
  const recover = async () => {
    const image = readFileSync(archive);
    return Buffer.from(await subtle.decrypt({ name: 'AES-GCM', iv: image.subarray(0, 12), additionalData },
      key, image.subarray(12)));
  };
  writeFileSync(restored, await recover(), { flag: 'wx', mode: 0o400 });
  assert.equal((await runConversion(pair)).result, 'created');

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
  const request = authority.sign(await observe());
  // Every consultation uses the separate process and compares live local
  // evidence with a copy of the statement held outside the witness DB.
  async function review() {
    try {
      const current = await observe();
      return inspectReview(request, await authority.lookup(request), authority.pins, current);
    } catch { return inspectReview(null, null, authority.pins, null); }
  }
  return { request, review, dir, archive, restored, marker };
}

function check(report, matched) {
  assert.deepEqual(report, {
    result: matched ? 'fixture_evidence_matched' : 'unknown', state: 'UNKNOWN', decision: 'PENDING_OWNER',
    authenticatedHistory: false, baselineAccepted: false, selection: false, migrationSourceEligible: false,
    activationPermitted: false, ack: false, send: false,
  });
}

test('V13/V16/V17: exact cut, encrypted restore, new-process lookup after lost reply, no owner approval', async t => {
  const authority = await lab(t);
  const evidence = await assemble(t, authority);
  const { request } = evidence;
  assert.ok(!/example\.invalid|password|token|signing_key|sqlite|@|\//i.test(request.body));
  assert.equal(await authority.lookup(request), null);
  await authority.record(request, 'after-commit');
  check(await evidence.review(), true);
  const reply = await authority.lookup(request);
  assert.deepEqual(await authority.record(request), reply);
  const other = await lab(t);
  assert.equal(await other.record(request), null);
  check(inspectReview(request, reply, { ...authority.pins, witness: other.pins.witness }, request.body), false);
  check(inspectReview(request, reply, authority.pins, request.body + ' '), false);
  check(inspectReview(request, { ...reply, signature: request.signature }, authority.pins, request.body), false);
  for (const file of [evidence.marker, evidence.archive, evidence.restored, join(evidence.dir, 'candidate.sqlite')]) {
    const bytes = readFileSync(file);
    renameSync(file, file + '.offline');
    // Rotate only the physical identity of the two SQLite images, keeping
    // the original inode allocated. Mutate the other two by one byte.
    if (file === evidence.archive || file === evidence.marker) bytes[bytes.length - 1] ^= 1;
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o400 });
    check(await evidence.review(), false);
    rmSync(file);
    renameSync(file + '.offline', file);
  }
  check(await evidence.review(), true);
});

test('V13/V14/V17: noncanonical or forged authority claims refused, only one contender wins, rollback blocks resigning', async t => {
  const authority = await lab(t);
  const first = await assemble(t, authority);
  const second = await assemble(t, authority);
  const db = join(authority.dir, 'slot.sqlite');
  const old = join(authority.dir, 'old.sqlite');
  copyFileSync(db, old);
  const body = first.request.body;
  for (const invalid of [body.trimEnd(), body + ' ', body.replace('PENDING_OWNER', 'APPROVED'),
    body.replace('HISTORY_NOT_AUTHENTICATED', 'AUTHENTICATED'), body.replace('LAB_SELECTION_OBSERVED_EMPTY', 'UNKNOWN'),
    body.replace('NO_WAL_SHM_JOURNAL', 'WAL_CHANGED'), canonical([...JSON.parse(body), 'predecessor'])]) {
    assert.equal(await authority.record(authority.sign(invalid)), null);
  }
  assert.equal(await authority.record({ ...first.request, signature: second.request.signature }), null);
  const contenders = [first, second];
  const results = await Promise.all(contenders.map(c => authority.record(c.request)));
  assert.equal(results.filter(Boolean).length, 1);
  const winner = contenders[results.findIndex(Boolean)];
  const loser = contenders.find(c => c !== winner);
  check(await winner.review(), true);
  check(await loser.review(), false);
  assert.equal(await authority.record(loser.request), null);
  copyFileSync(old, db);
  check(await winner.review(), false);
  assert.equal(await authority.record(winner.request), null);
  assert.equal(await authority.record(loser.request), null);
});

test('V15/V16: interruption before witness commit preserves a claim, no blind second signature', async t => {
  const authority = await lab(t);
  const evidence = await assemble(t, authority);
  await authority.record(evidence.request, 'before-commit');
  assert.ok(readdirSync(authority.dir).includes('reservation'));
  check(await evidence.review(), false);
  assert.equal(await authority.record(evidence.request), null);
  assert.equal(await authority.lookup(evidence.request), null);
});
