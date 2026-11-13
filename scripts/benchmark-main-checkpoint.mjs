// Reproducible local capacity probe. Uses only a new temporary SQLite database,
// synthetic contacts/jobs and an in-memory key; never connects to AWS or sends.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createStore } from '../server/db.mjs';
import { applyUp, loadMigrations } from '../server/migrations/runner.mjs';
import { computeMainCommitment, computeMainCommitmentAsync } from '../server/intake/main-checkpoint.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';

const dir = mkdtempSync(join(tmpdir(), 'posta-main-checkpoint-'));
const path = join(dir, 'fixture.sqlite');
let db;
try {
  db = createStore(path).db;
  applyUp({ db, databasePath: path, migrations: await loadMigrations(), backupDirectory: join(dir, 'backup'), env: { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' } });
  db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
  db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('fixture', 'Fixture', 0, '{}');
  const insertContact = db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)');
  const insertJob = db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  for (let i = 0; i < 15000; i++) {
    const email = `synthetic-${i}@example.invalid`;
    insertContact.run(`c${i}`, 'fixture', email, 'Fixture', 'tag', 'subscribed', 1, 'fixture', '2026-01-01T00:00:00.000Z');
    insertJob.run(`j${i}`, 'fixture', 'campaign', `c${i}`, email, 'queued', 'smtp', 'body', 'subject', '{}', 'reply', `token-${i}`, '2026-01-01T00:00:00.000Z');
  }
  db.exec('COMMIT');
  db.exec('BEGIN IMMEDIATE');
  const started = performance.now();
  const options = { db, installationId: 'fixture', storeId: 'main', generationId: 'gen', epochId: 'epoch', policyVersion: 'v1', integrityKey: Buffer.alloc(32, 9), assertFence: () => true, maxRows: 100000, maxBytes: 50000000 };
  const result = computeMainCommitment(options);
  const elapsedMs = Math.round(performance.now() - started);
  let ticks = 0; let maxGapMs = 0; let lastTick = performance.now();
  const timer = setInterval(() => { const now = performance.now(); maxGapMs = Math.max(maxGapMs, now - lastTick); lastTick = now; ticks++; }, 25);
  const asyncStarted = performance.now();
  let cooperative;
  try { cooperative = await computeMainCommitmentAsync(options); }
  finally { clearInterval(timer); }
  const cooperativeMs = Math.round(performance.now() - asyncStarted);
  if (cooperative.commitment !== result.commitment || cooperative.clean !== false) throw new Error('Checkpoint inconsistente');
  db.exec('ROLLBACK');
  process.stdout.write(`${JSON.stringify({ node: process.version, contacts: 15000, jobs: 15000, elapsedMs, cooperativeMs, heartbeatTicks: ticks, maxHeartbeatGapMs: Math.round(maxGapMs), clean: result.clean, network: false, fixture: true })}\n`);
} finally {
  if (db?.isTransaction) db.exec('ROLLBACK');
  db?.close();
  rmSync(dir, { recursive: true, force: true });
}
