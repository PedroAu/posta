import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, webcrypto } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectSyntheticV0, parseColumnMap, typedSyntheticBags } from './helpers/legacy-v0-synthetic-harness.mjs';

const pin = '8432270099478691c666937c85f15ed33237d99180d5dc56a030edfac2718181';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => readFileSync(new URL('../' + path, import.meta.url));
const prefix = 'docs/qa/story-1-1-2-v0-';
const plan = read(prefix + 'fixture-plan-20261215.json');
const worker = fileURLToPath(new URL('./helpers/legacy-v0-vault-fixture.mjs', import.meta.url));

function checkPlan(bytes) {
  if (sha(bytes) !== pin) return false;
  const parsed = JSON.parse(bytes);
  return Object.keys(parsed.migrationSources).length === 18 &&
    Object.entries({ ...parsed.artifacts, ...parsed.migrationSources }).every(([path, expected]) => sha(read(path)) === expected);
}

function run(root, action, accepted = true, seal = pin) {
  const child = spawnSync(process.execPath, ['--no-warnings', worker, action, seal], {
    cwd: root, encoding: 'utf8', env: { TMPDIR: tmpdir() },
  });
  assert.ok(child.stderr === '');
  assert.equal(child.status, accepted ? 0 : 1);
  assert.ok(child.stdout === (accepted ? 'fixture_only' : 'closed'));
}

function make(t) {
  assert.ok(checkPlan(plan));
  const root = mkdtempSync(join(tmpdir(), 'posta-v0-vault-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['archive', 'restore', 'authority']) mkdirSync(join(root, name), { mode: 0o700 });
  run(root, 'prepare');
  // Simulate a stopped producer and an offline source. No plaintext is
  // passed to the restoring process. Keep the original inode allocated.
  renameSync(join(root, 'fixture.sqlite'), join(root, 'offline.sqlite'));
  return root;
}

function identity(path) {
  const stat = lstatSync(path, { bigint: true });
  assert.ok(stat.isFile() && stat.nlink === 1n && (stat.mode & 0o777n) === 0o600n);
  return { device: String(stat.dev), inode: String(stat.ino), size: String(stat.size) };
}

// Independent verifier uses Web Crypto rather than the worker's stream API.
async function verify(root) {
  const file = path => readFileSync(join(root, path));
  const attempt = file('authority/attempt').toString();
  const key = await webcrypto.subtle.importKey('raw', file('authority/key'), 'AES-GCM', false, ['decrypt']);
  async function decrypt(path, label) {
    const bytes = file(path);
    return Buffer.from(await webcrypto.subtle.decrypt({
      name: 'AES-GCM', iv: bytes.subarray(0, 12),
      additionalData: Buffer.from(JSON.stringify(['POSTA_V0_FIXTURE_VAULT_V1', pin, attempt, label])),
    }, key, bytes.subarray(12)));
  }
  const reference = JSON.parse(await decrypt('archive/reference', 'reference'));
  const receipt = JSON.parse(await decrypt('restore/receipt', 'restored'));
  const restored = join(root, 'restore/history.sqlite');
  const source = identity(join(root, 'offline.sqlite'));
  const target = identity(restored);
  assert.deepEqual(reference.source, source);
  assert.deepEqual(receipt.restored, target);
  assert.ok(target.device !== source.device || target.inode !== source.inode);
  assert.ok(reference.attempt === attempt && receipt.attempt === attempt &&
    typeof receipt.restoration === 'string' && receipt.restoration !== attempt &&
    reference.plan === pin && receipt.referenceDigest === sha(file('archive/reference')) &&
    reference.reviewDays === 30 && reference.automaticDeletion === false);
  const digest = sha(file('offline.sqlite'));
  assert.ok([reference.sourceDigest, receipt.sourceDigest, sha(await decrypt('archive/history', 'history')),
    sha(readFileSync(restored))].every(actual => actual === digest), 'bytes');
  const inventory = JSON.parse(read(prefix + '0018-inventory-20261204.json'));
  const map = parseColumnMap(read(prefix + 'column-map-candidate-20261204.csv').toString());
  const db = new DatabaseSync(restored, { readOnly: true });
  const comparison = new DatabaseSync(':memory:');
  try {
    comparison.exec(read('tests/fixtures/legacy-v0.sql').toString());
    const state = inspectSyntheticV0(db, inventory, map);
    assert.equal(state.sourceClass, 'LEGACY_UNANCHORED');
    assert.ok(['activationPermitted', 'migrationSourceEligible', 'send', 'ack'].every(k => state[k] === false));
    assert.ok(JSON.stringify(typedSyntheticBags(db, map)) === JSON.stringify(typedSyntheticBags(comparison, map)));
  } finally { db.close(); comparison.close(); }
}

test('V0 vault: private ciphertext and reference survive producer exit, restoration has a separate receipt', async t => {
  assert.equal(checkPlan(Buffer.concat([plan, Buffer.of(32)])), false);
  const root = make(t);
  for (const path of ['authority/key', 'authority/attempt', 'archive/reference', 'archive/history']) identity(join(root, path));
  run(root, 'recover');
  await verify(root);
  run(root, 'recover', false);
  await verify(root);
  const restored = join(root, 'restore/history.sqlite');
  const bytes = readFileSync(restored);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(restored, bytes);
  await assert.rejects(verify(root), /bytes/);
});

test('V0 vault: no release for missing custody, tamper, crossed attempts or plan mismatch', t => {
  const root = make(t);
  const other = make(t);
  const refused = (seal = pin) => {
    run(root, 'recover', false, seal);
    assert.deepEqual(readdirSync(join(root, 'restore')), []);
  };
  refused('0'.repeat(64));
  for (const path of ['authority/key', 'authority/attempt', 'archive/reference', 'archive/history']) {
    const file = join(root, path);
    const bytes = readFileSync(file);
    renameSync(file, file + '.missing');
    refused();
    renameSync(file + '.missing', file);
    chmodSync(file, 0o644);
    refused();
    chmodSync(file, 0o600);
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] ^= 1;
    writeFileSync(file, changed);
    refused();
    writeFileSync(file, readFileSync(join(other, path)));
    refused();
    writeFileSync(file, bytes);
  }
  run(root, 'recover');
});
