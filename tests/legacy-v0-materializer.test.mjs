import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openSyntheticConversionPlan } from './helpers/legacy-v0-conversion-seal.mjs';
import { createConversionAttempt, runConversion } from './helpers/legacy-v0-materialization-fixture.mjs';

const file = (pair, name) => join(pair.dir, name);
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
function stable(pair) {
  const files = readdirSync(pair.dir, { recursive: true }).sort();
  return files.map(name => {
    const path = file(pair, name);
    const stat = lstatSync(path, { bigint: true });
    return [name, String(stat.ino), String(stat.mtimeNs), stat.isFile() ? sha(path) : null];
  });
}

function verifySource(pair) {
  const path = file(pair, 'source.sqlite');
  const stat = lstatSync(path, { bigint: true });
  assert.ok((stat.mode & 0o777n) === 0o400n && String(stat.dev) === pair.source.device &&
    String(stat.ino) === pair.source.inode && sha(path) === pair.source.digest);
}

test('V0 materializer: real row projection and 18 migrations, closed gates, one candidate on concurrent requests', async t => {
  const pair = createConversionAttempt(t);
  const results = (await Promise.all([runConversion(pair), runConversion(pair)])).map(r => r.result);
  assert.equal(results.filter(r => r === 'created').length, 1);
  assert.ok(results.every(r => ['created', 'closed', 'partial', 'reconciled'].includes(r)));
  verifySource(pair);
  const before = stable(pair);
  for (const action of ['reconcile', 'create']) {
    assert.equal((await runConversion(pair, action)).result, 'reconciled');
    assert.deepEqual(stable(pair), before);
  }
  const source = new DatabaseSync(file(pair, 'source.sqlite'), { readOnly: true });
  const db = new DatabaseSync(file(pair, 'candidate.sqlite'), { readOnly: true });
  try {
    const contract = await openSyntheticConversionPlan();
    assert.ok(contract.checkDestination(source, db, pair.witness));
    assert.equal(db.prepare('SELECT COUNT(*) n FROM schema_migrations').get().n, 18);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM login_operations').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM jobs WHERE status=\'suppressed\'').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM intake_consent_audit').get().n, 0);
  } finally { db.close(); source.close(); }
});

test('V0 materializer: crash before a durable prepared record leaves an immutable partial attempt', async t => {
  for (const phase of ['after-intent', 'before-projection-commit', 'after-projection-commit',
    'before-migration-commit', 'after-migration-commit', 'before-prepared']) {
    const pair = createConversionAttempt(t);
    assert.equal((await runConversion(pair, 'create', phase)).result, 'crashed', phase);
    const before = stable(pair);
    assert.ok(!readdirSync(pair.dir).includes('prepared.json'));
    assert.equal((await runConversion(pair, 'reconcile')).result, 'partial', phase);
    assert.equal((await runConversion(pair)).result, 'partial', phase);
    assert.deepEqual(stable(pair), before);
    verifySource(pair);
  }
});

test('V0 materializer: crash after preparation or lost confirmation rechecks one physical candidate', async t => {
  for (const phase of ['after-prepared', 'before-verified', 'after-verified']) {
    const pair = createConversionAttempt(t);
    assert.equal((await runConversion(pair, 'create', phase)).result, 'crashed', phase);
    const before = stable(pair);
    assert.equal((await runConversion(pair, 'reconcile')).result, 'reconciled', phase);
    const after = stable(pair);
    assert.deepEqual(after.filter(([name]) => before.some(([prior]) => prior === name)), before);
    assert.ok(readdirSync(pair.dir).includes('verified.json'));
    assert.equal((await runConversion(pair, 'reconcile')).result, 'reconciled');
    assert.deepEqual(stable(pair), after);
    verifySource(pair);
  }
});

test('V0 materializer: missing state, unapproved source, crossed attempts and sidecars never authorize overwrite', async t => {
  const fresh = createConversionAttempt(t);
  assert.equal((await runConversion(fresh, 'reconcile')).result, 'closed');
  assert.deepEqual(readdirSync(fresh.dir), ['source.sqlite']);
  const collision = file(fresh, 'candidate.sqlite');
  writeFileSync(collision, 'occupied', { flag: 'wx', mode: 0o600 });
  assert.equal((await runConversion(fresh)).result, 'closed');
  assert.equal(readFileSync(collision, 'utf8'), 'occupied');

  const changed = createConversionAttempt(t);
  const path = file(changed, 'source.sqlite');
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  try { db.exec("UPDATE contacts SET name='not-admitted'"); } finally { db.close(); }
  chmodSync(path, 0o400);
  changed.source.digest = sha(path);
  assert.equal((await runConversion(changed)).result, 'closed');
  assert.deepEqual(readdirSync(changed.dir), ['source.sqlite']);

  const pair = createConversionAttempt(t);
  assert.equal((await runConversion(pair)).result, 'created');
  const before = stable(pair);
  for (const override of [{ attempt: randomUUID() }, { witness: null }, { witness: fresh.witness }]) {
    assert.equal((await runConversion({ ...pair, ...override })).result, 'closed');
  }
  assert.deepEqual(stable(pair), before);
  for (const name of ['source.sqlite', 'candidate.sqlite']) {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sidecar = file(pair, name + suffix);
      writeFileSync(sidecar, 'unexpected', { flag: 'wx' });
      assert.equal((await runConversion(pair, 'reconcile')).result, 'closed');
      rmSync(sidecar);
    }
    const original = file(pair, name);
    renameSync(original, original + '.offline');
    copyFileSync(original + '.offline', original);
    assert.equal((await runConversion(pair, 'reconcile')).result, 'closed');
    rmSync(original);
    renameSync(original + '.offline', original);
  }
  assert.deepEqual(stable(pair), before);
  const receipt = file(pair, 'verified.json');
  writeFileSync(receipt, 'changed');
  assert.equal((await runConversion(pair, 'reconcile')).result, 'closed');
  assert.equal(readFileSync(receipt, 'utf8'), 'changed');
  verifySource(pair);
});
