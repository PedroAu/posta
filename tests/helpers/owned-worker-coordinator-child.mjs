// Synthetic separated coordinator: owns its own connection and never calls SES.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { createExperimentalOwnedCoordinator } from '../../server/intake/experimental-owned-coordinator.mjs';
import { runExperimentalSupervisedCoordinator } from '../../server/intake/experimental-supervised-coordinator.mjs';
import { privateIntakeFixture } from './private-intake-fixture.mjs';

if (process.env.NODE_ENV !== 'test' || !process.env.FIXTURE_DB || !process.env.FIXTURE_PEER_FD || !process.env.FIXTURE_INTAKE_FD) throw new Error('fixture unavailable');
const inspect = new DatabaseSync(process.env.FIXTURE_DB, { readOnly: true });
const tenant = inspect.prepare('SELECT id FROM tenants LIMIT 1').get().id;
inspect.close();
const intake = privateIntakeFixture({ ordered: true, tenantId: tenant });
let root, sends = 0;
try {
  await intake.coordinator.close();
  const confirmation = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
  const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => confirmation]));
  const options = { enableWorker: true, mainPath: process.env.FIXTURE_DB,
    mainExecutorOptions: { authority: { async reserve() {}, async confirm() {}, async observe() {} }, assertFence: () => true,
      installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9),
      genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) }, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true },
    spoolOptions: intake.spoolOptions, withGlobalLock: intake.withGlobalLock,
    resolveToken: token => { if (token !== 'fixture-secret-token') throw new Error('invalid'); return { deliveryId: 'fixture', reference: Buffer.from('synthetic') }; },
    verifySns: async () => {}, policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2,
    topicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', region: 'us-east-2', receive: async () => ({ Messages: [] }),
    closeReceiveAndWait: async () => ({ closed: true, uncertain: false, clean: false, deletePermitted: false }), mediator,
    onFailure() {}, idleDelayMs: 10000, maxRecoveryPasses: 2 };
  const workerOptions = {
    identity: { installationId: 'fixture', hostId: 'host', bootId: 'boot' }, appUrl: 'https://posta.example.com',
    async send() {
      sends++;
      if (process.env.FIXTURE_RELEASE_PATH) {
        process.stdout.write('fixture-send-entered\n');
        while (!existsSync(process.env.FIXTURE_RELEASE_PATH)) await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (process.env.FIXTURE_PROVIDER_UNCERTAIN === '1') throw new Error('synthetic response lost');
      return 'synthetic-provider-id';
    },
  };
  if (process.env.FIXTURE_SUPERVISED === '1') {
    const controller = new AbortController();
    let failed = false;
    try {
      await runExperimentalSupervisedCoordinator(options, { signal: controller.signal, peerFd: Number(process.env.FIXTURE_INTAKE_FD),
        workerFd: Number(process.env.FIXTURE_PEER_FD), workerOptions, onReady() { process.stdout.write('coordinator-ready\n'); },
        ...(process.env.FIXTURE_WATCHDOG === '1' ? {
          onWatchdog() { process.stdout.write('coordinator-watchdog\n'); }, watchdogIntervalMs: 200, watchdogMaxAgeMs: 1000,
        } : {}) });
    } catch { failed = true; }
    if (!failed) throw new Error('disconnect unexpectedly produced successful shutdown');
  } else {
    root = await createExperimentalOwnedCoordinator(options);
    await root.start();
    root.attachPeer(Number(process.env.FIXTURE_INTAKE_FD));
    const peer = await root.attachWorkerPeer(Number(process.env.FIXTURE_PEER_FD), workerOptions, () => {
      if (process.env.FIXTURE_BLOCK_WORKER_ADMISSION === '1') throw new Error('synthetic admission closed');
    });
    process.stdout.write('coordinator-ready\n');
    await peer.drained;
  }
  const blocked = process.env.FIXTURE_UNSUB_PENDING === '1' || process.env.FIXTURE_DISCONNECT_INTAKE === '1' || process.env.FIXTURE_BLOCK_WORKER_ADMISSION === '1' || process.env.FIXTURE_WATCHDOG === '1';
  if (sends !== (blocked ? 0 : 1)) throw new Error('unexpected send count');
  process.stdout.write(blocked ? 'coordinator-blocked\n' : 'coordinator-once\n');
} finally { if (root) await root.stop(); await intake.close(); }
