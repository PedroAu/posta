import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createConversionAttempt, runConversion } from './helpers/legacy-v0-materialization-fixture.mjs';

const reader = fileURLToPath(new URL('./helpers/legacy-v0-cut-reversal-oracle.mjs', import.meta.url));
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');

function image(path) {
  const info = lstatSync(path, { bigint: true });
  return { device: String(info.dev), inode: String(info.ino), digest: sha(path) };
}

function expected(result, archiveVerified = true, changedFamilies = []) {
  return { result, archiveVerified, changedFamilies, state: 'UNKNOWN', migrationSourceEligible: false,
    legacyWritable: false, activationPermitted: false, selection: false, ack: false, send: false };
}

async function fixture(t) {
  const pair = createConversionAttempt(t);
  assert.equal((await runConversion(pair)).result, 'created');
  assert.equal((await runConversion(pair, 'reconcile')).result, 'reconciled');
  const dir = pair.dir;
  const path = name => join(dir, name);
  const archive = path('archive.sqlite');
  const active = path('active.sqlite');
  const baseline = path('candidate.sqlite');
  writeFileSync(archive, readFileSync(path('source.sqlite')), { flag: 'wx', mode: 0o400 });
  writeFileSync(active, readFileSync(baseline), { flag: 'wx', mode: 0o400 });
  const cut = { attempt: pair.attempt, intent: sha(path('intent.json')), archive: image(archive), baseline: image(baseline) };
  const witnessDir = mkdtempSync(join(tmpdir(), 'posta-v0-cut-witness-'));
  t.after(() => rmSync(witnessDir, { recursive: true, force: true }));
  const witness = join(witnessDir, 'latest.json');
  function observe(externalEffects) {
    const latest = { attempt: cut.attempt, intent: cut.intent, active: image(active), externalEffects };
    writeFileSync(witness, JSON.stringify(latest), { flag: 'w', mode: 0o600, flush: true });
  }
  function lookup(latest = JSON.parse(readFileSync(witness))) {
    const child = spawnSync(process.execPath, ['--no-warnings', reader], {
      cwd: dir, env: { TMPDIR: tmpdir() },
      input: JSON.stringify({ cut, latest }), encoding: 'utf8', timeout: 20_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0);
    assert.ok(child.stderr === '' && child.stdout.length < 512);
    return JSON.parse(child.stdout);
  }
  observe('quiet');
  return { dir, archive, active, baseline, cut, observe, lookup, latest: () => JSON.parse(readFileSync(witness)) };
}

function writeAfterCut(dir, sql) {
  const file = join(dir, 'active.sqlite');
  chmodSync(file, 0o600);
  const child = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync('active.sqlite');
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; ' + process.argv[1] + ' COMMIT;');
    db.close();
    process.exit(42);
  `, sql], { cwd: dir, env: {}, encoding: 'utf8', timeout: 20_000 });
  chmodSync(file, 0o400);
  assert.ifError(child.error);
  assert.equal(child.status, 42, child.stderr);
  assert.equal(child.stdout, '');
}

test('V17: an intact V0 image stays isolated when the observed clone matches its cut', async t => {
  const lab = await fixture(t);
  assert.deepEqual(lab.lookup(), expected('archive_verified'));
  assert.deepEqual(lab.lookup(), expected('archive_verified'));
  assert.deepEqual(image(lab.archive), lab.cut.archive);
  assert.deepEqual(image(lab.active), lab.latest().active);
});

test('V16/V17: committed post-cut effects survive lost reply and reject an in-place rewind', async t => {
  const lab = await fixture(t);
  writeAfterCut(lab.dir, `
    INSERT INTO contacts(id,tenant,email,name,tag,status,consent,source,created)
      VALUES('post-cut-contact','tenant-fixture','post-cut@example.invalid','Synthetic','','unsubscribed',1,'fixture','2026-12-15T12:10:00Z');
    INSERT INTO suppressions(tenant,email,created)
      VALUES('tenant-fixture','post-cut@example.invalid','2026-12-15T12:11:00Z');
    INSERT INTO provider_events(id,provider_id,type,created)
      VALUES('post-cut-event','synthetic-observation','Complaint','2026-12-15T12:11:00Z');
    UPDATE job_feedback SET created='2026-12-15T12:11:00Z' WHERE job='job-fixture';
  `);
  assert.deepEqual(lab.lookup(), expected('unknown'));
  lab.observe('quiet');
  const after = lab.latest().active;
  const detail = expected('reconciliation_required', true, ['contacts', 'job_feedback', 'provider_events', 'suppressions']);
  assert.deepEqual(lab.lookup(), detail);
  assert.deepEqual(lab.lookup(), detail);
  assert.deepEqual(image(lab.archive), lab.cut.archive);
  assert.deepEqual(image(lab.baseline), lab.cut.baseline);
  assert.deepEqual(image(lab.active), after);

  const postCut = readFileSync(lab.active);
  const surviving = join(lab.dir, 'retained.sqlite');
  writeFileSync(surviving, postCut, { flag: 'wx', mode: 0o400 });
  chmodSync(lab.active, 0o600);
  writeFileSync(lab.active, readFileSync(lab.baseline));
  chmodSync(lab.active, 0o400);
  assert.deepEqual(image(lab.active), { ...after, digest: lab.cut.baseline.digest });
  assert.deepEqual(lab.lookup(), expected('unknown'));
  assert.equal(sha(surviving), after.digest);
  const retained = new DatabaseSync(surviving, { readOnly: true });
  try {
    assert.equal(retained.prepare("SELECT count(*) n FROM provider_events WHERE id='post-cut-event'").get().n, 1);
    assert.equal(retained.prepare("SELECT count(*) n FROM suppressions WHERE email='post-cut@example.invalid'").get().n, 1);
  } finally { retained.close(); }
});

test('V17: missing observation, uncertain external effect and unclassified changes keep the cut closed', async t => {
  const lab = await fixture(t);
  assert.deepEqual(lab.lookup(null), expected('unknown'));
  assert.deepEqual(lab.lookup({ ...lab.latest(), attempt: randomUUID() }), expected('unknown'));
  assert.deepEqual(lab.lookup({ ...lab.latest(), externalEffects: null }), expected('unknown'));
  lab.observe('unresolved');
  assert.deepEqual(image(lab.active).digest, lab.cut.baseline.digest);
  assert.deepEqual(lab.lookup(), expected('reconciliation_required'));
  writeAfterCut(lab.dir, "UPDATE entities SET data=json_set(data,'$.name','Synthetic local change') WHERE id='campaign-fixture';");
  lab.observe('quiet');
  assert.deepEqual(lab.lookup(), expected('reconciliation_required'));
  const wal = lab.active + '-wal';
  writeFileSync(wal, 'synthetic sidecar', { flag: 'wx' });
  assert.deepEqual(lab.lookup(), expected('unknown'));
  assert.equal(readFileSync(wal, 'utf8'), 'synthetic sidecar');
  assert.deepEqual(image(lab.archive), lab.cut.archive);
});
