import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { canonicalRowV2, createRowMultisetV2, closeRowMultisetV2 } from '../server/intake/authenticated-row-multiset-v2.mjs';
import { installPersistentRowMultisetSchemaV2, openPersistentRowMultisetV2, initializePersistentRowMultisetV2,
  applyPersistentRowChangesV2, applyPersistentRowNetChangesV2, auditPersistentRowMultisetV2, verifyPersistentRowMultisetRowsV2,
  closePersistentRowMultisetV2 } from '../server/intake/persistent-row-multiset-v2.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { prepareMainCheckpointV2Migration, openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway,
  beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation, pageMainCheckpointV2ReadSet, pageMainCheckpointV2RevisionMembers } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { rebuildInstalledMainCheckpointV2, closeMainCheckpointV2 } from '../server/intake/main-checkpoint-v2.mjs';

const image = (type, value) => canonicalRowV2([{ type, value: value === null ? null : Buffer.from(value) }]);
const values = [image('null', null), image('text', [0, 255, 65]), image('blob', [255, 0]), image('integer', '-9223372036854775808'), image('text', 'e\u0301'), image('text', '😀')];
const insert = row => ({ kind: 'insert', row });
const remove = row => ({ kind: 'delete', row });
function fixture(initial, maxRows = 64) {
  const db = new DatabaseSync(':memory:'); db.exec('BEGIN');
  const options = { db, integrityKey: Buffer.alloc(32, 91), namespace: 'qa-net-delta', tree: 'rows', assertFence: () => true, maxRows };
  installPersistentRowMultisetSchemaV2(options);
  const cap = openPersistentRowMultisetV2(options);
  const root = applyPersistentRowChangesV2(cap, initializePersistentRowMultisetV2(cap), initial.map(insert));
  return { db, options, cap, root, close() { closePersistentRowMultisetV2(cap); db.close(); } };
}

test('QA deterministic multi-image histories match serial and in-memory roots, counts and leaves', () => {
  for (let seed = 1; seed <= 16; seed++) {
    let random = seed;
    const next = () => { random = (Math.imul(random, 1664525) + 1013904223) >>> 0; return random; };
    const initial = [values[0], values[0], values[1], values[2]], counts = [2, 1, 1, 0, 0, 0], changes = [];
    for (let i = 0; i < 48; i++) {
      const index = next() % values.length, deletion = counts[index] > 0 && (next() & 2) !== 0;
      changes.push(deletion ? remove(values[index]) : insert(values[index])); counts[index] += deletion ? -1 : 1;
    }
    const serial = fixture(initial), net = fixture(initial);
    const finalRows = values.flatMap((value, i) => Array.from({ length: counts[i] }, () => value));
    const memory = createRowMultisetV2({ ...net.options, rows: finalRows });
    try {
      const expected = applyPersistentRowChangesV2(serial.cap, serial.root, changes);
      const actual = applyPersistentRowNetChangesV2(net.cap, net.root, changes);
      assert.deepEqual(actual, expected, `seed ${seed}`); assert.equal(actual.hash, memory.root);
      assert.equal(auditPersistentRowMultisetV2(net.cap, actual), true);
      assert.deepEqual(verifyPersistentRowMultisetRowsV2(net.cap, actual, values).map(value => value.count), counts);
    } finally { closeRowMultisetV2(memory); serial.close(); net.close(); }
  }
});

test('QA original event order governs capacity and per-image underflow even when net balances cancel', () => {
  const a = values[0], b = values[1], c = values[2];
  const cases = [
    { initial: [a, b], limit: 2, changes: [remove(a), insert(c), remove(b), insert(a)], valid: true },
    { initial: [b], limit: 3, changes: [remove(a), insert(c), remove(c), insert(a)], valid: false },
    { initial: [a, b], limit: 2, changes: [insert(c), remove(a), remove(c), insert(a)], valid: false },
    { initial: [a, a], limit: 3, changes: [remove(a), insert(b), remove(a), insert(a), remove(b), insert(a)], valid: true },
  ];
  for (const example of cases) {
    const serial = fixture(example.initial, example.limit), net = fixture(example.initial, example.limit);
    try {
      serial.db.exec('SAVEPOINT caller'); net.db.exec('SAVEPOINT caller');
      if (example.valid) {
        const expected = applyPersistentRowChangesV2(serial.cap, serial.root, example.changes);
        const actual = applyPersistentRowNetChangesV2(net.cap, net.root, example.changes);
        assert.deepEqual(actual, expected); assert.equal(auditPersistentRowMultisetV2(net.cap, actual), true);
      } else {
        assert.throws(() => applyPersistentRowChangesV2(serial.cap, serial.root, example.changes));
        assert.throws(() => applyPersistentRowNetChangesV2(net.cap, net.root, example.changes));
        assert.equal(auditPersistentRowMultisetV2(net.cap, net.root), true);
      }
      serial.db.exec('ROLLBACK TO caller; RELEASE caller'); net.db.exec('ROLLBACK TO caller; RELEASE caller');
      assert.equal(auditPersistentRowMultisetV2(serial.cap, serial.root), true);
      assert.equal(auditPersistentRowMultisetV2(net.cap, net.root), true);
    } finally { serial.close(); net.close(); }
  }
});

