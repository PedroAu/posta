import assert from 'node:assert/strict';
import test from 'node:test';
import {backup, DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executeCampaignRevisionReceiptInTransaction as execute} from '../server/campaign-revision-receipts.mjs';
import {closeMainCheckpointV2, rebuildInstalledMainCheckpointV2, rebuildMainCheckpointV2} from '../server/intake/main-checkpoint-v2.mjs';
import {checkpointBusinessCatalogueHashV2, supportsStageRevisionIdentitySchemaV2} from '../server/intake/stage-revision-identity-schema-v2.mjs';
import {operationalScheduleStore} from '../server/intake/operational-schedule-domain.mjs';
import {loadMigrations} from '../server/migrations/runner.mjs';
import migration, {FIXTURE_REVISION_RECEIPT_SCHEMA_PIN} from '../server/migrations/fixtures/0019-campaign-revision-receipts.mjs';
import {createMainV3Fixture} from './helpers/operational-main-v3-fixture.mjs';
import {operationalV2AuthorityFixtureIdentity} from './helpers/operational-v2-authority-fixture.mjs';
import {populateOperationalScheduleFixture} from './helpers/operational-schedule-seed.mjs';

const now = Date.parse('2026-11-10T12:00:00.000Z');
const scope = {installationId: 'installation', storeId: 'main', tenant: 'tenant', actor: 'actor', campaign: 'campaign'};
const request = (payload, options = {}) => ({...scope, operationId: randomUUID(), payload, ...options});
const review = () => request({action: 'review', purpose: ' Finalidade confidencial da fixture ',
  windowStart: '2026-11-10T08:00:00-03:00', windowEnd: '2026-11-10T10:00:00-03:00'});
const protectedTables = [
  'campaign_revisions', 'campaign_revision_identity', 'campaign_revision_members', 'campaign_approvals',
  'campaign_revision_receipts', 'campaign_job_approvals', 'jobs',
];

