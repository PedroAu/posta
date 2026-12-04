import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inspectSyntheticV0, parseColumnMap, typedSyntheticBags } from './helpers/legacy-v0-synthetic-harness.mjs';

const fixture = readFileSync(new URL('./fixtures/legacy-v0.sql', import.meta.url), 'utf8');
const inventory = JSON.parse(readFileSync(new URL('../docs/qa/story-1-1-2-v0-0018-inventory-20261204.json', import.meta.url)));
const columns = parseColumnMap(readFileSync(new URL('../docs/qa/story-1-1-2-v0-column-map-candidate-20261204.csv', import.meta.url), 'utf8'));
const manifest = JSON.parse(readFileSync(new URL('../docs/qa/story-1-1-2-v0-synthetic-evidence-manifest-20261204.json', import.meta.url)));

function withFixture(callback) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(fixture);
    return callback(db);
  } finally {
    db.close();
  }
}

test('V11 rejects FK-clean mismatches introduced on the contact and campaign sides', () => {
  const cases = [
    db => {
      db.exec("INSERT INTO tenants VALUES('qa-other','Synthetic',0,'{}')");
      db.exec("UPDATE contacts SET tenant='qa-other' WHERE id='contact-fixture'");
    },
    db => {
      db.exec("INSERT INTO tenants VALUES('qa-other','Synthetic',0,'{}')");
      db.exec("UPDATE entities SET tenant='qa-other' WHERE id='campaign-fixture'");
    },
    db => db.exec("UPDATE jobs SET tenant='qa-orphan' WHERE id='job-fixture'"),
    db => db.exec("UPDATE contacts SET email='qa-private@example.invalid' WHERE id='contact-fixture'"),
  ];
  for (const mutate of cases) withFixture(db => {
    mutate(db);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    const before = typedSyntheticBags(db, columns);
    const result = inspectSyntheticV0(db, inventory, columns);
    assert.equal(result.sourceClass, 'UNKNOWN');
    assert.deepEqual(result.reasons, ['logical_link_mismatch']);
    assert.equal(result.migrationSourceEligible, false);
    assert.equal(result.activationPermitted, false);
    assert.equal(result.ack, false);
    assert.equal(result.send, false);
    assert.deepEqual(typedSyntheticBags(db, columns), before);
    const publicBytes = JSON.stringify(result);
    for (const sensitive of ['contact@example.invalid', 'qa-private@example.invalid', 'job-fixture', 'campaign-fixture', 'tenant-fixture', 'qa-orphan']) {
      assert.equal(publicBytes.includes(sensitive), false);
    }
  });
});

test('V11 leaves the intact synthetic fixture historical and the manifest unsealed', () => {
  withFixture(db => {
    const before = typedSyntheticBags(db, columns);
    const result = inspectSyntheticV0(db, inventory, columns);
    assert.equal(result.sourceClass, 'LEGACY_UNANCHORED');
    assert.deepEqual(result.reasons, ['operational_policy_pending']);
    assert.deepEqual(typedSyntheticBags(db, columns), before);
  });
  assert.equal(manifest.planSealed, false);
  assert.deepEqual(manifest.gates, {
    migrationSourceEligible:false, activationPermitted:false, ack:false, send:false,
  });
});
