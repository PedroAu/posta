// Story 0.2. Negative contract examples only. No source, authority or live spool.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initializeManagedSpoolSchema } from '../server/intake/spool-schema.mjs';
import { appendCandidateReceiptOrder, initializeCandidateReceiptOrder } from '../server/intake/spool-sequence-candidate.mjs';
import { classifyRevisionIdentityBusinessCatalogueV2 as catalogue } from '../server/intake/stage-revision-identity-schema-v2.mjs';
import migration from '../server/migrations/fixtures/0019-campaign-revision-receipts.mjs';
import { createConversionAttempt, runConversion } from './helpers/legacy-v0-materialization-fixture.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest();
const at = '2026-12-16T00:00:00Z';
const scope = ['fixture', 'tenant', 'generation'];
// Independent synthetic plaintext, in receipt order (deliberately not lexical).
const sample = [
  { id: 'z', kind: 'sns', payload: Buffer.from('sample-event') },
  { id: 'a', kind: 'unsubscribe', payload: Buffer.from('sample-revocation') },
];

function proposals() {
  const url = new URL('../docs/architecture/ingress-source-cut-data-contract-20261204.md', import.meta.url);
  const blocks = [...readFileSync(url, 'utf8').matchAll(/^```sql\n([\s\S]*?)^```$/gm)].map(match => match[1]);
  assert.deepEqual(blocks.map(sql => hash(sql).toString('hex')), [
    '8f58b95bec3ada126b8baab8d6c0c12fd7337e2eb749e7ee7a7de2ad68e0b479',
    'e822a631052e59931c6aad1601b47cf2ce8ed3acf4b583e3d30b66e82d73ecfb',
  ]);
  return blocks;
}

