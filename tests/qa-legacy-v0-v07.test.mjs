import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inspectSyntheticV0, parseColumnMap, typedSyntheticBags } from './helpers/legacy-v0-synthetic-harness.mjs';

const source = readFileSync(new URL('./fixtures/legacy-v0.sql', import.meta.url), 'utf8');
const inventory = JSON.parse(readFileSync(new URL('../docs/qa/story-1-1-2-v0-0018-inventory-20261204.json', import.meta.url)));
const columns = parseColumnMap(readFileSync(new URL('../docs/qa/story-1-1-2-v0-column-map-candidate-20261204.csv', import.meta.url), 'utf8'));
const manifest = JSON.parse(readFileSync(new URL('../docs/qa/story-1-1-2-v0-synthetic-evidence-manifest-20261204.json', import.meta.url)));

function withSource(callback) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(source);
    return callback(db);
  } finally {
    db.close();
  }
}

function checkClosed(result, before, db, expectedReason) {
  assert.equal(result.sourceClass, 'UNKNOWN');
  assert.deepEqual(result.reasons, [expectedReason]);
  assert.equal(result.state, 'UNKNOWN');
  for (const gate of ['migrationSourceEligible', 'activationPermitted', 'ack', 'send']) {
    assert.equal(result[gate], false);
  }
  assert.deepEqual(typedSyntheticBags(db, columns), before);
  const publicResult = JSON.stringify(result);
  for (const sensitive of ['contact@example.invalid', 'private-qa@example.invalid', 'tenant-qa', 'contact-fixture', 'session-fixture']) {
    assert.equal(publicResult.includes(sensitive), false);
  }
}

test('QA V07: consent 0 remains historical and never enables migration or send', () => {
  withSource(db => {
    db.prepare('UPDATE contacts SET consent=0').run();
    const before = typedSyntheticBags(db, columns);
    const result = inspectSyntheticV0(db, inventory, columns);
    assert.equal(result.sourceClass, 'LEGACY_UNANCHORED');
    assert.deepEqual(result.reasons, ['operational_policy_pending']);
    assert.equal(result.migrationSourceEligible, false);
    assert.equal(result.activationPermitted, false);
    assert.equal(result.ack, false);
    assert.equal(result.send, false);
    assert.deepEqual(typedSyntheticBags(db, columns), before);
  });
  assert.equal(manifest.planSealed, false);
  assert.deepEqual(manifest.gates, {
    migrationSourceEligible:false, activationPermitted:false, ack:false, send:false,
  });
});

test('QA V07: FK-clean consent and suppression variants stay UNKNOWN without mutating bags', () => {
  const variants = [
    [db => db.prepare('UPDATE contacts SET consent=2').run(), 'fixture_consent_unmapped'],
    [db => db.prepare('UPDATE contacts SET consent=-1').run(), 'fixture_consent_unmapped'],
    [db => db.exec('DELETE FROM suppressions'), 'fixture_suppression_relation_unmapped'],
    [db => db.prepare("UPDATE suppressions SET tenant='tenant-qa'").run(), 'fixture_suppression_relation_unmapped'],
    [db => db.prepare("UPDATE suppressions SET email='private-qa@example.invalid'").run(), 'fixture_suppression_relation_unmapped'],
    [db => db.prepare("INSERT INTO suppressions VALUES('tenant-qa','private-qa@example.invalid','2026-12-04T00:00:00Z')").run(), 'fixture_suppression_relation_unmapped'],
  ];
  for (const [change, expectedReason] of variants) withSource(db => {
    change(db);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    const before = typedSyntheticBags(db, columns);
    checkClosed(inspectSyntheticV0(db, inventory, columns), before, db, expectedReason);
  });
});
