// Disposable synthetic process fixture. No production configuration or data.
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createConnection } from 'node:net';
import { privateIntakeFixture } from './private-intake-fixture.mjs';
import { runExperimentalSupervisedCoordinator } from '../../server/intake/experimental-supervised-coordinator.mjs';
import { createExperimentalOwnedCoordinator } from '../../server/intake/experimental-owned-coordinator.mjs';
import { bootstrapV2CoreForTest as bootstrapV2Core } from '../../server/bootstrap-v2-core.mjs';
import { TokenNotInIndex } from '../../server/intake/token-reference-snapshot.mjs';

const peerFd = process.env.FIXTURE_PEER_FD === undefined ? undefined : Number(process.env.FIXTURE_PEER_FD);
if (process.env.NODE_ENV !== 'test' || (!process.send && peerFd === undefined)) throw new Error('fixture unavailable');
const fixture = privateIntakeFixture({ ordered: true,
  authorityFactory(_genesis, authority) {
    return { ...authority, async confirm(request) {
      if (process.env.FIXTURE_UNCERTAIN_INTENT === '1' && request.operationType === 'intent') {
        const inspection = new DatabaseSync(fixture.spoolPath, { readOnly: true });
        try {
          if (inspection.prepare('SELECT count(*) AS n FROM intake_spool_intents').get().n !== 1) throw new Error('fixture intent not committed');
          process.stdout.write('fixture-intent-committed\n');
        } finally { inspection.close(); }
        return { transport: 'UNKNOWN' };
      }
      return authority.confirm(request);
    } };
  } });
const mainPath = join(fixture.spoolPath, '..', 'owned-main.sqlite');
new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
await fixture.coordinator.close();
const stop = new AbortController();
process.on('SIGTERM', () => stop.abort());
process.on('disconnect', () => stop.abort());
const confirmation = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
let releaseStart, releaseReceive;
process.on('message', message => { if (message?.event === 'fixture-release-receive') releaseReceive?.(); });
// Fixture-only: the child establishes a new connection after exec so the
// supervising process can verify the child's actual kernel credentials.
process.on('message', message => {
  if (message?.event !== 'fixture-peer-probe') return;
  if (typeof message.path !== 'string' || !/^\/tmp\/posta-generation-fixture-[a-f0-9]{32}\/peer\.sock$/.test(message.path)) throw new Error('fixture peer unavailable');
  const peer = createConnection(message.path);
  let challenge = Buffer.alloc(0);
  peer.on('data', data => {
    challenge = Buffer.concat([challenge, data]);
    if (challenge.length > 32) peer.destroy(new Error('fixture peer unavailable'));
    else if (challenge.length === 32) peer.end(challenge);
  });
  peer.on('error', () => process.exit(1));
});
const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => {
  if (name === 'dlqClaimSession' && process.env.FIXTURE_BLOCK_START === '1') {
    process.send?.({ event: 'fixture-start-waiting' });
    if (!process.send) process.stdout.write('fixture-start-waiting\n');
    await new Promise(resolve => {
      const keepAlive = setInterval(() => {}, 1000);
      releaseStart = () => { clearInterval(keepAlive); resolve(); };
    });
  }
  return confirmation;
}]));
const options = { mainPath, spoolOptions: fixture.spoolOptions, withGlobalLock: fixture.withGlobalLock,
  resolveToken: token => {
    if (process.env.FIXTURE_ALLOW_INGRESS === '1' && token === 'fixture-missing-token') throw new TokenNotInIndex();
    if (process.env.FIXTURE_ALLOW_INGRESS !== '1' || token !== 'fixture-secret-token') throw new Error('fixture has no ingress');
    return { deliveryId: 'fixture-reference', reference: Buffer.from('{"fixture":"recipient@example.invalid"}') };
  }, verifySns: async () => {},
  policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2,
  topicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', region: 'us-east-2',
  receive: async () => {
    process.send?.({ event: 'fixture-poll' });
    if (process.env.FIXTURE_HOLD_RECEIVE === '1') await new Promise(resolve => { releaseReceive = resolve; });
    if (process.env.FIXTURE_FAIL === '1') throw new Error('synthetic failure');
    return { Messages: [] };
  },
  closeReceiveAndWait: async () => {
    if (process.env.FIXTURE_HOLD_RECEIVE === '1') process.send?.({ event: 'fixture-receive-close' });
    if (releaseStart) { process.send?.({ event: 'fixture-close-started' }); releaseStart(); }
    return { closed: true, uncertain: process.env.FIXTURE_CLOSE_UNCERTAIN === '1', clean: false, deletePermitted: false };
  },
  mediator, onFailure() {}, idleDelayMs: 10000, maxRecoveryPasses: 2,
  mainExecutorOptions: { authority: { async reserve() {}, async confirm() {}, async observe() {} }, assertFence: () => true,
    installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9),
    genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) }, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true } };
