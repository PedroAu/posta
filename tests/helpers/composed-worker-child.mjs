// Synthetic-only composition with one main connection and no external provider.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { queueFixture, grantFixtureConsent } from './queue-fixture.mjs';
import { privateIntakeFixture } from './private-intake-fixture.mjs';
import { createSyntheticProvider } from './synthetic-provider.mjs';
import { applyUp, loadMigrations } from '../../server/migrations/runner.mjs';
import { createExperimentalUnifiedRuntime } from '../../server/intake/experimental-unified-runtime.mjs';

if (process.env.NODE_ENV !== 'test' || !/^[1-9][0-9]*$/.test(process.env.FIXTURE_PEER_FD ?? '') || Number(process.env.FIXTURE_PEER_FD) < 4) throw new Error('fixture unavailable');
const dir = mkdtempSync(join(tmpdir(), 'posta-composed-worker-'));
let f, intake, db, app, server;
try {
  const path = join(dir, 'main.sqlite');
  f = await queueFixture({ dbPath: path, count: 2 });
  applyUp({ db: f.store.db, databasePath: path, migrations: await loadMigrations(), backupDirectory: join(dir, 'backup'), env: { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' } });
  grantFixtureConsent(f, 'Fixture');
  const revisions = `/api/campaigns/${f.campaign.id}/revisions`;
  const revision = await f.request(revisions, 'POST', { purpose: 'Fixture', windowStart: '2020-01-01T00:00:00Z', windowEnd: '2099-01-01T00:00:00Z' });
  assert.equal(revision.status, 201);
  assert.equal((await f.request(`${revisions}/${revision.data.id}/approve`, 'POST', {})).status, 200);
  const { cookie, campaign, tenant } = f;
  await f.close(); f = undefined;
  intake = privateIntakeFixture({ ordered: true, tenantId: tenant });
  await intake.coordinator.close();
  db = new DatabaseSync(path);
  const mainExecutorOptions = { authority: { async reserve() {}, async confirm() {}, async observe() {} }, assertFence: () => true,
    installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9),
    genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) }, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true };
  const confirmation = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
  const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => confirmation]));
  let releaseStartup;
  if (process.env.FIXTURE_STOP_STARTUP === '1') mediator.dlqClaimSession = async () => {
    process.stdout.write('startup-waiting\n');
    await new Promise(resolve => { const timer = setInterval(() => {}, 1000); releaseStartup = () => { clearInterval(timer); resolve(); }; });
    return confirmation;
  };
  const coordinatorOptions = { spoolOptions: intake.spoolOptions, withGlobalLock: intake.withGlobalLock,
    resolveToken: token => { if (token !== 'synthetic-token') throw new Error('invalid'); return { deliveryId: 'synthetic', reference: Buffer.from('synthetic') }; },
    verifySns: async () => {}, policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2,
    topicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', region: 'us-east-2', receive: async () => ({ Messages: [] }),
    closeReceiveAndWait: async () => {
      if (releaseStartup) { assert.equal(db.isOpen, true); process.stdout.write('reader-closing\n'); releaseStartup(); }
      return { closed: true, uncertain: false, clean: false, deletePermitted: false };
    }, mediator,
    onFailure() {}, idleDelayMs: 10000, maxRecoveryPasses: 2 };
  let sends = 0, releaseSend, markTickDone, markScenarioDone;
  const tickDone = new Promise(resolve => { markTickDone = resolve; });
  const scenarioDone = new Promise(resolve => { markScenarioDone = resolve; });
  const coreOptions = { verifyHostFence: () => ({ valid: true, held: true, generation: 'fixture' }),
    identity: { installationId: 'i', hostId: 'h', bootId: 'b' },
    env: { NODE_ENV: 'test', APP_URL: 'https://posta.example.invalid', DEMO_ENABLED: 'false', REGISTRATION_ENABLED: 'false', EMAIL_PROVIDER: 'smtp', SEND_ENABLED: 'true', TEST_SEND_ENABLED: 'true', VERIFIED_SENDER_EMAIL: 'owner@example.com', SMTP_HOST: 'smtp.example.invalid', SMTP_USER: 'fixture', SMTP_PASSWORD: 'fixture' },
    verifySendFence: cap => ({ valid: cap.assertHeld(), held: true, generation: 'fixture' }), send: async () => {
      sends++;
      if (process.env.FIXTURE_INFLIGHT === '1') {
        process.stdout.write('send-started\n');
        await new Promise(resolve => { releaseSend = resolve; });
      }
      return 'synthetic';
    },
    createProvider: config => createSyntheticProvider(config, {}), assertSendingAllowed() {} };
  const stop = new AbortController();
  process.on('SIGTERM', () => stop.abort());
  app = await createExperimentalUnifiedRuntime({ mainDb: db, mainExecutorOptions, coordinatorOptions, coreOptions, intakeScope: intake.scope, peerFd: Number(process.env.FIXTURE_PEER_FD), signal: stop.signal });
  server = app.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/campaigns/${campaign.id}/send`, { method: 'POST', headers: { 'X-Posta-Request': '1', Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmName: campaign.name }) });
  assert.equal(response.status, 200);
  process.on('SIGUSR1', () => { void (async () => {
    try { await app.tick(); } catch (error) { if (process.env.FIXTURE_INFLIGHT !== '1') throw error; }
    finally { markTickDone(); }
    if (process.env.FIXTURE_INFLIGHT === '1') return;
    const expected = process.env.FIXTURE_EXPECT_SENDS === '2' ? 2 : 0;
    assert.equal(sends, expected);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs WHERE status='queued'").get().n, 2 - expected);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM maintenance_send_attempts').get().n, expected);
    process.stdout.write(expected ? 'worker-simulated\n' : 'worker-blocked\n');
  })().catch(error => { process.stderr.write(`${error.stack}\n`); process.exitCode = 1; }); });
  if (process.env.FIXTURE_INFLIGHT === '1') process.on('SIGUSR2', () => { void (async () => {
    const deadline = Date.now() + 3000;
    while (!app.status().stopping && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(app.status().stopping, true);
    assert.equal(db.isOpen, true);
    assert.equal(sends, 1);
    assert.throws(() => app.tick(), /unavailable/);
    process.stdout.write('draining-open\n');
    releaseSend();
    await tickDone;
    await assert.rejects(app.close());
    await assert.rejects(app.close());
    assert.equal(db.isOpen, true);
    assert.equal(app.status().closed, false);
    assert.equal(app.status().shutdownFailure, true);
    assert.equal(sends, 1);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM maintenance_send_attempts WHERE state='prepared'").get().n, 1);
    process.stdout.write('uncertain-preserved\n');
    markScenarioDone();
  })().catch(error => { process.stderr.write(`${error.stack}\n`); process.exitCode = 1; markScenarioDone(); }); });
  process.stdout.write('queued\n');
  await Promise.race([app.finished, scenarioDone]);
  if (process.env.FIXTURE_STOP_READY === '1') {
    assert.equal(db.isOpen, false);
    assert.deepEqual(app.status(), { ready: false, stopping: true, closed: true, failed: false, shutdownFailure: false, admission: false, ack: false });
    process.stdout.write('stopped-clean\n');
  }
  if (process.env.FIXTURE_VERIFY_DISCONNECT === '1') {
    assert.equal(sends, 0);
    assert.equal(db.isOpen, false);
    assert.throws(() => app.tick(), /unavailable/);
    assert.deepEqual(app.status(), { ready: false, stopping: true, closed: true, failed: true, shutdownFailure: false, admission: false, ack: false });
    process.stdout.write('worker-disconnected-blocked\n');
  }
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  if (app) await app.close().catch(() => {});
  if (db?.isOpen) db.close(); // Fixture-only cleanup of a synthetic uncertain attempt.
  if (f) await f.close();
  if (intake) await intake.close();
  rmSync(dir, { recursive: true, force: true });
}
