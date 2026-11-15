// Synthetic application process for the separate worker/coordinator test.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { queueFixture, grantFixtureConsent } from './queue-fixture.mjs';
import { createSyntheticProvider } from './synthetic-provider.mjs';
import { applyUp, loadMigrations } from '../../server/migrations/runner.mjs';
import { createOperationRuntimeV2, createExperimentalRemoteWorkerRuntime } from '../../server/operation-runtime-v2.mjs';
import { createExperimentalWorkerSendClient, runExperimentalWorkerHeartbeat } from '../../server/intake/peer-channel.mjs';
import { createAppCore } from '../../server/app-core.mjs';

const paired = process.argv[2] === '/run/posta-fixture/main.sqlite';
if (paired) {
  process.env.FIXTURE_DB = process.argv[2]; process.env.FIXTURE_PEER_FD = process.env.POSTA_WORKER_CHANNEL_FD;
  if (existsSync('/run/posta-fixture/pending')) process.env.FIXTURE_UNSUB_PENDING = '1';
}
if (process.env.NODE_ENV !== 'test' || !process.env.FIXTURE_DB || !/^[1-9][0-9]*$/.test(process.env.FIXTURE_PEER_FD ?? '')) throw new Error('fixture unavailable');
const path = process.env.FIXTURE_DB;
let f, client, heartbeatController, heartbeatTask;
try {
  f = await queueFixture({ dbPath: path, count: 1 });
  applyUp({ db: f.store.db, databasePath: path, migrations: await loadMigrations(), backupDirectory: `${path}-backup`, env: { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' } });
  grantFixtureConsent(f, 'Fixture');
  const url = `/api/campaigns/${f.campaign.id}/revisions`;
  const revision = await f.request(url, 'POST', { purpose: 'Fixture', windowStart: '2020-01-01T00:00:00Z', windowEnd: '2099-01-01T00:00:00Z' });
  assert.equal(revision.status, 201);
  assert.equal((await f.request(`${url}/${revision.data.id}/approve`, 'POST', {})).status, 200);
  const capability = Object.freeze({}); let held = false, localSends = 0;
  const base = await createOperationRuntimeV2({ store: f.store, identity: { installationId: 'fixture', hostId: 'host', bootId: 'boot' }, appUrl: 'https://posta.example.com',
    verifySendFence: value => ({ valid: value === capability, held, generation: 'g' }),
    async withSendFence(callback) { held = true; try { return await callback(capability); } finally { held = false; } },
    async send() { localSends++; throw new Error('local provider must not be called'); } });
  client = createExperimentalWorkerSendClient(Number(process.env.FIXTURE_PEER_FD), 10000);
  const operationRuntime = createExperimentalRemoteWorkerRuntime(base, f.store, client);
  const env = { NODE_ENV: 'test', DEMO_ENABLED: 'false', REGISTRATION_ENABLED: 'false', EMAIL_PROVIDER: 'smtp', SEND_ENABLED: 'true', TEST_SEND_ENABLED: 'true', APP_URL: 'https://posta.example.com', VERIFIED_SENDER_EMAIL: 'owner@example.com', SMTP_HOST: 'smtp.example.invalid', SMTP_USER: 'fixture', SMTP_PASSWORD: 'fixture' };
  if (!createSyntheticProvider(env, {}).status({ demo: false }).ready) throw new Error('synthetic provider not ready');
  const instance = createAppCore({ env }, { store: f.store, operationRuntime, createProvider: config => createSyntheticProvider(config, {}), assertSendingAllowed() {} });
  assert.equal((await f.control('send')).status, 200);
  process.stdout.write('app-ready\n');
  if (paired) {
    for (const suffix of ['', '-wal', '-shm']) if (existsSync(path + suffix)) chmodSync(path + suffix, 0o660);
    writeFileSync('/run/posta-fixture/app-ready', 'synthetic', { mode: 0o660 });
  }
  if (process.env.FIXTURE_WATCHDOG === '1' && paired) {
    heartbeatController = new AbortController();
    void client.closed.then(() => heartbeatController.abort());
    heartbeatTask = runExperimentalWorkerHeartbeat(client, { signal: heartbeatController.signal, intervalMs: 50,
      onHealthy() { process.stdout.write('worker-healthy\n'); } });
  }
  if (process.env.FIXTURE_WATCHDOG === '1' && !paired) await new Promise((resolve, reject) => {
    let started = false;
    const startHeartbeat = () => {
      if (started) return;
      started = true;
      const controller = new AbortController();
      void client.closed.then(() => controller.abort());
      void runExperimentalWorkerHeartbeat(client, { signal: controller.signal, intervalMs: 50,
        onHealthy() { process.stdout.write('worker-healthy\n'); } }).catch(error => {
        if (!controller.signal.aborted) reject(error);
      });
    };
    if (paired) queueMicrotask(startHeartbeat);
    else process.once('SIGUSR2', startHeartbeat);
    void client.closed.then(() => { process.stdout.write('remote-worker-closed\n'); resolve(); });
  });
  else {
    const work = new Promise((resolve, reject) => {
    process.once('SIGUSR1', () => { void (async () => {
      await instance.tick();
      assert.equal(localSends, 0);
      const uncertain = process.env.FIXTURE_PROVIDER_UNCERTAIN === '1';
      const pendingIntake = process.env.FIXTURE_UNSUB_PENDING === '1';
      const admissionBlocked = process.env.FIXTURE_BLOCK_WORKER_ADMISSION === '1';
      assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM maintenance_send_attempts WHERE state=?').get(uncertain ? 'uncertain' : 'accepted').n, pendingIntake || admissionBlocked ? 0 : 1);
      if (pendingIntake) {
        assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM jobs WHERE status='queued'").get().n, 1);
        assert.equal(f.store.get(f.tenant, 'campaigns', f.campaign.id)?.status, 'paused');
      }
      if (uncertain) assert.equal(f.store.get(f.tenant, 'campaigns', f.campaign.id)?.status, 'paused');
      process.stdout.write(pendingIntake || admissionBlocked ? 'remote-worker-blocked\n' : uncertain ? 'remote-worker-uncertain\n' : 'remote-worker-complete\n');
      resolve();
    })().catch(reject); });
    });
    if (heartbeatTask) await Promise.race([work, heartbeatTask.then(() => { throw new Error('worker heartbeat stopped'); })]);
    else await work;
  }
} finally {
  heartbeatController?.abort();
  if (heartbeatTask) await heartbeatTask.catch(() => {});
  client?.close();
  if (f) await f.close();
}
