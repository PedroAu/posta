import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { inspectSyntheticV0, parseColumnMap, typedSyntheticBags } from './helpers/legacy-v0-synthetic-harness.mjs';

const fixture = readFileSync(new URL('./fixtures/legacy-v0.sql', import.meta.url), 'utf8');
const inventory = JSON.parse(readFileSync(new URL('../docs/qa/story-1-1-2-v0-0018-inventory-20261204.json', import.meta.url)));
const map = parseColumnMap(readFileSync(new URL('../docs/qa/story-1-1-2-v0-column-map-candidate-20261204.csv', import.meta.url), 'utf8'));
const manifest = JSON.parse(readFileSync(new URL('../docs/qa/story-1-1-2-v0-synthetic-evidence-manifest-20261204.json', import.meta.url)));
const hash = value => createHash('sha256').update(value).digest('hex');

function withFixture(callback, sql = fixture) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(sql);
    return callback(db);
  } finally {
    db.close();
  }
}

test('V01: exact fixture and all 53 columns classify as historical V0 with every operational gate closed', () => {
  assert.equal(hash(fixture), inventory.fixtureSha256);
  assert.equal(map.length, 53);
  assert.deepEqual(Object.fromEntries(['P','D','H?'].map(code =>
    [code, map.filter(row => row.disposition === code).length])), {'P':30,'D':20,'H?':3});
  withFixture(db => {
    const result = inspectSyntheticV0(db, inventory, map);
    assert.equal(result.sourceClass, 'LEGACY_UNANCHORED');
    assert.deepEqual(result.reasons, ['operational_policy_pending']);
    assert.equal(result.migrationSourceEligible, false);
    assert.equal(result.activationPermitted, false);
    assert.equal(result.ack, false);
    assert.equal(result.send, false);
  });
});

test('V02 static pins: all 53 addresses exist in 0018 and migrations 0001-0018 retain inventoried bytes', () => {
  const target = new Map(inventory.destination.tables.map(table => [table.name, table]));
  assert.equal(target.size, 52);
  for (const row of map) {
    const column = target.get(row.target_table)?.columns.find(item => item.name === row.target_column);
    assert.ok(column, `${row.target_table}.${row.target_column}`);
    assert.equal(column.type, row.sqlite_type);
    assert.equal(column.notnull, Number(row.not_null));
    assert.equal(column.pk, Number(row.pk));
  }
  assert.equal(inventory.applied.length, 18);
  assert.equal(Object.keys(inventory.migrationSources).length, 18);
  for (const [file, expected] of Object.entries(inventory.migrationSources)) {
    assert.match(file, /^server\/migrations\/00(0[1-9]|1[0-8])-[a-z0-9-]+\.mjs$/);
    assert.equal(hash(readFileSync(new URL(`../${file}`, import.meta.url))), expected, file);
  }
  // This is a static pin check, not a sealed V0 conversion plan or a live
  // source head. The 0018 destination is never selected by this harness.
  assert.match(inventory.destinationCataloguePin, /^[0-9a-f]{64}$/);
});

test('V02 synthetic evidence manifest pins only local inputs and keeps every operational gate closed', () => {
  assert.equal(manifest.protocol, 'POSTA_LEGACY_V0_SYNTHETIC_EVIDENCE_V1');
  assert.equal(manifest.sourceClass, 'LEGACY_UNANCHORED');
  assert.equal(manifest.sourceFixtureSha256, hash(fixture));
  assert.equal(manifest.inventorySha256, hash(readFileSync(new URL('../docs/qa/story-1-1-2-v0-0018-inventory-20261204.json', import.meta.url))));
  assert.equal(manifest.columnMapSha256, hash(readFileSync(new URL('../docs/qa/story-1-1-2-v0-column-map-candidate-20261204.csv', import.meta.url))));
  assert.equal(manifest.sourceCatalogueSha256, inventory.sourceCatalogSha256);
  assert.equal(manifest.destinationCataloguePin, inventory.destinationCataloguePin);
  assert.equal(manifest.migrationCount, 18);
  assert.deepEqual(manifest.gates, {migrationSourceEligible:false, activationPermitted:false, ack:false, send:false});
  assert.equal(manifest.planSealed, false);
  assert.equal(manifest.sourceRowsObserved, 'synthetic-fixture-only');
});

test('V06/V08/V10 fixture-only values outside reviewed samples stay UNKNOWN without disclosing bytes', () => {
  const variants = [
    db => db.prepare("INSERT INTO meta VALUES('posta_maintenance_lease:fake','secret@example.invalid')").run(),
    db => db.exec('DELETE FROM meta'),
    db => db.prepare("UPDATE jobs SET status='queued'").run(),
    db => db.prepare("UPDATE contacts SET status='subscribed'").run(),
    db => db.prepare("UPDATE job_feedback SET status='delivered'").run(),
  ];
  for (const mutate of variants) withFixture(db => {
    mutate(db);
    const result = inspectSyntheticV0(db, inventory, map);
    assert.equal(result.sourceClass, 'UNKNOWN');
    assert.ok(result.reasons.includes('fixture_value_unmapped'));
    assert.equal(result.migrationSourceEligible, false);
    assert.equal(result.ack, false);
    assert.equal(result.send, false);
    assert.equal(JSON.stringify(result).includes('secret@example.invalid'), false);
  });
});

