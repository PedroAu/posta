// Story 1.1.2. Fresh account access on an independently built, disposable
// 0018 image. The pinned recovery plan and source data stay unchanged.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyUp, loadMigrations } from '../server/migrations/runner.mjs';
import { hashPasswordCredential } from '../server/password-credential.mjs';
import { runLegacyProbe } from './helpers/legacy-v0-stdin.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fresh = () => randomBytes(32).toString('hex');
const read = path => readFileSync(new URL(path, import.meta.url));
const hashFile = path => sha(readFileSync(path));

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'posta-v0-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function child(helper, input, expected) {
  const worker = fileURLToPath(new URL('./helpers/' + helper, import.meta.url));
  const result = await runLegacyProbe(worker, input);
  assert.ok(result.stderr === '' && result.status === 0 && result.stdout === expected, helper);
}

test('V03/V04/V05: first login on a restored 0018 copy, lost reply, revocation and retired credentials', async t => {
  const plan = read('../docs/qa/story-1-1-2-v0-fixture-plan-20261215.json');
  assert.equal(sha(plan), '8432270099478691c666937c85f15ed33237d99180d5dc56a030edfac2718181');
  const { artifacts, migrationSources } = JSON.parse(plan);
  for (const [path, digest] of Object.entries({ ...artifacts, ...migrationSources })) {
    assert.equal(sha(read('../' + path)), digest, path);
  }
  const fixture = read('./fixtures/legacy-v0.sql').toString();
  const original = directory(t);
  const dir = directory(t);
  const source = join(original, 'legacy.sqlite');
  const target = join(original, 'candidate.sqlite');
  const newPassword = fresh();
  const newHash = hashPasswordCredential(newPassword);
  const newKey = fresh();
  const localToken = fresh();

  const legacy = new DatabaseSync(source);
  try {
    legacy.exec(fixture);
    legacy.prepare('UPDATE users SET password=?').run(hashPasswordCredential('prior-synthetic-password'));
    legacy.prepare('UPDATE meta SET value=?').run('ab'.repeat(32));
    legacy.prepare("UPDATE sessions SET token='active-synthetic-session',expires=?").run(Date.parse('2026-12-16T12:00:00Z'));
  } finally { legacy.close(); }

  // No V0 connection, credential or row is used to populate the target.
  const migrations = await loadMigrations();
  const db = new DatabaseSync(target);
  try {
    db.exec(fixture.split('\n').filter(line => !/^INSERT INTO (sessions|users|meta) /.test(line))
      .join('\n').replace("'token-fixture'", "'" + localToken + "'"));
    db.prepare("INSERT INTO users VALUES('user-fixture','tenant-fixture','owner@example.invalid','Operador Fixture',?)").run(newHash);
    db.prepare("INSERT INTO meta VALUES('signing_key',?)").run(newKey);
    applyUp({ db, databasePath: target, migrations, now: new Date('2026-12-04T00:00:00Z'),
      env: { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' }, backupDirectory: join(original, 'backups') });
    db.exec('PRAGMA journal_mode=DELETE');
  } finally { db.close(); }

  const receipt = { attempt: 'attempt-fixture', generation: 'candidate-fixture',
    sourceDigest: hashFile(source), targetDigest: hashFile(target) };
  const witness = { ...receipt, newHash, newPassword, newKey, localToken };
  for (const name of ['legacy.sqlite', 'candidate.sqlite']) {
    const from = join(original, name);
    const to = join(dir, name);
    copyFileSync(from, to);
    assert.notEqual(statSync(from).ino, statSync(to).ino);
  }
  await child('legacy-v0-recovery-oracle.mjs', { dir, receipt, witness }, JSON.stringify({
    result: 'matched', state: 'UNKNOWN', planSealed: false, migrationSourceEligible: false,
    activationPermitted: false, ack: false, send: false,
  }));

  // Only the synthetic image attested above is cloned for the writable test.
  const bytes = readFileSync(join(dir, 'candidate.sqlite'));
  assert.ok(sha(bytes) === receipt.targetDigest);
  const input = { image: bytes.toString('base64'), targetDigest: receipt.targetDigest, newPassword, newKey };
  const helper = 'legacy-v0-reactivation-fixture.mjs';
  await child(helper, { ...input, newKey: null }, 'key_refused');
  await child(helper, { ...input, newKey: 'ab'.repeat(32) }, 'key_refused');
  await child(helper, { ...input, newKey: fresh() }, 'key_refused');
  await child(helper, { ...input, newPassword: 'prior-synthetic-password' }, 'password_refused');
  await child(helper, input, 'fixture_only');
  assert.ok(hashFile(source) === receipt.sourceDigest && hashFile(target) === receipt.targetDigest);
  assert.ok(hashFile(join(dir, 'legacy.sqlite')) === receipt.sourceDigest &&
    hashFile(join(dir, 'candidate.sqlite')) === receipt.targetDigest);
});

test('V0 probe removes a private clone even when its worker dies before cleanup', async t => {
  const dir = directory(t);
  const worker = join(dir, 'interruption.mjs');
  writeFileSync(worker, `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    if (JSON.parse(readFileSync(0, 'utf8')).data.length !== 2 ** 20) process.exit(2);
    writeFileSync(join(tmpdir(), 'access.sqlite'), 'synthetic', { flag: 'wx' });
    writeFileSync(new URL('./root', import.meta.url), tmpdir());
    process.kill(process.pid, 'SIGKILL');
  `);
  await assert.rejects(runLegacyProbe(worker, { data: 'x'.repeat(2 ** 20) }), /did not finish normally/);
  const root = readFileSync(join(dir, 'root'), 'utf8');
  assert.ok(root.startsWith(join(tmpdir(), 'posta-v0-probe-')));
  assert.throws(() => statSync(root), { code: 'ENOENT' });
});
