// Story 1.1.2. Fixed, independently seeded test vectors, never a conversion path.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createStore } from '../server/db.mjs';
import { mainCheckpointMigrationCatalogue } from '../server/intake/main-checkpoint-migration-catalogue.mjs';
import { applyUp, loadMigrations } from '../server/migrations/runner.mjs';
import { findSessionUser } from '../server/session-identity.mjs';
import { parseColumnMap, typedSyntheticBags } from './helpers/legacy-v0-synthetic-harness.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const fixture = read('./fixtures/legacy-v0.sql');
const inventory = JSON.parse(read('../docs/qa/story-1-1-2-v0-0018-inventory-20261204.json'));
const map = parseColumnMap(read('../docs/qa/story-1-1-2-v0-column-map-candidate-20261204.csv'));
const retained = map.filter(row => !['sessions', 'meta'].includes(row.source_table));
const digest = value => createHash('sha256').update(value).digest('hex');
const now = Date.parse('2026-12-15T12:00:00Z');
const token = 'legacy-live-fixture';
const oldKey = 'ab'.repeat(32);
const expectedKey = 'cd'.repeat(32); // Known test sentinel, no generation or custody.
const migrations = await loadMigrations();
const env = { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' };

function withVectors(t) {
  const dir = mkdtempSync(join(tmpdir(), 'posta-v0-credentials-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(digest(fixture), inventory.fixtureSha256);
  const paths = {};
  for (const variant of ['source', 'inherited', 'expected']) {
    const databasePath = join(dir, variant + '.sqlite');
    paths[variant] = databasePath;
    const db = new DatabaseSync(databasePath);
    try {
      // Expected data excludes both fixture INSERTs from the start. No source
      // handle, source row or credential is used to construct this variant.
      if (variant === 'expected') {
        db.exec(fixture.split('\n').filter(line => !/^INSERT INTO (sessions|meta) /.test(line)).join('\n'));
        db.prepare("INSERT INTO meta VALUES('signing_key',?)").run(expectedKey);
      } else {
        db.exec(fixture);
        db.prepare('UPDATE sessions SET token=?,expires=?').run(token, now + 86_400_000);
        db.prepare('UPDATE meta SET value=?').run(oldKey);
      }
      if (variant !== 'source') {
        applyUp({ db, databasePath, migrations, env, now: new Date('2026-12-04T00:00:00Z'),
          backupDirectory: join(dir, variant + '-backups') });
      }
    } finally {
      db.close();
    }
  }
  return paths;
}

function openVector(path, callback, readOnly = true) {
  const db = new DatabaseSync(path, { readOnly });
  try {
    return callback(db);
  } finally {
    db.close();
  }
}

function sourceEvidence(path) {
  return openVector(path, db => {
    assert.equal(findSessionUser(db, token, now)?.id, 'user-fixture');
    const bags = typedSyntheticBags(db, retained);
    assert.equal(bags.contacts.rows, 1);
    assert.equal(bags.suppressions.rows, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM meta WHERE key='signing_key' AND value=?").get(oldKey).n, 1);
    return bags;
  });
}

// Restricted to the declared vectors. Only failure codes leave the comparison.
function compare(db, before, witness) {
  const problems = [];
  assert.equal(digest(JSON.stringify(mainCheckpointMigrationCatalogue(db))), inventory.destinationCataloguePin);
  const after = typedSyntheticBags(db, retained);
  for (const table of Object.keys(before)) {
    if (before[table].sha256 !== after[table].sha256) problems.push('changed_' + table);
  }
  for (const { name, rowCount } of inventory.destination.tables) {
    if (rowCount === 0 && db.prepare('SELECT 1 FROM "' + name + '" LIMIT 1').get()) problems.push('unexpected_' + name);
  }
  if (db.prepare('SELECT 1 FROM sessions LIMIT 1').get()) problems.push('session_present');
  if (findSessionUser(db, token, now)) problems.push('token_accepted');
  // Match SQLite bytes as well as storage class. Text decoding alone can
  // silently ignore NUL suffixes. A different plausible key is insufficient.
  if (typeof witness !== 'string' || !/^[0-9a-f]{64}$/.test(witness) || witness === oldKey ||
      db.prepare('SELECT COUNT(*) AS n FROM meta').get().n !== 1 ||
      !db.prepare(`SELECT 1 FROM meta WHERE key='signing_key' AND typeof(value)='text'
        AND CAST(value AS BLOB)=CAST(? AS BLOB)`).get(witness)) problems.push('key_unverified');
  return problems;
}

test('V03/V05/V07: 0018 alone retains credentials, the isolated expected vector rejects the live session', t => {
  const paths = withVectors(t);
  const proof = digest(readFileSync(paths.source));
  const before = sourceEvidence(paths.source);
  openVector(paths.inherited, db => {
    assert.deepEqual(compare(db, before, expectedKey), ['session_present', 'token_accepted', 'key_unverified']);
    assert.ok(compare(db, before, oldKey).includes('key_unverified'));
  });
  openVector(paths.expected, db => {
    assert.deepEqual(compare(db, before, expectedKey), []);
    assert.deepEqual(compare(db, before, undefined), ['key_unverified']);
  });
  assert.equal(digest(readFileSync(paths.source)), proof);
});

test('V03/V05/V07: independent mutations never satisfy the combined comparison', t => {
  const paths = withVectors(t);
  const before = sourceEvidence(paths.source);
  const cases = [
    ["INSERT INTO sessions VALUES('expired','user-fixture',0)", 'session_present'],
    ['DELETE FROM meta', 'key_unverified'],
    ["INSERT INTO meta VALUES('other','unexpected')", 'key_unverified'],
    ["UPDATE meta SET value=lower(hex(zeroblob(32)))", 'key_unverified'],
    ["UPDATE meta SET value=CAST(value AS BLOB)", 'key_unverified'],
    ["UPDATE meta SET value=value||char(0)||'suffix'", 'key_unverified'],
    ['UPDATE contacts SET consent=0', 'changed_contacts'],
    ["UPDATE contacts SET status='subscribed'", 'changed_contacts'],
    ["UPDATE suppressions SET email='another@example.invalid'", 'changed_suppressions'],
    ['DELETE FROM suppressions', 'changed_suppressions'],
    ["UPDATE jobs SET status='queued'", 'changed_jobs'],
  ];
  openVector(paths.expected, db => {
    for (const [sql, reason] of cases) {
      db.exec('SAVEPOINT mutation');
      try {
        db.exec(sql);
        assert.deepEqual(compare(db, before, expectedKey), [reason]);
      } finally {
        db.exec('ROLLBACK TO mutation; RELEASE mutation');
      }
    }
    assert.deepEqual(compare(db, before, expectedKey), []);
  }, false);
});

test('V05: automatic createStore initialization cannot replace the expected key ceremony', t => {
  const paths = withVectors(t);
  const before = sourceEvidence(paths.source);
  openVector(paths.expected, db => db.exec('DELETE FROM meta'), false);
  const store = createStore(paths.expected);
  try {
    assert.equal(store.db.prepare("SELECT length(value) AS n FROM meta WHERE key='signing_key'").get().n, 64);
  } finally {
    store.db.close();
  }
  openVector(paths.expected, db => assert.deepEqual(compare(db, before, expectedKey), ['key_unverified']));
});