async function disposableMain(t) {
  const pair = createConversionAttempt(t);
  assert.equal((await runConversion(pair)).result, 'created');
  const bytes = readFileSync(join(pair.dir, 'candidate.sqlite'));
  const record = JSON.parse(readFileSync(join(pair.dir, 'prepared.json'), 'utf8'));
  assert.equal(hash(bytes).toString('hex'), record.target.digest);
  const dir = mkdtempSync(join(tmpdir(), 'posta-cut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clone = join(dir, 'clone.sqlite');
  writeFileSync(clone, bytes, { flag: 'wx', mode: 0o600 });
  return new DatabaseSync(clone);
}

function seed(spool, main) {
  for (const [index, { id, kind, payload }] of sample.entries()) {
    // Placeholder encryption fields and dedup digest, deliberately distinct from replay SHA-256.
    spool.prepare(`INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,'policy',?,?,'key','epoch',
      zeroblob(12),zeroblob(16),zeroblob(16),?,'pending')`).run(id, ...scope, kind, hash(id), hash(kind), at);
    appendCandidateReceiptOrder(spool, id);
    spool.prepare('INSERT INTO intake_cut_data_order VALUES(?,?,?)').run(index + 1, id, index + 1);
    main.prepare('INSERT INTO intake_replay_applied VALUES(?,?,?,?)').run(scope[0], id, hash(payload), at);
    spool.prepare("UPDATE intake_spool_intents SET state='applied' WHERE id=?").run(id);
  }
}

// Necessary comparisons for this fixed sample only. Does not verify effects,
// authentication, journal, barrier or external coverage. Never issues a grant.
function compareSample(spool, main) {
  const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  assert.equal(count(spool, 'intake_spool_conflicts'), 0);
  for (const table of ['intake_spool_intents', 'intake_candidate_receipt_order', 'intake_cut_data_order']) {
    assert.equal(count(spool, table), sample.length);
  }
  assert.equal(count(main, 'intake_replay_applied'), sample.length);
  // SQL equality with bound TEXT checks the complete value, including bytes after a NUL.
  const receipt = spool.prepare(`SELECT 1 FROM intake_cut_data_order d
    JOIN intake_candidate_receipt_order r ON r.sequence=d.receipt_sequence AND r.intent_id=d.intent_id
    JOIN intake_spool_intents i ON i.id=d.intent_id
    WHERE d.data_seq=? AND r.sequence=? AND i.id=? AND i.installation=? AND i.tenant=?
      AND i.generation=? AND i.kind=? AND i.digest=? AND i.state='applied'`);
  const marker = main.prepare(`SELECT 1 FROM intake_replay_applied
    WHERE installation=? AND intent_id=? AND payload_digest=?`);
  for (const [index, { id, kind, payload }] of sample.entries()) {
    assert.ok(receipt.get(index + 1, index + 1, id, ...scope, kind, hash(kind)));
    assert.ok(marker.get(scope[0], id, hash(payload)));
  }
}

test('two prospective 0019 catalogues cannot be composed and equal totals cannot prove coverage', async t => {
  const [spoolSql, mainSql] = proposals();
  const main = await disposableMain(t);
  const spool = new DatabaseSync(':memory:');
  try {
    for (const db of [main, spool]) db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; BEGIN IMMEDIATE');
    assert.equal(catalogue(main), '0018');
    main.exec(mainSql);
    assert.equal(catalogue(main), undefined);
    assert.throws(() => migration.up(main), /Catálogo de recibos/);
    main.exec('ROLLBACK; BEGIN IMMEDIATE');
    migration.up(main);
    assert.equal(catalogue(main), '0019');
    main.exec(mainSql);
    assert.equal(catalogue(main), undefined);
    assert.throws(() => migration.validateSchema(main), /Catálogo de recibos/);

    initializeManagedSpoolSchema(spool);
    initializeCandidateReceiptOrder(spool);
    spool.exec(spoolSql);
    const zero = Buffer.alloc(32);
    const n = sample.length;
    const fields = ['cut', 'op', ...scope, 'epoch', 'policy', n, zero, n, zero, zero, zero, zero, '0', 'a'.repeat(64), n, at];
    assert.equal(main.prepare('SELECT COUNT(*) AS n FROM intake_replay_applied').get().n, 0);
    assert.equal(main.prepare(`INSERT INTO intake_cut_main_checkpoints VALUES(${fields.map(() => '?').join(',')})`).run(...fields).changes, 1);
    seed(spool, main);
    assert.throws(() => main.exec("INSERT INTO intake_replay_applied SELECT * FROM intake_replay_applied"), /UNIQUE/);
    assert.throws(() => spool.exec("UPDATE intake_cut_data_order SET data_seq=3 WHERE data_seq=2"), /immutable/);
    compareSample(spool, main);
    for (const [label, db, sql] of [
      ['unexpected intent', main, "UPDATE intake_replay_applied SET intent_id='other' WHERE intent_id='z'"],
      ['intent with NUL suffix', main, "UPDATE intake_replay_applied SET intent_id=intent_id||char(0)||'x'"],
      ['marker from another installation', main, "UPDATE intake_replay_applied SET installation='other'"],
      ['incorrect payload digest', main, "UPDATE intake_replay_applied SET payload_digest=zeroblob(32)"],
      ['dedup digest substituted for replay digest', main,
        "UPDATE intake_replay_applied SET payload_digest=x'" + hash('sns').toString('hex') + "' WHERE intent_id='z'"],
      ['missing marker', main, "DELETE FROM intake_replay_applied WHERE intent_id='z'"],
      ['extra marker', main, "INSERT INTO intake_replay_applied SELECT installation,'extra',payload_digest,applied_at FROM intake_replay_applied LIMIT 1"],
      ['tenant with NUL suffix', spool, "UPDATE intake_spool_intents SET tenant=tenant||char(0)||'x'"],
      ['unexpected generation', spool, "UPDATE intake_spool_intents SET generation='other'"],
      ['intent from another installation', spool, "UPDATE intake_spool_intents SET installation='other'"],
      ['quarantine', spool, "UPDATE intake_spool_intents SET state='quarantine' WHERE id='z'"],
      ['pending replay', spool, "UPDATE intake_spool_intents SET state='pending' WHERE id='a'"],
      ['spool conflict', spool, "INSERT INTO intake_spool_conflicts SELECT delivery,created_at FROM intake_spool_intents LIMIT 1"],
      ['sequence gap', spool, "DROP TRIGGER intake_cut_data_order_no_update; UPDATE intake_cut_data_order SET data_seq=3 WHERE data_seq=2"],
      ['permutation with matching counts and maxima', spool, "DROP TRIGGER intake_cut_data_order_no_update; UPDATE intake_cut_data_order SET data_seq=3 WHERE data_seq=2; UPDATE intake_cut_data_order SET data_seq=2 WHERE data_seq=1; UPDATE intake_cut_data_order SET data_seq=1 WHERE data_seq=3"],
    ]) {
      await t.test(label, () => {
        db.exec('SAVEPOINT damage');
        try {
          db.exec(sql);
          assert.throws(() => compareSample(spool, main), assert.AssertionError);
        } finally { db.exec('ROLLBACK TO damage; RELEASE damage'); }
      });
    }
    compareSample(spool, main);
  } finally {
    for (const db of [main, spool]) {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
    }
  }
});