function transact(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function source(t, path = ':memory:') {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec('PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF');
  const migrations = await loadMigrations();
  assert.equal(migrations.at(-1).id, '0018');
  transact(db, () => {
    for (const item of migrations) item.up(db);
  });
  populateOperationalScheduleFixture(db, {now: now - 120000, contacts: 2});
  return db;
}

function install(db) {
  transact(db, () => migration.up(db));
  migration.validateSchema(db);
}

function apply(db, input, utc = now) {
  return transact(db, () => execute(operationalScheduleStore(db), input, utc));
}

const rows = (db, table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all();
const image = db => protectedTables.map(table => rows(db, table));

function checkpoint(db) {
  return transact(db, () => {
    const result = rebuildMainCheckpointV2({
      db, installationId: 'installation', storeId: 'main', generationId: 'generation', epochId: 'epoch',
      policyVersion: 'test', integrityKey: Buffer.alloc(32, 23), maxRows: 10000, maxBytes: 10000000,
      assertFence: () => true,
    });
    try {
      const receipt = result.tables.find(table => table.name === 'campaign_revision_receipts');
      assert.ok(receipt);
      return {root: result.root, receipt};
    } finally {
      closeMainCheckpointV2(result);
    }
  });
}

test('0019 só aceita o catálogo 0018 exato e instala recibos vazios sem alterar vínculos históricos', async t => {
  const db = await source(t);
  const historical = protectedTables.filter(table => table !== 'campaign_revision_receipts');
  const before = historical.map(table => rows(db, table));
  db.exec('CREATE TABLE inesperada(value TEXT)');
  assert.throws(() => install(db), /catálogo.*incompatível/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='campaign_revision_receipts'").get().n, 0);
  db.exec('DROP TABLE inesperada');
  install(db);
  assert.deepEqual(historical.map(table => rows(db, table)), before);
  assert.deepEqual(rows(db, 'campaign_revision_receipts'), []);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('perda de resposta e restauração recuperam projeção histórica e idempotent original por UUID', async t => {
  const path = mkdtempSync(join(tmpdir(), 'posta-revision-receipt-'));
  t.after(() => rmSync(path, {recursive: true, force: true}));
  const db = await source(t, join(path, 'main.sqlite'));
  install(db);
  const noReceipts = checkpoint(db);
  assert.equal(noReceipts.receipt.count, 0);
  const pending = review();
  const created = apply(db, pending);
  assert.equal(created.status, 201);
  const approval = request({action: 'approve', revision: created.body.id});
  const approved = apply(db, approval);
  const another = request(approval.payload);
  assert.equal(approved.status, 200);
  assert.equal(approved.body.idempotent, false);
  assert.deepEqual(apply(db, another), {status: 200, body: {...approved.body, idempotent: true}});
  const replacement = apply(db, review());
  assert.notEqual(replacement.body.id, created.body.id);
  const canonicalReplay = {...pending, payload: {...pending.payload, windowStart: '2026-11-10T11:00:00Z'}};

  // A fresh handle receives the original result after the earlier response was discarded.
  const snapshot = join(path, 'restored.sqlite');
  await backup(db, snapshot);
  const restored = new DatabaseSync(snapshot);
  t.after(() => restored.close());
  restored.exec('PRAGMA recursive_triggers=ON');
  migration.validateSchema(restored);
  const expected = image(db);
  const root = checkpoint(db);
  assert.equal(root.receipt.count, 4);
  assert.notEqual(root.root, noReceipts.root);
  assert.deepEqual(checkpoint(restored), root);
  const late = Date.parse('2026-11-11T00:00:00Z');
  assert.deepEqual(apply(restored, canonicalReplay, late), created);
  assert.deepEqual(apply(restored, approval, late), approved);
  assert.equal(apply(restored, another, late).body.idempotent, true);
  assert.throws(() => apply(restored, {...pending, payload: {...pending.payload, purpose: 'Outra'}}, late), {status: 409});
  assert.throws(() => apply(restored, {...pending, payload: approval.payload}, late), {status: 409});
  assert.deepEqual(image(restored), expected);
  assert.doesNotMatch(JSON.stringify(rows(restored, 'campaign_revision_receipts')),
    /Finalidade confidencial|example\.invalid|audience|blocks/);
  assert.throws(() => apply(restored, {...pending, installationId: 'other-installation'}, late), {status: 503});

  // An invalid historical payload fails closed after request identity matching.
  restored.exec('DROP TRIGGER approval_revision_immutable');
  restored.prepare("UPDATE campaign_revisions SET payload='null' WHERE id=?").run(created.body.id);
  assert.throws(() => apply(restored, canonicalReplay, late), {status: 503});
  assert.throws(() => apply(restored, {...pending, payload: approval.payload}, late), {status: 409});

  // A copied receipt with a missing typed historical link cannot be replayed.
  restored.exec('PRAGMA foreign_keys=OFF; DROP TRIGGER revision_identity_no_delete');
  restored.prepare('DELETE FROM campaign_revision_identity WHERE id=?').run(created.body.id);
  assert.throws(() => apply(restored, canonicalReplay, late), {status: 503});
  assert.throws(() => apply(restored, approval, late), {status: 503});
});

test('rejeição fechada tem recibo terminal e falha técnica reverte efeito antes da saída', async t => {
  const db = await source(t);
  install(db);
  const before = image(db);
  const pending = review();
  const scoped = {
    get isTransaction() { return db.isTransaction; },
    exec: db.exec.bind(db),
    prepare(sql) {
      if (sql.startsWith('INSERT INTO campaign_revision_receipts')) throw new Error('Falha do armazenamento da fixture');
      return db.prepare(sql);
    },
  };
  db.exec('BEGIN IMMEDIATE');
  assert.throws(() => execute(operationalScheduleStore(scoped), pending, now), /Falha do armazenamento/);
  assert.deepEqual(image(db), before);
  db.exec('ROLLBACK');
  const expired = Date.parse(pending.payload.windowEnd);
  const rejected = apply(db, pending, expired);
  assert.equal(rejected.status, 409);
  assert.deepEqual(apply(db, pending, now), rejected);
  assert.equal(rows(db, 'campaign_revision_receipts')[0].reject_code, 'review_window_expired');
  assert.deepEqual(image(db).filter((_, i) => protectedTables[i] !== 'campaign_revision_receipts'),
    before.filter((_, i) => protectedTables[i] !== 'campaign_revision_receipts'));
});

test('recibo protege substituição e escopo inclusive com foreign keys e triggers recursivos desligados', async t => {
  const db = await source(t);
  install(db);
  const pending = review();
  const outcome = apply(db, pending);
  db.exec('PRAGMA foreign_keys=OFF; PRAGMA recursive_triggers=OFF');
  assert.throws(() => db.exec('UPDATE campaign_revision_receipts SET status=409'), /imutável/);
  assert.throws(() => db.exec('DELETE FROM campaign_revision_receipts'), /imutável/);
  assert.throws(() => db.exec('INSERT OR REPLACE INTO campaign_revision_receipts SELECT * FROM campaign_revision_receipts'), /Vínculo/);
  assert.throws(() => db.prepare(`INSERT INTO campaign_revision_receipts
    SELECT 'foreign',actor,campaign,operation_id,?,contract_version,action,request_digest,finished_at,status,
      revision_id,approval_id,idempotent,reject_code FROM campaign_revision_receipts`).run('a'.repeat(64)), /Vínculo/);
  const other = apply(db, {...pending, tenant: 'foreign'});
  assert.deepEqual(other, {status: 404, body: {error: 'Campanha não encontrada.'}});
  assert.equal(rows(db, 'campaign_revision_receipts').length, 2);
  assert.deepEqual(apply(db, pending), outcome);
});

test('linhagem MAIN sintética autentica o catálogo de recibos e rejeita drift sem selecionar 0018', {
  skip: process.platform !== 'linux',
}, async t => {
  const previous = Object.fromEntries(['NODE_ENV', 'POSTA_TEST_SLICE', 'AWS_LAMBDA_FUNCTION_NAME'].map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  let pending, expected;
  const main = await createMainV3Fixture({
    staging: true, compact: true, runtimeStatus: true, reviewedBatchSchema: true,
    queueControls: true, revisionIdentity: true, revisionReceipts: true,
    beforeSeal(db) {
      assert.equal(checkpointBusinessCatalogueHashV2(db), FIXTURE_REVISION_RECEIPT_SCHEMA_PIN);
      assert.equal(supportsStageRevisionIdentitySchemaV2(db), false);
      const revision = db.prepare("SELECT id FROM campaign_revisions WHERE tenant='tenant' AND campaign='campaign'").get().id;
      pending = request({action: 'approve', revision}, {installationId: operationalV2AuthorityFixtureIdentity.installationId});
      expected = execute(operationalScheduleStore(db), pending, Date.now());
      assert.equal(expected.status, 200);
    },
  });
  t.after(() => main.close());
  const context = await main.load();
  context.close();
  const target = new DatabaseSync(main.mainPath);
  t.after(() => target.close());
  const anchor = JSON.parse(readFileSync(join(main.credentialDirectory, 'posta-intake-main-anchor')));
  const key = Buffer.alloc(32, 19);
  t.after(() => key.fill(0));
  function installed(db) {
    return transact(db, () => {
      const options = Object.fromEntries([
        'installationId', 'storeId', 'generationId', 'epochId', 'policyVersion', 'maxRows', 'maxBytes',
      ].map(name => [name, anchor[name]]));
      const checkpoint = rebuildInstalledMainCheckpointV2({...options, db, integrityKey: key, assertFence: () => true});
      try {
        assert.equal(checkpointBusinessCatalogueHashV2(db), FIXTURE_REVISION_RECEIPT_SCHEMA_PIN);
        assert.equal(checkpoint.tables.find(table => table.name === 'campaign_revision_receipts').count, 1);
        return checkpoint.root;
      } finally {
        closeMainCheckpointV2(checkpoint);
      }
    });
  }
  assert.equal(installed(target), anchor.genesis.snapshot);

  const restoredPath = join(main.root, 'restored.sqlite');
  await backup(target, restoredPath);
  const restored = new DatabaseSync(restoredPath);
  t.after(() => restored.close());
  assert.equal(installed(restored), anchor.genesis.snapshot);
  const receipt = rows(target, 'campaign_revision_receipts');
  assert.deepEqual(rows(restored, 'campaign_revision_receipts'), receipt);
  assert.deepEqual(apply(restored, pending, Date.now()), expected);

  target.exec('CREATE INDEX receipt_unexpected ON campaign_revision_receipts(action)');
  assert.notEqual(checkpointBusinessCatalogueHashV2(target), FIXTURE_REVISION_RECEIPT_SCHEMA_PIN);
  await assert.rejects(main.load(), /Projeção da fonte V1 para checkpoint V2 indisponível/);
});
