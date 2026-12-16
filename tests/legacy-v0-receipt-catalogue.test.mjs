// Story 1.1.2. Exercise only the business catalogue on an offline clone of
// the verified conversion. The 0018 receipt projection still requires V2.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import migration from '../server/migrations/fixtures/0019-campaign-revision-receipts.mjs';
import { createConversionAttempt, runConversion } from './helpers/legacy-v0-materialization-fixture.mjs';
import { parseColumnMap, typedSyntheticBags } from './helpers/legacy-v0-synthetic-harness.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const worker = fileURLToPath(new URL('./helpers/legacy-v0-reactivation-fixture.mjs', import.meta.url));
const columns = parseColumnMap(readFileSync(new URL(
  '../docs/qa/story-1-1-2-v0-column-map-candidate-20261204.csv', import.meta.url), 'utf8'));

test('verified V0 conversion fits the 0019 catalogue offline and retains account/history without a V2 predecessor', async t => {
  const pair = createConversionAttempt(t);
  assert.equal((await runConversion(pair)).result, 'created');

  const candidate = join(pair.dir, 'candidate.sqlite');
  const bytes = readFileSync(candidate);
  const prepared = JSON.parse(readFileSync(join(pair.dir, 'prepared.json'), 'utf8'));
  assert.ok(prepared.target.digest === sha(bytes));

  const privateDir = mkdtempSync(join(tmpdir(), 'posta-v0-receipts-'));
  t.after(() => rmSync(privateDir, { recursive: true, force: true }));
  const clone = join(privateDir, 'candidate.sqlite');
  writeFileSync(clone, bytes, { flag: 'wx', mode: 0o600 });
  const db = new DatabaseSync(clone);
  try {
    const ledger = () => JSON.stringify(db.prepare('SELECT * FROM schema_migrations ORDER BY id').all());
    const hasJournal = () => Boolean(db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE name IN ('posta_freshness_head', 'posta_freshness_log')",
    ).get());
    const baselineLedger = ledger();
    const baselineBags = JSON.stringify(typedSyntheticBags(db, columns));
    assert.equal(hasJournal(), false);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; BEGIN IMMEDIATE');
    migration.up(db);
    db.exec('COMMIT');
    migration.validateSchema(db);
    assert.ok(JSON.stringify(typedSyntheticBags(db, columns)) === baselineBags);
    assert.ok(ledger() === baselineLedger);
    assert.ok(!db.prepare('SELECT 1 FROM campaign_revision_receipts LIMIT 1').get());
    assert.ok(!db.prepare('PRAGMA foreign_key_check').get());
    assert.equal(hasJournal(), false);
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }

  const image = readFileSync(clone);
  assert.equal(sha(readFileSync(worker)), '823d324c8464db03c19d66f87acc93483f2bc7833bb707cc895342b3fc8634a6');
  const { newPassword, newKey } = pair.witness;
  const child = spawnSync(process.execPath, ['--no-warnings', worker], {
    input: JSON.stringify({ image: image.toString('base64'), targetDigest: sha(image), newPassword, newKey }),
    encoding: 'utf8', env: { TMPDIR: tmpdir() },
  });
  assert.ok(child.stderr === '' && child.stdout === 'fixture_only' && child.status === 0);
  assert.equal((await runConversion(pair, 'reconcile')).result, 'reconciled');
  assert.ok(sha(readFileSync(candidate)) === prepared.target.digest);
});
