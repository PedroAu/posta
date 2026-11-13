// Local capacity probe only: private temporary SQLite, synthetic records/keys.
// It neither connects to AWS nor establishes freshness, durability or an ACK.
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CURRENT_SCHEMA_SQL } from '../server/migrations/0001-current-schema.mjs';
import { APPROVAL_SCHEMA_SQL } from '../server/migrations/0002-campaign-approval.mjs';
import { SNS_IDENTITY_SCHEMA_SQL } from '../server/migrations/0003-sns-event-identity.mjs';
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from '../server/migrations/0004-maintenance-attribution.mjs';
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from '../server/migrations/0005-campaign-schedule-intents.mjs';
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from '../server/migrations/0006-schedule-operation-reconciliation.mjs';
import { QUEUE_RECONCILIATION_SCHEMA_SQL } from '../server/migrations/0007-queue-reconciliation.mjs';
import { CONSENT_LEDGER_SCHEMA_SQL, grantExplicitConsentInTransaction, insertBoundCampaignJob } from '../server/consent-ledger.mjs';
import { buildMemoryTokenIndex } from '../server/intake/token-reference-snapshot.mjs';
import { createIsolatedTokenIndex } from '../server/intake/isolated-token-index.mjs';

const total = 15000, directory = mkdtempSync(join(realpathSync(tmpdir()), 'posta-index-benchmark-'));
const sourcePath = join(directory, 'source.sqlite'), db = new DatabaseSync(sourcePath);
chmodSync(sourcePath, 0o600);
let index, isolated;
try {
  db.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL + SNS_IDENTITY_SCHEMA_SQL + MAINTENANCE_ATTRIBUTION_SCHEMA_SQL + CAMPAIGN_SCHEDULE_SCHEMA_SQL + SCHEDULE_OPERATIONS_SCHEMA_SQL + QUEUE_RECONCILIATION_SCHEMA_SQL + CONSENT_LEDGER_SCHEMA_SQL);
  const stamp = '2026-11-05T12:00:00.000Z', now = new Date(stamp);
  db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('fixture', 'Fixture', 0, '{}');
  db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('owner', 'fixture', 'owner@example.invalid', 'Owner', '!');
  const contact = db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN IMMEDIATE');
  for (let i = 0; i < total; i++) {
    const contactId = `contact-${i}`, email = `person-${i}@example.invalid`, token = i.toString(16).padStart(64, '0');
    contact.run(contactId, 'fixture', email, 'Fixture', 'tag', 'subscribed', 1, 'fixture', stamp);
    grantExplicitConsentInTransaction(db, { tenant: 'fixture', contact: contactId, purpose: 'marketing', actor: 'owner', evidence: 'synthetic', now });
    const job = { id: `job-${i}`, tenant: 'fixture', campaign: `campaign-${i}`, contact: contactId, email, status: 'queued', mode: 'ses', html: '', subject: '', sender: '', reply_to: '', token, created: stamp };
    insertBoundCampaignJob(db, { job, tenant: 'fixture', contact: contactId, purpose: 'marketing', now });
  }
  db.exec('COMMIT');
  db.exec('BEGIN');
  const before = process.memoryUsage(), started = performance.now();
  let timerAt = null;
  const timer = setTimeout(() => { timerAt = performance.now(); }, 0);
  index = buildMemoryTokenIndex({ db, installationId: 'fixture', tenantId: 'fixture', deliveryKey: Buffer.alloc(32, 7), lookupKey: Buffer.alloc(32, 8), maxRecords: total, assertFence: () => true });
  const buildMs = Math.round(performance.now() - started), after = process.memoryUsage();
  db.exec('ROLLBACK');
  await new Promise(resolve => setTimeout(resolve, 0));
  clearTimeout(timer);
  const lookupStarted = performance.now();
  for (const n of [0, Math.floor(total / 2), total - 1]) {
    const value = index.resolve(n.toString(16).padStart(64, '0'));
    if (!value.deliveryId || value.reference.length === 0) throw new Error('Synthetic lookup failed');
    value.reference.fill(0);
  }
  const lookupMs = Math.round((performance.now() - lookupStarted) * 1000) / 1000;
  const status = index.status();
  if (status.count !== total || status.durable !== false || status.authenticated !== false || status.httpAcknowledgementPermitted !== false) throw new Error('Synthetic index state invalid');
  index.close(); index = undefined;
  let ticks = 0, lastTick = performance.now(), maxGap = 0;
  const heartbeat = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - lastTick); lastTick = now; ticks++; }, 25);
  const isolatedStarted = performance.now();
  try {
    isolated = await createIsolatedTokenIndex({ sourcePath, installationId: 'fixture', tenantId: 'fixture', deliveryKey: Buffer.alloc(32, 7), lookupKey: Buffer.alloc(32, 8), maxRecords: total, timeoutMs: 30000 });
  } finally { clearInterval(heartbeat); }
  const isolatedMs = Math.round(performance.now() - isolatedStarted);
  if (isolated.status().count !== total || isolated.status().authenticated !== false) throw new Error('Synthetic worker index state invalid');
  const workerLookup = await isolated.resolve('0'.repeat(64));
  workerLookup.reference.fill(0);
  process.stdout.write(`${JSON.stringify({ node: process.version, contacts: total, jobs: total, buildMs, timerDelayMs: timerAt === null ? null : Math.round(timerAt - started), heapDeltaBytes: after.heapUsed - before.heapUsed, rssDeltaBytes: after.rss - before.rss, threeLookupsMs: lookupMs, isolatedBuildMs: isolatedMs, heartbeatTicks: ticks, maxHeartbeatGapMs: Math.round(maxGap), durable: false, authenticated: false, network: false, fixture: true })}\n`);
} finally {
  await isolated?.close();
  index?.close();
  if (db.isTransaction) db.exec('ROLLBACK');
  db.close();
  rmSync(directory, { recursive: true, force: true });
}
