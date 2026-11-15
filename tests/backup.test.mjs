import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

test("backup captures committed WAL writes and restores a consistent private database", () => {
  const folder = mkdtempSync(join(tmpdir(), "posta-backup-test-"));
  const source = join(folder, "source.sqlite"),
    target = join(folder, "backup.sqlite");
  const db = new DatabaseSync(source);
  let restored;
  try {
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE example(value TEXT); INSERT INTO example VALUES('committed WAL data');",
    );
    assert.ok(statSync(`${source}-wal`).size > 0);
    execFileSync("python3", ["scripts/backup-sqlite.py", source, target]);
    restored = new DatabaseSync(target);
    assert.equal(
      restored.prepare("SELECT value FROM example").get().value,
      "committed WAL data",
    );
    assert.equal(
      restored.prepare("PRAGMA integrity_check").get().integrity_check,
      "ok",
    );
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.throws(() =>
      execFileSync("python3", ["scripts/backup-sqlite.py", source, target], {
        stdio: "pipe",
      }),
    );
  } finally {
    restored?.close();
    db.close();
    rmSync(folder, { recursive: true });
  }
});

test("backup failure and an existing symlink never publish or overwrite data", () => {
  const folder = mkdtempSync(join(tmpdir(), "posta-backup-failure-"));
  const source = join(folder, "invalid.sqlite"), target = join(folder, "backup.sqlite"), sentinel = join(folder, "sentinel");
  try {
    writeFileSync(source, "not a database");
    assert.throws(() => execFileSync("python3", ["scripts/backup-sqlite.py", source, target], { stdio: "pipe" }));
    assert.equal(existsSync(target), false);
    assert.deepEqual(readdirSync(folder).filter(name => name.endsWith('.partial')), []);
    writeFileSync(sentinel, 'preserve'); symlinkSync(sentinel, target);
    const good = new DatabaseSync(join(folder, 'good.sqlite'));
    try { good.exec('CREATE TABLE example(value TEXT)'); } finally { good.close(); }
    assert.throws(() => execFileSync("python3", ["scripts/backup-sqlite.py", join(folder, 'good.sqlite'), target], { stdio: "pipe" }));
    assert.equal(readFileSync(sentinel, 'utf8'), 'preserve');
    assert.deepEqual(readdirSync(folder).filter(name => name.endsWith('.partial')), []);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("backup fails when the source database is missing", () => {
  const folder = mkdtempSync(join(tmpdir(), 'posta-backup-missing-'));
  const source = join(folder, 'missing.sqlite'), target = join(folder, 'backup.sqlite');
  try {
    assert.throws(() => execFileSync('python3', ['scripts/backup-sqlite.py',source,target], { stdio:'pipe' }));
    assert.equal(existsSync(source), false);
    assert.equal(existsSync(target), false);
  } finally { rmSync(folder, { recursive:true, force:true }); }
});

test("interrupted backup never publishes its incomplete private file", async () => {
  const folder = mkdtempSync(join(tmpdir(), "posta-backup-interrupted-"));
  const source = join(folder, "source.sqlite"), target = join(folder, "backup.sqlite");
  const db = new DatabaseSync(source);
  let child;
  try {
    db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE example(value TEXT); INSERT INTO example VALUES (\'value\'); BEGIN EXCLUSIVE');
    child = spawn('python3', ['scripts/backup-sqlite.py', source, target], { stdio: 'ignore' });
    const stopped = once(child, 'exit');
    let partial;
    for (let i = 0; i < 100 && !partial; i++) {
      partial = readdirSync(folder).find(name => name.endsWith('.partial'));
      if (!partial) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(partial, 'backup must reach the staged copy');
    assert.equal(statSync(join(folder, partial)).mode & 0o777, 0o600);
    assert.equal(existsSync(target), false);
    child.kill('SIGKILL');
    await stopped;
    assert.equal(existsSync(target), false);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close(); rmSync(folder, { recursive: true, force: true });
  }
});

test("S3 readback requires identical bytes and removes private temporary files", () => {
  const folder = mkdtempSync(join(tmpdir(), 'posta-backup-readback-'));
  const local = join(folder, 'local.sqlite'), remote = join(folder, 'remote.sqlite'), aws = join(folder, 'aws');
  try {
    writeFileSync(local, 'backup-fixture'); writeFileSync(remote, 'backup-fixture');
    writeFileSync(aws, '#!/bin/bash\nset -eu\ncp "$POSTA_FIXTURE_REMOTE" "$4"\n'); chmodSync(aws, 0o700);
    const env = { ...process.env, PATH: `${folder}:${process.env.PATH}`, TMPDIR: folder, POSTA_FIXTURE_REMOTE: remote };
    const run = () => execFileSync('bash', ['scripts/verify-s3-backup.sh',local,'s3://fixture/backups/backup.sqlite','us-east-2'], { env, stdio:'pipe' });
    assert.doesNotThrow(run);
    assert.deepEqual(readdirSync(folder).filter(name => name.startsWith('posta-backup-verify.')), []);
    // A byte-identical replacement during the provider readback must not
    // validate a different local file and permit retention cleanup.
    const replacement = join(folder, 'replacement.sqlite');
    writeFileSync(replacement, 'backup-fixture');
    writeFileSync(aws, '#!/bin/bash\nset -eu\nmv "$POSTA_FIXTURE_REPLACEMENT" "$POSTA_FIXTURE_LOCAL"\ncp "$POSTA_FIXTURE_REMOTE" "$4"\n');
    env.POSTA_FIXTURE_REPLACEMENT = replacement; env.POSTA_FIXTURE_LOCAL = local;
    assert.throws(run);
    assert.deepEqual(readdirSync(folder).filter(name => name.startsWith('posta-backup-verify.')), []);
    writeFileSync(aws, '#!/bin/bash\nset -eu\ncp "$POSTA_FIXTURE_REMOTE" "$4"\n');
    writeFileSync(remote, 'corrupt-backup');
    assert.throws(run);
    assert.deepEqual(readdirSync(folder).filter(name => name.startsWith('posta-backup-verify.')), []);
    assert.equal(readFileSync(local, 'utf8'), 'backup-fixture');
    rmSync(remote);
    assert.throws(run);
    assert.deepEqual(readdirSync(folder).filter(name => name.startsWith('posta-backup-verify.')), []);
  } finally { rmSync(folder, { recursive:true, force:true }); }
});

test("generated host backup checks remote copy before pruning local backups", () => {
  const template = JSON.parse(readFileSync('infra/aws/posta-host.json', 'utf8'));
  const userData = template.Resources.Instance.Properties.UserData['Fn::Base64']['Fn::Sub'];
  const backup = userData.split("cat > /usr/local/bin/posta-backup <<'POSTA_BACKUP'\n")[1].split('\nPOSTA_BACKUP\n')[0];
  assert.match(backup, /set -euo pipefail/);
  assert.ok(backup.indexOf('aws s3 cp ') < backup.indexOf('verify-s3-backup.sh'));
  assert.ok(backup.indexOf('verify-s3-backup.sh') < backup.indexOf("find /opt/posta/backups"));
  const service = userData.split("cat > /etc/systemd/system/posta-backup.service <<'POSTA_BACKUP_SERVICE'\n")[1].split('\nPOSTA_BACKUP_SERVICE\n')[0];
  assert.doesNotMatch(service, /ConditionPathExists=/);
  assert.match(service, /ExecStart=\/usr\/local\/bin\/posta-backup/);
});
