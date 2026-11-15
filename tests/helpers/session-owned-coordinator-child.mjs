// Synthetic process fixture; session rows and authorization are test-only.
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { privateIntakeFixture } from './private-intake-fixture.mjs';
import { createExperimentalOwnedCoordinator } from '../../server/intake/experimental-owned-coordinator.mjs';

const sessionFd = process.env.POSTA_SESSION_CHANNEL_FD ?? process.env.FIXTURE_SESSION_FD;
if (process.env.NODE_ENV !== 'test' || !/^[1-9][0-9]*$/.test(sessionFd ?? '')) throw new Error('fixture unavailable');
const fixture = privateIntakeFixture({ ordered: true });
const mainPath = join(fixture.spoolPath, '..', 'session-main.sqlite');
let root;
try {
  await fixture.coordinator.close();
  const db = new DatabaseSync(mainPath);
  db.exec(`CREATE TABLE tenants(id TEXT PRIMARY KEY, demo INTEGER, name TEXT, settings TEXT);
    CREATE TABLE users(id TEXT PRIMARY KEY, tenant TEXT, email TEXT, name TEXT, password TEXT);
    CREATE TABLE sessions(token TEXT PRIMARY KEY, user TEXT, expires INTEGER);
    INSERT INTO tenants VALUES('tenant-a',0,'Workspace A','{"secret":"hidden"}');
    INSERT INTO tenants VALUES('tenant-b',0,'Workspace B','{}');
    INSERT INTO users VALUES('user-a','tenant-a','a@example.invalid','Owner A','hidden-password');
    INSERT INTO users VALUES('user-b','tenant-b','b@example.invalid','Owner B','hidden-password');`);
  const insert = db.prepare('INSERT INTO sessions VALUES(?,?,?)');
  insert.run('', 'user-a', Date.now() + 60000);
  insert.run('not-a-token', 'user-a', Date.now() + 60000);
  insert.run('a'.repeat(64), 'user-a', Date.now() + 60000);
  insert.run('b'.repeat(64), 'user-b', Date.now() + 60000);
  insert.run('c'.repeat(64), 'user-a', Date.now() - 1000);
  db.close(); chmodSync(mainPath, 0o600);
  const ok = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
  const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => ok]));
  root = await createExperimentalOwnedCoordinator({ mainPath, spoolOptions: fixture.spoolOptions, withGlobalLock: fixture.withGlobalLock,
    resolveToken: () => { throw new Error('fixture no intake'); }, verifySns: async () => {}, policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2,
    topicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', region: 'us-east-2', receive: async () => ({ Messages: [] }),
    closeReceiveAndWait: async () => ({ closed: true, uncertain: false, clean: false, deletePermitted: false }),
    mediator, onFailure() {}, idleDelayMs: 10000, maxRecoveryPasses: 2,
    mainExecutorOptions: { authority: { async reserve() {}, async confirm() {}, async observe() {} }, assertFence: () => true,
      installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9),
      genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) }, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true } });
  await root.start();
  const peer = root.attachSessionPeer(Number(sessionFd));
  process.stdout.write('owner-ready\n');
  process.once('SIGUSR1', () => { void root.stop(); });
  await peer.closed;
  const result = await root.stop();
  if (result.stopped !== true || !root.status().ownedDatabaseClosed) throw new Error('fixture shutdown unavailable');
  process.stdout.write('owner-stopped\n');
} finally { await root?.stop(); await fixture.close(); }
