import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { assertCandidateSuppressionSchema, recordCandidateSuppressionCause, SUPPRESSION_PROVENANCE_CANDIDATE_SQL } from '../server/intake/suppression-provenance-candidate.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,PRIMARY KEY(tenant,email));${SUPPRESSION_PROVENANCE_CANDIDATE_SQL}`);
  return db;
}
const input = (cause, sourceRef) => ({ tenant: 't', email: 'person@example.invalid', sourceRef, cause, observedAt: '2026-11-09T12:00:00.000Z', suppressionCreated: false });

test('candidate schema preflight rejects missing, changed or extra objects', () => {
  const db = fixture();
  try {
    assert.equal(assertCandidateSuppressionSchema(db), true);
    db.exec("CREATE TRIGGER unexpected_candidate_trigger AFTER INSERT ON intake_suppression_causes_candidate BEGIN SELECT 1; END");
    assert.throws(() => assertCandidateSuppressionSchema(db), /unavailable/);
    db.exec('DROP TRIGGER unexpected_candidate_trigger; DROP TRIGGER intake_suppression_causes_candidate_no_delete');
    assert.throws(() => assertCandidateSuppressionSchema(db), /unavailable/);
  } finally { db.close(); }
  const empty = new DatabaseSync(':memory:');
  try { assert.throws(() => assertCandidateSuppressionSchema(empty), /unavailable/); }
  finally { empty.close(); }
  const altered = fixture();
  try {
    if (altered.enableDefensive) altered.enableDefensive(false);
    altered.exec("PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql=CAST(CAST(sql AS BLOB)||X'006576696C' AS TEXT) WHERE name='intake_suppression_causes_candidate_no_delete'; PRAGMA writable_schema=OFF");
    assert.throws(() => assertCandidateSuppressionSchema(altered), /unavailable/);
  } finally { altered.close(); }
});

test('distinct suppression causes coexist, retry is idempotent and source conflicts fail closed', () => {
  const db = fixture();
  try {
    db.exec('BEGIN');
    db.prepare('INSERT INTO suppressions VALUES(?,?,?)').run('t', 'person@example.invalid', 'fixture');
    assert.equal(recordCandidateSuppressionCause(db, { ...input('unsubscribe', 'a'.repeat(64)), suppressionCreated: true }).recorded, true);
    assert.equal(recordCandidateSuppressionCause(db, { ...input('unsubscribe', 'a'.repeat(64)), email: 'PERSON@example.invalid' }).duplicate, true);
    assert.equal(recordCandidateSuppressionCause(db, input('complaint', 'b'.repeat(64))).reactivationPermitted, false);
    assert.throws(() => recordCandidateSuppressionCause(db, input('hard_bounce', 'a'.repeat(64))), /conflict/);
    db.exec('COMMIT');
    assert.equal(db.prepare('SELECT count(*) n FROM intake_suppression_causes_candidate').get().n, 2);
    assert.throws(() => db.exec('UPDATE intake_suppression_causes_candidate SET cause=\'manual\''), /imutável/);
    assert.throws(() => db.exec('DELETE FROM intake_suppression_causes_candidate'), /imutável/);
    assert.throws(() => db.prepare('INSERT OR REPLACE INTO intake_suppression_causes_candidate VALUES(?,?,?,?,?)').run('t', 'PERSON@example.invalid', 'a'.repeat(64), 'manual', '2026-11-09T12:00:00.000Z'), /imutável/);
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
});

test('a preexisting suppression without provenance retains unknown legacy cause', () => {
  const db = fixture();
  try {
    db.prepare('INSERT INTO suppressions VALUES(?,?,?)').run('t', 'person@example.invalid', 'earlier');
    db.exec('BEGIN');
    recordCandidateSuppressionCause(db, input('unsubscribe', 'c'.repeat(64)));
    recordCandidateSuppressionCause(db, input('complaint', 'd'.repeat(64)));
    db.exec('COMMIT');
    assert.equal(db.prepare("SELECT count(*) n FROM intake_suppression_causes_candidate WHERE cause='unknown_legacy'").get().n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM intake_suppression_causes_candidate').get().n, 3);
    assert.throws(() => db.exec("DELETE FROM intake_suppression_causes_candidate WHERE cause='unknown_legacy'"), /imutável/);
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
});

test('missing or ambiguous suppression and invalid values never create provenance', () => {
  const db = fixture();
  try {
    assert.throws(() => recordCandidateSuppressionCause(db, input('unsubscribe', 'a'.repeat(64))), /unavailable/);
    db.exec('BEGIN');
    assert.throws(() => recordCandidateSuppressionCause(db, input('unsubscribe', 'a'.repeat(64))), /unavailable/);
    db.exec("INSERT INTO suppressions VALUES('t','person@example.invalid','fixture'); INSERT INTO suppressions VALUES('t','PERSON@example.invalid','fixture')");
    assert.throws(() => recordCandidateSuppressionCause(db, input('unsubscribe', 'a'.repeat(64))), /unavailable/);
    assert.throws(() => recordCandidateSuppressionCause(db, input('unknown', 'a'.repeat(64))), /unavailable/);
    assert.equal(db.prepare('SELECT count(*) n FROM intake_suppression_causes_candidate').get().n, 0);
    db.exec('ROLLBACK');
    assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n, 0);
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
});