test('QA normal SQL replacement and repeated images preserve ordered and distinct indexes through rollback', () => {
  const db = new DatabaseSync(':memory:'); let gateway;
  try {
    db.exec(`BEGIN; CREATE TABLE contacts(tenant TEXT,id TEXT PRIMARY KEY,email TEXT UNIQUE,value BLOB);
      CREATE TABLE jobs(id TEXT); CREATE TABLE suppressions(tenant TEXT,email TEXT); CREATE TABLE intake_replay_applied(id TEXT);
      CREATE TABLE campaign_revision_members(revision TEXT,contact TEXT,email TEXT,name TEXT,PRIMARY KEY(revision,contact));
      CREATE TABLE campaign_schedule_intents(id TEXT PRIMARY KEY,tenant TEXT,due_at TEXT);
      INSERT INTO contacts VALUES('t','a','a@example.invalid',x'00'),('t','b','b@example.invalid',x'ff'),('t',NULL,NULL,x'ff00'),('t',NULL,NULL,x'ff00');
      INSERT INTO campaign_revision_members VALUES('r','a','a@example.invalid','Original');
      INSERT INTO campaign_schedule_intents VALUES('i','t','2026-12-02T00:00:00.000Z');`);
    const target = { db, installationId: 'qa', storeId: 'main', generationId: 'new', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 73), assertFence: () => true, maxRows: 1000, maxBytes: 1000000, maxNodes: 100000 };
    const source = { ...target, generationId: 'old' };
    const migration = prepareMainCheckpointV2Migration({ source, target, expectedSourceCommitment: computeMainCommitment(source).commitment });
    gateway = openMainCheckpointV2Gateway({ ...target, expectedRoot: migration.root });
    db.exec('SAVEPOINT caller'); beginMainCheckpointV2Mutation(gateway, migration.root);
    db.exec(`SAVEPOINT discarded; UPDATE contacts SET value=x'11'; ROLLBACK TO discarded; RELEASE discarded;
      INSERT OR REPLACE INTO contacts VALUES('t','a','b@example.invalid',x'1122');
      UPDATE contacts SET value=x'00' WHERE id IS NULL; UPDATE contacts SET value=x'ff00' WHERE id IS NULL;
      UPDATE campaign_revision_members SET name='Temporary'; UPDATE campaign_revision_members SET name='Original';
      UPDATE campaign_schedule_intents SET due_at='2026-12-03T00:00:00.000Z'; UPDATE campaign_schedule_intents SET due_at='2026-12-02T00:00:00.000Z';`);
    const result = finishMainCheckpointV2Mutation(gateway), rebuilt = rebuildInstalledMainCheckpointV2(target);
    try { assert.equal(result.commitment, rebuilt.root); } finally { closeMainCheckpointV2(rebuilt); }
    const read = pageMainCheckpointV2ReadSet(gateway, { expectedGlobalRoot: result.commitment, indexId: 'read_contacts_scope_v1', cells: [{ type: 'text', value: Buffer.from('t') }] });
    assert.equal(read.complete, true); assert.equal(read.cardinality, 3); assert.equal(read.items.length, 2);
    const members = pageMainCheckpointV2RevisionMembers(gateway, { expectedGlobalRoot: result.commitment, tenant: 't', revision: 'r', limit: 128 });
    assert.equal(members.rows[0].name, 'Original'); assert.equal(members.complete, true);
    closeMainCheckpointV2Gateway(gateway); gateway = null;
    db.exec('ROLLBACK TO caller; RELEASE caller');
    gateway = openMainCheckpointV2Gateway({ ...target, expectedRoot: migration.root });
    assert.equal(db.prepare('SELECT count(*) n FROM contacts').get().n, 4);
  } finally { closeMainCheckpointV2Gateway(gateway); db.close(); }
});
