import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { applyUp, loadMigrations } from '../server/migrations/runner.mjs';
import { hashPasswordCredential } from '../server/password-credential.mjs';
import { openSyntheticConversionPlan } from './helpers/legacy-v0-conversion-seal.mjs';

const root = new URL('../', import.meta.url);
const manifest = 'docs/qa/story-1-1-2-v0-conversion-plan-20261215.json';
const verifier = 'tests/helpers/legacy-v0-conversion-seal.mjs';
const fresh = () => randomBytes(32).toString('hex');
const digest = value => createHash('sha256').update(value).digest('hex');
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'posta-v0-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('V02: seal covers every read, transformation, migration, audit and closed gate', async () => {
  const { plan, sha256 } = await openSyntheticConversionPlan();
  assert.equal(digest(readFileSync(new URL(manifest, root))), sha256);
  assert.equal(plan.version, 'POSTA_V0_TO_0018_SYNTHETIC_CONVERSION_V1');
  assert.equal(plan.conversionPlanSealed, true);
  assert.equal(plan.materializer, null);
  assert.equal(plan.state, 'UNKNOWN');
  for (const key of ['selection', 'activationPermitted', 'migrationSourceEligible', 'ack', 'send']) {
    assert.equal(plan[key], false);
  }
  assert.deepEqual(Object.keys(plan.source.tables), Object.keys(plan.transformation));
  assert.equal(Object.keys(plan.destination.tables).length, 52);
  assert.equal(plan.destination.migrations.length, 18);
  const rules = [];
  for (const [name, { columns }] of Object.entries(plan.source.tables)) {
    assert.deepEqual(Object.keys(plan.transformation[name]), columns);
    assert.deepEqual(plan.destination.tables[name].columns, columns);
    rules.push(...Object.values(plan.transformation[name]));
  }
  assert.equal(rules.length, 53);
  assert.deepEqual(['P', 'D', 'H?'].map(group => rules.filter(r => r[0] === group).length), [30, 20, 3]);
  assert.equal(rules.filter(([, action]) => action === 'retain').length, 46);
  assert.throws(() => { plan.transformation.sessions.token[1] = 'retain'; }, TypeError);
  await assert.rejects(openSyntheticConversionPlan({ plan, sha256 }), /synthetic_conversion_unavailable/);
});

test('V02: altered bytes, unknown version, changed inputs and unplanned migrations refuse the local seal', async t => {
  const { plan } = await openSyntheticConversionPlan();
  const dir = directory(t);
  for (const path of [verifier, manifest, ...Object.keys(plan.artifacts)]) {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(new URL(path, root), file);
  }
  const local = await import(pathToFileURL(join(dir, verifier)).href);
  const refuse = () => assert.rejects(local.openSyntheticConversionPlan(), /^Error: synthetic_conversion_unavailable$/);
  await local.openSyntheticConversionPlan();
  const path = join(dir, manifest);
  for (const change of [
    p => { p.version = 'POSTA_V0_FIXTURE_PLAN_V1'; },
    p => { p.transformation.sessions.token[1] = 'retain'; },
    p => { delete p.transformation.jobs.token; },
    p => { p.destination.migrations.reverse(); },
    p => { p.destination.catalogue = p.source.catalogue; },
    p => { p.source.tables.contacts.columns.pop(); },
    p => { p.send = true; },
  ]) {
    const changed = structuredClone(plan);
    change(changed);
    writeFileSync(path, JSON.stringify(changed, null, 2) + '\n');
    await refuse();
  }
  copyFileSync(new URL(manifest, root), path);
  for (const input of [manifest, ...Object.keys(plan.artifacts)]) {
    const file = join(dir, input);
    const bytes = readFileSync(file);
    writeFileSync(file, Buffer.concat([bytes, Buffer.from(' ')]));
    await refuse();
    writeFileSync(file, bytes);
  }
  const extra = join(dir, 'server/migrations/0019-unplanned.mjs');
  writeFileSync(extra, 'throw new Error("unexpected module")');
  await refuse();
  rmSync(extra);
  await local.openSyntheticConversionPlan();
  rmSync(join(dir, plan.auditor));
  await refuse();
});