test('V01: extra object, extra column, altered declaration and V1/V2 marker never enter the V0 route', () => {
  const variants = [
    db => db.exec('CREATE TABLE unexpected_fixture_object(id TEXT)'),
    db => db.exec('ALTER TABLE contacts ADD COLUMN extra TEXT'),
    db => db.exec('CREATE TABLE schema_migrations(id TEXT PRIMARY KEY)'),
    db => db.exec('CREATE TABLE posta_freshness_head(position TEXT)'),
  ];
  for (const mutate of variants) withFixture(db => {
    mutate(db);
    const result = inspectSyntheticV0(db, inventory, map);
    assert.equal(result.sourceClass, 'UNKNOWN');
    assert.ok(result.reasons.includes('catalog_mismatch'));
    assert.equal(result.migrationSourceEligible, false);
  });
  const altered = fixture.replace('consent INTEGER NOT NULL', 'consent TEXT NOT NULL');
  assert.notEqual(altered, fixture);
  const result = withFixture(inner => inspectSyntheticV0(inner, inventory, map), altered);
  assert.equal(result.sourceClass, 'UNKNOWN');
});

test('V01: effective SQLite storage classes reject values that the V0 declaration alone permits', () => {
  const variants = [
    db => db.prepare("UPDATE contacts SET consent='not-an-integer'").run(),
    db => db.exec("UPDATE users SET name=x'00FF'"),
    db => db.exec("UPDATE jobs SET error=x'CAFE'"),
  ];
  for (const mutate of variants) withFixture(db => {
    const before = typedSyntheticBags(db, map);
    mutate(db);
    const report = inspectSyntheticV0(db, inventory, map);
    assert.equal(report.sourceClass, 'UNKNOWN');
    assert.ok(report.reasons.includes('storage_class_mismatch'));
    assert.equal(report.migrationSourceEligible, false);
    assert.equal(report.ack, false);
    assert.equal(report.send, false);
    assert.notDeepEqual(typedSyntheticBags(db, map), before);
  });
  withFixture(db => {
    // A declared nullable field with an actual NULL is a valid storage class.
    assert.equal(db.prepare('SELECT typeof(error) AS storage FROM jobs').get().storage, 'null');
    assert.equal(inspectSyntheticV0(db, inventory, map).sourceClass, 'LEGACY_UNANCHORED');
  });
});

test('V18: typed bags retain complete V0 rows and ignore read order without disclosing values', () => {
  withFixture(db => {
    const before = typedSyntheticBags(db, map);
    assert.equal(Object.keys(before).length, 10);
    assert.equal(Object.values(before).reduce((sum, item) => sum + item.rows, 0), 10);
    inspectSyntheticV0(db, inventory, map);
    assert.deepEqual(typedSyntheticBags(db, map), before);
    db.prepare("UPDATE jobs SET error='synthetic provider error' WHERE id='job-fixture'").run();
    const after = typedSyntheticBags(db, map);
    assert.notEqual(after.jobs.sha256, before.jobs.sha256);
    assert.equal(JSON.stringify(after).includes('synthetic provider error'), false);
  });
});

test('V18: typed bags preserve row count and bytes across insertion order', () => {
  const extra = [
    ['a-fixture', 'a@example.invalid', 'Nome, | ☃\u0000 fim'],
    ['b-fixture', 'b@example.invalid', 'Nome |, ☃\u0000 fim'],
  ];
  function withOrder(order) {
    return withFixture(db => {
      const insert = db.prepare("INSERT INTO contacts VALUES(?,'tenant-fixture',?,?,'Curso','unsubscribed',0,'fixture','2026-10-25T12:00:00.000Z')");
      for (const [id, email, name] of order) insert.run(id, email, name);
      return typedSyntheticBags(db, map);
    });
  }
  const forward = withOrder(extra);
  const reverse = withOrder([...extra].reverse());
  assert.deepEqual(forward, reverse);
  assert.equal(forward.contacts.rows, 3);
  assert.notEqual(forward.contacts.sha256, withFixture(db => typedSyntheticBags(db, map)).contacts.sha256);
  const changed = withOrder([extra[0], [extra[1][0], extra[1][1], extra[0][2]]]);
  assert.notEqual(changed.contacts.sha256, forward.contacts.sha256);
  assert.equal(JSON.stringify(forward).includes('a@example.invalid'), false);
  assert.equal(JSON.stringify(forward).includes('Nome'), false);
});

