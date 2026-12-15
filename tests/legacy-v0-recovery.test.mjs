// Story 1.1.2. Separate synthetic source and expected destination, never a
// conversion of the source. The parent simulates independent private custody.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyUp, loadMigrations } from '../server/migrations/runner.mjs';
import { hashPasswordCredential } from '../server/password-credential.mjs';

const oracle = fileURLToPath(new URL('./helpers/legacy-v0-recovery-oracle.mjs', import.meta.url));
const fixture = readFileSync(new URL('./fixtures/legacy-v0.sql', import.meta.url), 'utf8');
const migrations = await loadMigrations();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hashFile = file => sha(readFileSync(file));
const fresh = () => randomBytes(32).toString('hex');

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'posta-v0-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function edit(file, change) {
  const db = new DatabaseSync(file);
  try { change(db); } finally { db.close(); }
}

function prepare(t) {
  assert.equal(sha(fixture), '7e931d95f31383a300d5d4034555366e385838a56b3e2e26ac4ab028d4e7ed82');
  const dir = directory(t);
  const source = join(dir, 'legacy.sqlite');
  const target = join(dir, 'candidate.sqlite');
  const newPassword = fresh();
  const newHash = hashPasswordCredential(newPassword);
  const newKey = fresh();
  const localToken = fresh();
  edit(source, db => {
    db.exec(fixture);
    db.prepare('UPDATE users SET password=?').run(hashPasswordCredential('prior-synthetic-password'));
    db.prepare('UPDATE meta SET value=?').run('ab'.repeat(32));
    db.prepare("UPDATE sessions SET token='active-synthetic-session',expires=?").run(Date.parse('2026-12-16T12:00:00Z'));
  });
  const sourceDigest = hashFile(source);
  edit(target, db => {
    // No source handle. The candidate fixture never receives old credentials.
    db.exec(fixture.split('\n').filter(line => !/^INSERT INTO (sessions|users|meta) /.test(line))
      .join('\n').replace("'token-fixture'", "'" + localToken + "'"));
    db.prepare("INSERT INTO users VALUES('user-fixture','tenant-fixture','owner@example.invalid','Operador Fixture',?)").run(newHash);
    db.prepare("INSERT INTO meta VALUES('signing_key',?)").run(newKey);
    applyUp({ db, databasePath: target, migrations, now: new Date('2026-12-04T00:00:00Z'),
      env: { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' }, backupDirectory: join(dir, 'backups') });
    db.exec('PRAGMA journal_mode=DELETE');
  });
  const receipt = Object.freeze({
    attempt: 'attempt-fixture', generation: 'candidate-fixture', sourceDigest, targetDigest: hashFile(target),
  });
  const witness = Object.freeze({ ...receipt, newPassword, newHash, newKey, localToken });
  assert.equal(hashFile(source), sourceDigest);
  return { dir, receipt, witness };
}

function check({ dir, receipt, witness }, expected) {
  // No secrets in argv, environment, stdout or failure diagnostics.
  const child = spawnSync(process.execPath, ['--no-warnings', oracle], {
    encoding: 'utf8', input: JSON.stringify({ dir, receipt, witness }), env: { TMPDIR: tmpdir() },
  });
  assert.equal(child.status, 0);
  if (expected === 'matched') {
    assert.equal(hashFile(join(dir, 'legacy.sqlite')), receipt.sourceDigest);
    assert.equal(hashFile(join(dir, 'candidate.sqlite')), receipt.targetDigest);
  }
  assert.ok(child.stderr === '');
  const report = JSON.parse(child.stdout);
  assert.ok(['matched', 'source', 'catalogue', 'history', 'population', 'queue', 'session', 'password',
    'key', 'local_job_token', 'custody', 'location', 'files', 'source_bytes', 'target_bytes', 'unreadable'].includes(report.result));
  assert.equal(report.result, expected);
  assert.ok(child.stdout === JSON.stringify({
    result: expected, state: 'UNKNOWN', planSealed: false,
    migrationSourceEligible: false, activationPermitted: false, ack: false, send: false,
  }));
}

// This first exercise reuses the original receipt, without issuing a restore receipt.
function restore(t, pair) {
  const dir = directory(t);
  for (const name of ['legacy.sqlite', 'candidate.sqlite']) {
    const original = join(pair.dir, name);
    const restored = join(dir, name);
    copyFileSync(original, restored);
    assert.notEqual(statSync(original).ino, statSync(restored).ino);
    assert.equal(hashFile(original), hashFile(restored));
  }
  return { ...pair, dir };
}

test('V0 recovery: reopen and restore the same attempt with new credentials and unchanged history', t => {
  const pair = prepare(t);
  check(pair, 'matched');
  // Ignore the previous result as if lost. Reconcile with the same custody.
  check(pair, 'matched');
  const restored = restore(t, pair);
  check(restored, 'matched');
  check({ ...restored, witness: null }, 'custody');
  check({ ...restored, receipt: null }, 'custody');
  for (const field of ['attempt', 'generation', 'sourceDigest', 'targetDigest']) {
    check({ ...restored, receipt: { ...pair.receipt, [field]: 'swapped' } }, 'custody');
  }
  check({ ...restored, witness: { ...pair.witness, newKey: fresh() } }, 'key');
  check({ ...restored, witness: { ...pair.witness, newPassword: fresh() } }, 'password');
  assert.equal(hashFile(join(restored.dir, 'candidate.sqlite')), pair.receipt.targetDigest);
  // A historical rollback can restore evidence but must never enable login.
  copyFileSync(join(restored.dir, 'legacy.sqlite'), join(restored.dir, 'candidate.sqlite'));
  check(restored, 'catalogue');
  check(pair, 'matched');
});

test('V0 recovery: reject drift after restore even with equal row counts', t => {
  const pair = prepare(t);
  for (const [sql, reason] of [
    ["UPDATE users SET tenant='tenant-fixture',name='Other'", 'history'],
    ['UPDATE contacts SET consent=0', 'history'],
    ["UPDATE suppressions SET email='other@example.invalid'", 'history'],
    ["UPDATE jobs SET status='queued'", 'history'],
    ["UPDATE job_feedback SET status='delivered'", 'history'],
    ["UPDATE provider_events SET type='Delivery'", 'history'],
    ['UPDATE campaign_queue_quota SET pending_ses=1', 'queue'],
    ['UPDATE campaign_queue_campaign_counts SET queued=1', 'queue'],
    ["UPDATE campaign_queue_control_state SET status='queued'", 'queue'],
    ["INSERT INTO meta VALUES('other','unexpected')", 'population'],
    ["INSERT INTO sessions VALUES('active-synthetic-session','user-fixture',9999999999999)", 'session'],
    ["UPDATE jobs SET token='token-fixture'", 'local_job_token'],
    ["UPDATE meta SET value='" + 'ab'.repeat(32) + "'", 'key'],
    ['UPDATE users SET password=password||char(0)', 'password'],
    ['PRAGMA user_version=31415', 'target_bytes'],
  ]) {
    const restored = restore(t, pair);
    edit(join(restored.dir, 'candidate.sqlite'), db => db.exec(sql));
    check(restored, reason);
  }
  const reused = restore(t, pair);
  const newPassword = 'prior-synthetic-password';
  const newHash = hashPasswordCredential(newPassword);
  edit(join(reused.dir, 'candidate.sqlite'), db => db.prepare('UPDATE users SET password=?').run(newHash));
  // Even a consistent hash, password and file receipt must not permit reuse.
  const targetDigest = hashFile(join(reused.dir, 'candidate.sqlite'));
  check({ ...reused, receipt: { ...pair.receipt, targetDigest },
    witness: { ...pair.witness, targetDigest, newPassword, newHash } }, 'password');
  for (const sql of ["UPDATE contacts SET name='Other'", "INSERT INTO sessions VALUES('other','user-fixture',0)"]) {
    const unpinned = restore(t, pair);
    edit(join(unpinned.dir, 'legacy.sqlite'), db => db.exec(sql));
    const sourceDigest = hashFile(join(unpinned.dir, 'legacy.sqlite'));
    check({ ...unpinned, receipt: { ...pair.receipt, sourceDigest },
      witness: { ...pair.witness, sourceDigest } }, 'source');
  }
  const oldKey = 'ab'.repeat(32);
  const recycled = restore(t, pair);
  edit(join(recycled.dir, 'candidate.sqlite'), db => db.prepare('UPDATE meta SET value=?').run(oldKey));
  check({ ...recycled, witness: { ...pair.witness, newKey: oldKey } }, 'key');
  const changed = restore(t, pair);
  edit(join(changed.dir, 'legacy.sqlite'), db => db.exec('PRAGMA user_version=1'));
  check(changed, 'source_bytes');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = restore(t, pair);
    writeFileSync(join(sidecar.dir, 'legacy.sqlite' + suffix), 'unexpected');
    check(sidecar, 'files');
  }
  check(pair, 'matched');
});
