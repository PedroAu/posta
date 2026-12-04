import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { inspectSyntheticV0, parseColumnMap, typedSyntheticBags } from './helpers/legacy-v0-synthetic-harness.mjs';

const fixture = readFileSync(new URL('./fixtures/legacy-v0.sql', import.meta.url), 'utf8');
const inventory = JSON.parse(readFileSync(new URL('../docs/qa/story-1-1-2-v0-0018-inventory-20261204.json', import.meta.url)));
const columns = parseColumnMap(readFileSync(new URL('../docs/qa/story-1-1-2-v0-column-map-candidate-20261204.csv', import.meta.url), 'utf8'));

test('V01/V18: equal empty bytes with different SQLite classes remain distinct and BLOB is refused', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(fixture);
    const missing = typedSyntheticBags(db, columns).jobs;
    db.exec("UPDATE jobs SET error=''");
    const emptyText = typedSyntheticBags(db, columns).jobs;
    assert.notEqual(emptyText.sha256, missing.sha256);
    assert.equal(inspectSyntheticV0(db, inventory, columns).sourceClass, 'LEGACY_UNANCHORED');

    db.exec("UPDATE jobs SET error=x''");
    assert.equal(db.prepare('SELECT hex(CAST(error AS BLOB)) AS bytes FROM jobs').get().bytes, '');
    const emptyBlob = typedSyntheticBags(db, columns).jobs;
    assert.equal(emptyBlob.rows, emptyText.rows);
    assert.notEqual(emptyBlob.sha256, emptyText.sha256);
    assert.notEqual(emptyBlob.sha256, missing.sha256);
    const report = inspectSyntheticV0(db, inventory, columns);
    assert.equal(report.sourceClass, 'UNKNOWN');
    assert.ok(report.reasons.includes('storage_class_mismatch'));
    assert.equal(report.migrationSourceEligible, false);
    assert.equal(report.ack, false);
    assert.equal(report.send, false);
    assert.equal(JSON.stringify(report).includes('job-fixture'), false);
  } finally {
    db.close();
  }
});