test('V03/V05: future session and signing key remain historical; no token or key is emitted', () => {
  withFixture(db => {
    db.prepare('UPDATE sessions SET expires=?').run(4102444800);
    db.prepare("UPDATE meta SET value='synthetic-private-key' WHERE key='signing_key'").run();
    const report = inspectSyntheticV0(db, inventory, map);
    assert.equal(report.sourceClass, 'LEGACY_UNANCHORED');
    assert.equal(report.migrationSourceEligible, false);
    assert.equal(report.send, false);
    assert.equal(JSON.stringify(report).includes('synthetic-private-key'), false);
    assert.equal(JSON.stringify(report).includes('session-fixture'), false);
  });
});

test('V11: orphan with foreign keys disabled is rejected while synthetic evidence stays present', () => {
  withFixture(db => {
    db.exec('PRAGMA foreign_keys=OFF');
    db.prepare("INSERT INTO job_feedback VALUES('orphan-job','complained','2026-12-04T00:00:00Z')").run();
    const report = inspectSyntheticV0(db, inventory, map);
    assert.equal(report.sourceClass, 'UNKNOWN');
    assert.ok(report.reasons.includes('foreign_key_failed'));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM job_feedback WHERE job='orphan-job'").get().n, 1);
  });
});

test('V11: undeclared job links reject missing, cross-tenant and email-divergent references', () => {
  const variants = [
    db => db.prepare("UPDATE jobs SET contact='missing-contact' WHERE id='job-fixture'").run(),
    db => db.prepare("UPDATE jobs SET campaign='missing-campaign' WHERE id='job-fixture'").run(),
    db => {
      db.prepare("INSERT INTO tenants VALUES('tenant-other','Other synthetic tenant',0,'{}')").run();
      db.prepare("UPDATE jobs SET tenant='tenant-other' WHERE id='job-fixture'").run();
    },
    db => db.prepare("UPDATE jobs SET email='other@example.invalid' WHERE id='job-fixture'").run(),
  ];
  for (const mutate of variants) withFixture(db => {
    mutate(db);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    const before = typedSyntheticBags(db, map);
    const report = inspectSyntheticV0(db, inventory, map);
    assert.equal(report.sourceClass, 'UNKNOWN');
    assert.ok(report.reasons.includes('logical_link_mismatch'));
    assert.equal(report.migrationSourceEligible, false);
    assert.equal(report.ack, false);
    assert.equal(report.send, false);
    assert.deepEqual(typedSyntheticBags(db, map), before);
    assert.equal(JSON.stringify(report).includes('other@example.invalid'), false);
  });
});

test('V07: fixture consent bit and suppression relation remain historical or UNKNOWN', () => {
  withFixture(db => {
    db.prepare('UPDATE contacts SET consent=0').run();
    const report = inspectSyntheticV0(db, inventory, map);
    assert.equal(report.sourceClass, 'LEGACY_UNANCHORED');
    assert.equal(report.migrationSourceEligible, false);
    assert.equal(report.send, false);
  });
  const variants = [
    [db => db.prepare('UPDATE contacts SET consent=2').run(), 'fixture_consent_unmapped'],
    [db => db.prepare('UPDATE contacts SET consent=-1').run(), 'fixture_consent_unmapped'],
    [db => db.exec('DELETE FROM suppressions'), 'fixture_suppression_relation_unmapped'],
    [db => db.prepare("UPDATE suppressions SET tenant='tenant-other'").run(), 'fixture_suppression_relation_unmapped'],
    [db => db.prepare("UPDATE suppressions SET email='orphan@example.invalid'").run(), 'fixture_suppression_relation_unmapped'],
    [db => db.prepare("INSERT INTO suppressions VALUES('tenant-fixture','orphan@example.invalid','2026-12-04T00:00:00Z')").run(), 'fixture_suppression_relation_unmapped'],
  ];
  for (const [mutate, reason] of variants) withFixture(db => {
    mutate(db);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    const before = typedSyntheticBags(db, map);
    const report = inspectSyntheticV0(db, inventory, map);
    assert.equal(report.sourceClass, 'UNKNOWN');
    assert.ok(report.reasons.includes(reason));
    assert.equal(report.migrationSourceEligible, false);
    assert.equal(report.activationPermitted, false);
    assert.equal(report.ack, false);
    assert.equal(report.send, false);
    assert.deepEqual(typedSyntheticBags(db, map), before);
    assert.equal(JSON.stringify(report).includes('orphan@example.invalid'), false);
    assert.equal(JSON.stringify(report).includes('tenant-other'), false);
  });
});

test('V19: refusal output contains only bounded reason codes, no row or secret bytes', () => {
  withFixture(db => {
    db.prepare("INSERT INTO meta VALUES('unknown_fixture_key','fake-secret@example.invalid')").run();
    const report = inspectSyntheticV0(db, inventory, map);
    assert.equal(report.migrationSourceEligible, false);
    assert.equal(JSON.stringify(report).includes('fake-secret@example.invalid'), false);
    assert.equal(JSON.stringify(report).includes('token-fixture'), false);
  });
});
