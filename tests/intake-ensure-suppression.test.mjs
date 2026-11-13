import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureReplaySuppression } from '../server/intake/ensure-suppression.mjs';

test('replay suppression requires a transaction and isolates tenants while matching ASCII case', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,PRIMARY KEY(tenant,email))');
    db.prepare('INSERT INTO suppressions VALUES(?,?,?)').run('other', 'PERSON@example.invalid', 'earlier');
    assert.throws(() => ensureReplaySuppression(db, 't', 'person@example.invalid', 'now'), /transaction unavailable/);
    db.exec('BEGIN IMMEDIATE');
    assert.equal(ensureReplaySuppression(db, 't', 'person@example.invalid', 'now'), true);
    assert.equal(ensureReplaySuppression(db, 't', 'PERSON@example.invalid', 'later'), false);
    assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n, 2);
    db.exec('ROLLBACK');
    assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n, 1);
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
});
