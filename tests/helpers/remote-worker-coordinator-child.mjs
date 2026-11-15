// Synthetic coordinator process; the adapter never reaches a real provider.
import assert from 'node:assert/strict';
import { existsSync, writeFileSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createStoreFromValidatedConnection } from '../../server/db.mjs';
import { createOperationRuntimeV2 } from '../../server/operation-runtime-v2.mjs';
import { serveExperimentalWorkerSendPeer } from '../../server/intake/peer-channel.mjs';
import { createExperimentalCoordinatorRoot } from '../../server/intake/experimental-coordinator-root.mjs';
import { createAsyncCommitExecutor } from '../../server/intake/async-commit-executor.mjs';
import { privateIntakeFixture } from './private-intake-fixture.mjs';

const paired = process.argv[2] === '/run/posta-fixture/main.sqlite';
if (paired) {
  process.env.FIXTURE_DB = process.argv[2];
  process.env.FIXTURE_PEER_FD = process.env.POSTA_WORKER_CHANNEL_FD;
  process.env.FIXTURE_INTAKE_FD = process.env.POSTA_INTAKE_CHANNEL_FD;
  if (existsSync('/run/posta-fixture/pending')) process.env.FIXTURE_UNSUB_PENDING = '1';
  const deadline = Date.now() + 15000;
  while (!existsSync('/run/posta-fixture/app-ready') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  if (!existsSync('/run/posta-fixture/app-ready')) throw new Error('fixture application unavailable');
}
if (process.env.NODE_ENV !== 'test' || !process.env.FIXTURE_DB || !/^[1-9][0-9]*$/.test(process.env.FIXTURE_PEER_FD ?? '')) throw new Error('fixture unavailable');
const db = new DatabaseSync(process.env.FIXTURE_DB);
let intake, root, executor, watchdogTimer;
try {
  const store = await createStoreFromValidatedConnection(db);
  const capability = Object.freeze({}); let held = false, sends = 0;
  let gate;
  if (process.env.FIXTURE_INTAKE_FD) {
    const tenant = db.prepare('SELECT id FROM tenants LIMIT 1').get().id;
    intake = privateIntakeFixture({ ordered: true, tenantId: tenant });
    await intake.coordinator.close();
    executor = createAsyncCommitExecutor({ db: store.db, authority: { async reserve() {}, async confirm() {}, async observe() {} }, assertFence: () => true,
      installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9),
      genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) }, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true });
    const confirmed = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
    const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => confirmed]));
    root = await createExperimentalCoordinatorRoot({ spoolOptions: intake.spoolOptions, withGlobalLock: intake.withGlobalLock,
      resolveToken: token => { if (token !== 'fixture-secret-token') throw new Error('invalid'); return { deliveryId: 'fixture', reference: Buffer.from('synthetic') }; },
      verifySns: async () => {}, mainDb: store.db, getMainRunner: () => executor.run, policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2,
      topicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', region: 'us-east-2', receive: async () => ({ Messages: [] }),
      closeReceiveAndWait: async () => ({ closed: true, uncertain: false, clean: false, deletePermitted: false }), mediator,
      onFailure() {}, idleDelayMs: 10000, maxRecoveryPasses: 2 });
    await root.start();
    root.attachPeer(Number(process.env.FIXTURE_INTAKE_FD));
    gate = root.getSendFence();
    if (paired) writeFileSync('/run/posta-fixture/spool-path', intake.spoolPath, { mode: 0o644 });
  }
  const runtimeOptions = { store, identity: { installationId: 'fixture', hostId: 'host', bootId: 'boot' }, appUrl: 'https://posta.example.com',
    verifySendFence: value => { if (gate) { gate.assertActive(value); return { valid: true, held: true, generation: 'g' }; } return { valid: value === capability, held, generation: 'g' }; },
    withSendFence: gate ? gate.withSendFence : async callback => { if (held) throw new Error('busy'); held = true; try { return await callback(capability); } finally { held = false; } },
    async send() { sends++; if (process.env.FIXTURE_PROVIDER_UNCERTAIN === '1') throw new Error('synthetic response lost'); return 'synthetic-provider-id'; } };
  const runtime = await createOperationRuntimeV2(runtimeOptions);
  if (root) {
    const wrong = await createOperationRuntimeV2({ ...runtimeOptions, withSendFence: async callback => callback(capability) });
    assert.throws(() => root.attachWorkerPeer(Number(process.env.FIXTURE_PEER_FD), wrong, store), /inválida/);
  }
  const peer = root ? root.attachWorkerPeer(Number(process.env.FIXTURE_PEER_FD), runtime, store) : serveExperimentalWorkerSendPeer(Number(process.env.FIXTURE_PEER_FD), { async runWorker(job) {
    try { return await runtime.runWorker(job); } catch (error) { process.stderr.write(`fixture worker failure: ${error.message}\n`); throw error; }
  } }, 10000);
  if (paired) {
    const notifyFd = Number(process.env.POSTA_NOTIFY_FD);
    writeSync(notifyFd, 'READY=1\nSTATUS=synthetic coordinator only');
    watchdogTimer = setInterval(() => {
      try { root.assertPeerFresh(Date.now(), 2000); writeSync(notifyFd, 'WATCHDOG=1'); }
      catch { /* systemd watchdog fails the fixture closed if either peer is stale. */ }
    }, 500);
  }
  process.stdout.write('coordinator-ready\n');
  await peer.drained;
  assert.equal(sends, process.env.FIXTURE_UNSUB_PENDING === '1' ? 0 : 1);
  process.stdout.write(process.env.FIXTURE_UNSUB_PENDING === '1' ? 'coordinator-blocked\n' : 'coordinator-once\n');
} finally { clearInterval(watchdogTimer); if (root) await root.stop(); executor?.close(); if (intake) await intake.close(); db.close(); }