try {
  if (process.env.FIXTURE_FENCE_TEST === '1') {
    const root = await createExperimentalOwnedCoordinator(options);
    try {
      await root.start();
      const peer = root.attachPeer(peerFd);
      if (process.env.FIXTURE_BOOTSTRAP_FENCE === '1') {
        const scope = fixture.scope;
        const fence = root.getSendFence();
        let opens = 0;
        const config = { openExisting() { opens++; return null; }, verifyHostFence: () => ({ valid: true, held: true, generation: 'g' }),
          identity: { installationId: scope.installationId, hostId: 'h', bootId: 'b' }, env: { NODE_ENV: 'test', APP_URL: 'https://example.invalid' },
          verifySendFence() {}, withSendFence: fence.withSendFence, intakeScope: scope, intakeFence: fence,
          send() {}, createProvider() {}, assertSendingAllowed() {} };
        const reject = async cfg => { try { await bootstrapV2Core(cfg); throw new Error('fixture unexpectedly started'); } catch (error) { if (error.message === 'fixture unexpectedly started') throw error; } };
        await reject(config);
        if (opens !== 1) throw new Error('fixture bound fence rejected');
        for (const changed of [{ intakeFence: { ...fence } }, { intakeScope: { ...scope, tenantId: 'other' } }, { withSendFence: async () => {} }]) {
          opens = 0;
          await reject({ ...config, ...changed });
          if (opens !== 0) throw new Error('fixture accepted unbound fence');
        }
        let wrongDb, prepared = 0;
        await reject({ ...config, openExisting() {
          wrongDb = new DatabaseSync(':memory:');
          wrongDb.prepare = () => { prepared++; throw new Error('fixture touched wrong database'); };
          return wrongDb;
        } });
        if (!wrongDb || wrongDb.isOpen || prepared !== 0) throw new Error('fixture accepted a different main connection');
        process.stdout.write('bootstrap-bound-fence-verified\n');
      }
      const attempt = async label => {
        let calls = 0;
        try { await root.withSendFence(() => { calls++; }, 't'); process.stdout.write(`${label}:allowed:${calls}\n`); }
        catch { process.stdout.write(`${label}:blocked:${calls}\n`); }
      };
      process.on('SIGUSR1', () => { void attempt('send'); });
      process.stdout.write('attached\n');
      await peer.closed;
      await attempt('disconnected');
      await peer.close();
    } finally { await root.stop(); }
  } else {
    const onReady = process.env.FIXTURE_REJECT_READY === '1' ? () => Promise.reject(new Error('synthetic ready rejection')) :
      process.env.FIXTURE_ABORT_READY === '1' ? () => { stop.abort(); } : undefined;
    const result = await runExperimentalSupervisedCoordinator(options, { signal: stop.signal, peerFd, onReady });
    await new Promise((resolve, reject) => process.send({ event: 'fixture-stopped', ...result }, error => error ? reject(error) : resolve()));
    process.disconnect();
  }
} finally { await fixture.close(); }
