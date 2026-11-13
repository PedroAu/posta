// Synthetic two-process transport fixture; no SES or operational data.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { queueFixture, grantFixtureConsent } from './queue-fixture.mjs';
import { applyUp, loadMigrations } from '../../server/migrations/runner.mjs';
import { createOperationRuntimeV2 } from '../../server/operation-runtime-v2.mjs';
import { serveExperimentalWorkerSendPeer } from '../../server/intake/peer-channel.mjs';

if (process.env.NODE_ENV !== 'test' || !/^[1-9][0-9]*$/.test(process.env.FIXTURE_PEER_FD ?? '') || Number(process.env.FIXTURE_PEER_FD) < 4) throw new Error('fixture unavailable');
const dir = mkdtempSync(join(tmpdir(), 'posta-worker-peer-'));
let f;
try {
  const path = join(dir, 'main.sqlite');
  f = await queueFixture({ dbPath: path, count: 1 });
  applyUp({ db: f.store.db, databasePath: path, migrations: await loadMigrations(), backupDirectory: join(dir, 'backup'), env: { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' } });
  grantFixtureConsent(f, 'Fixture');
  const url = `/api/campaigns/${f.campaign.id}/revisions`;
  const revision = await f.request(url, 'POST', { purpose: 'Fixture', windowStart: '2020-01-01T00:00:00Z', windowEnd: '2099-01-01T00:00:00Z' });
  assert.equal(revision.status, 201);
  assert.equal((await f.request(`${url}/${revision.data.id}/approve`, 'POST', {})).status, 200);
  assert.equal((await f.control('send')).status, 200);
  const capability = Object.freeze({});
  let held = false, sends = 0;
  const runtime = await createOperationRuntimeV2({ store: f.store, identity: { installationId: 'fixture', hostId: 'host', bootId: 'boot' }, appUrl: 'https://posta.example.com',
    verifySendFence: value => ({ valid: value === capability, held, generation: 'g' }),
    async withSendFence(callback) { if (held) throw new Error('busy'); held = true; try { return await callback(capability); } finally { held = false; } },
    async send() { sends++; return 'synthetic-provider-id'; } });
  const job = f.jobs()[0];
  const peer = serveExperimentalWorkerSendPeer(Number(process.env.FIXTURE_PEER_FD), runtime, 5000);
  process.stdout.write(`${JSON.stringify({ tenant: f.tenant, jobId: job.id })}\n`);
  await peer.drained;
  assert.equal(sends, 1);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM maintenance_send_attempts WHERE state='accepted'").get().n, 1);
  process.stdout.write('one-attempt\n');
} finally {
  if (f) await f.close();
  rmSync(dir, { recursive: true, force: true });
}