test('V01/V03–07: independent expected target, exact source and ledger, no conversion', async t => {
  const contract = await openSyntheticConversionPlan();
  const dir = directory(t);
  const target = join(dir, 'expected.sqlite');
  const source = new DatabaseSync(':memory:');
  const db = new DatabaseSync(target);
  t.after(() => { db.close(); source.close(); });
  const sql = readFileSync(new URL('tests/fixtures/legacy-v0.sql', root), 'utf8');
  source.exec(sql);
  assert.equal(contract.checkSource(source), false);
  source.prepare('UPDATE users SET password=?').run(hashPasswordCredential('prior-synthetic-password'));
  source.prepare('UPDATE meta SET value=?').run('ab'.repeat(32));
  source.prepare("UPDATE sessions SET token='active-synthetic-session',expires=?").run(Date.parse('2026-12-16T12:00:00Z'));
  assert.ok(contract.checkSource(source));

  // Independently seed the expected state. Never use the plan to write rows.
  const newPassword = fresh();
  const witness = { newPassword, newHash: hashPasswordCredential(newPassword), newKey: fresh(), localToken: fresh() };
  db.exec(sql.split('\n').filter(line => !/^INSERT INTO (sessions|users|meta) /.test(line))
    .join('\n').replace("'token-fixture'", "'" + witness.localToken + "'"));
  db.prepare("INSERT INTO users VALUES('user-fixture','tenant-fixture','owner@example.invalid','Operador Fixture',?)").run(witness.newHash);
  db.prepare("INSERT INTO meta VALUES('signing_key',?)").run(witness.newKey);
  applyUp({ db, databasePath: target, migrations: await loadMigrations(), now: new Date('2026-12-04T00:00:00Z'),
    env: { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' }, backupDirectory: join(dir, 'backups') });
  const valid = () => contract.checkDestination(source, db, witness);
  assert.ok(valid());
  assert.equal(contract.checkDestination(source, db, null), false);
  for (const field of Object.keys(witness)) {
    assert.equal(contract.checkDestination(source, db, { ...witness, [field]: fresh() }), false);
  }
  // A consistent destination credential and private witness still fail if
  // the replacement is the old password, an old key or an unusable login.
  for (const password of ['prior-synthetic-password', 'ab'.repeat(32), 'x'.repeat(201)]) {
    const newHash = hashPasswordCredential(password);
    db.exec('SAVEPOINT reuse');
    db.prepare('UPDATE users SET password=?').run(newHash);
    assert.equal(contract.checkDestination(source, db, { ...witness, newHash, newPassword: password }), false);
    db.exec('ROLLBACK TO reuse; RELEASE reuse');
  }
  for (const change of [
    'UPDATE users SET password=password||char(0)', 'UPDATE contacts SET consent=0',
    'UPDATE jobs SET html=html||char(0)', 'DELETE FROM suppressions', 'CREATE TEMP TABLE sessions(token)',
    "INSERT INTO sessions VALUES('expired','user-fixture',0)", "UPDATE users SET name='unknown'",
  ]) {
    source.exec('SAVEPOINT mutation');
    source.exec(change);
    assert.equal(contract.checkSource(source), false, change);
    assert.equal(valid(), false, change);
    source.exec('ROLLBACK TO mutation; RELEASE mutation');
  }
  for (const change of [
    "UPDATE schema_migrations SET checksum=lower(hex(zeroblob(32))) WHERE id='0018'",
    "UPDATE schema_migrations SET description=description||char(0) WHERE id='0014'",
    'CREATE INDEX ledger_change ON schema_migrations(applied_at)',
    'UPDATE campaign_queue_quota SET pending_ses=1', "UPDATE jobs SET status='queued'",
    "INSERT INTO sessions VALUES('expired','user-fixture',0)", 'UPDATE meta SET value=CAST(value AS BLOB)',
    'UPDATE users SET password=password||char(0)', 'UPDATE contacts SET consent=0',
    'DELETE FROM job_feedback', 'CREATE TEMP TABLE users(id)', 'CREATE TABLE unexpected(id)',
  ]) {
    db.exec('SAVEPOINT mutation');
    db.exec(change);
    assert.equal(valid(), false, change);
    db.exec('ROLLBACK TO mutation; RELEASE mutation');
  }
  assert.ok(valid());
});
