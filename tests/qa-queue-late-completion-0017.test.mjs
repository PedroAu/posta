import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { queueFixture, grantFixtureConsent } from './helpers/queue-fixture.mjs';
import { loadMigrations, applyUp } from '../server/migrations/runner.mjs';
import { createMaintenanceV2 } from '../server/maintenance-v2.mjs';
import { captureOperationalQueueRequest } from '../server/intake/operational-queue-domain.mjs';
import { inspectQueueControl, applyQueueControl } from '../server/intake/operational-queue-controls.mjs';
const atomic = (db, fn) => { db.exec('BEGIN'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } };
for (const status of ['cancelled', 'paused']) test(`QA late not-started completion respects ${status} after claim`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-qa-late-finish-')), path = join(dir, 'main.sqlite'); let f, maintenance, token, section;
  try {
    f = await queueFixture({ dbPath: path, count: 1 });
    const db = f.store.db;
    applyUp({ db, databasePath: path, migrations: await loadMigrations(), backupDirectory: join(dir, 'backup'), env: { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' } });
    grantFixtureConsent(f, 'marketing');
    const url = `/api/campaigns/${f.campaign.id}/revisions`;
    const revision = await f.request(url, 'POST', { purpose: 'marketing', windowStart: '2020-01-01T00:00:00Z', windowEnd: '2099-01-01T00:00:00Z' });
    assert.equal(revision.status, 201); assert.equal((await f.request(`${url}/${revision.data.id}/approve`, 'POST', {})).status, 200);
    assert.equal((await f.control('send')).status, 200);
    const fence = Object.freeze({});
    maintenance = await createMaintenanceV2({ store: f.store, identity: { installationId: 'qa', hostId: 'host', bootId: 'boot' }, appUrl: 'https://posta.example.com', verifySendFence: value => ({ valid: value === fence, held: true, generation: 'synthetic' }) });
    token = maintenance.acquire('worker'); section = maintenance.openSendSection(fence);
    const job = f.jobs()[0], attempt = maintenance.claimWorker(token, { tenant: f.tenant, jobId: job.id }, section);
    const args = { tenant: f.tenant, actor: db.prepare('SELECT id FROM users WHERE tenant=?').get(f.tenant).id, campaign: f.campaign.id };
    const request = captureOperationalQueueRequest({ operation: 'queue.control', operationId: randomUUID(), session: '', payload: { campaign: args.campaign, action: status === 'cancelled' ? 'cancel' : 'pause', confirmName: status === 'cancelled' ? f.campaign.name : null, expectedVersion: null } });
    const execute = r => atomic(db, () => applyQueueControl(db, args, r, inspectQueueControl(db, args, r)));
    execute(request);
    if (status === 'cancelled') { const cleaned = execute({ ...request, operation: 'queue.cleanup', payload: { campaign: args.campaign } }); assert.equal(cleaned.cleanupPending, false); }
    assert.throws(() => maintenance.markStarted(attempt, section), /Campanha/);
    maintenance.finish(attempt, 'not_started', undefined, section);
    assert.equal(db.prepare('SELECT cleanup_done FROM campaign_queue_control_operations').get().cleanup_done, 1);
    assert.equal(f.jobs()[0].status, status === 'cancelled' ? 'cancelled' : 'queued');
    assert.equal(f.current().status, status);
    assert.equal(f.calls.length, 0);
  } finally {
    if (section) maintenance.closeSendSection(section); if (token) maintenance.release(token);
    if (f) await f.close(); rmSync(dir, { recursive: true, force: true });
  }
});
