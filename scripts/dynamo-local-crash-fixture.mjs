// Local DynamoDB + real subprocess crash; tmpfs and fence are fixtures only.
import { fork } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PutItemCommand } from '@aws-sdk/client-dynamodb';
import { createNonceAllocator } from '../server/intake/envelope.mjs';
import { initializeManagedSpoolSchema } from '../server/intake/spool-schema.mjs';
import { computeSpoolCommitment } from '../server/intake/spool-checkpoint.mjs';
import { createAsyncCommitExecutor, FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';
import { createFreshnessDynamoClientCore } from '../server/intake/freshness-dynamo-client-core.mjs';
import { decodeU64 } from '../server/intake/u64.mjs';

export async function runCrashFixture({ client, table, phase }) {
  if (!['before', 'during', 'after', 'confirmed'].includes(phase)) throw new Error('fixture unavailable');
  const dir = mkdtempSync('/tmp/posta-dynamo-crash-'), path = join(dir, 'spool.sqlite');
  const identity = { installationId: 'crash', storeId: `spool-${phase}`, generationId: 'g', epochId: 'e', policyVersion: 'p' };
  const assertFence = () => true, integrityKey = Buffer.alloc(32, 9);
  let db, child, exited, executor, authority;
  try {
    db = new DatabaseSync(path); chmodSync(path, 0o600);
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE'); initializeManagedSpoolSchema(db); db.exec('COMMIT');
    createNonceAllocator(db, undefined, 'managed').initialize({ installationId: 'crash', purpose: 'payload', epochId: 'e', prefix: Buffer.from([1, 2, 3, 4]) });
    db.exec(FRESHNESS_JOURNAL_SCHEMA.head); db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    db.exec('BEGIN');
    const snapshot = computeSpoolCommitment({ db, ...identity, integrityKey, assertFence, maxRows: 1000, maxBytes: 100000 });
    db.exec('ROLLBACK');
    const genesis = { position: '0', version: '0', commitment: 'f'.repeat(64), snapshot: snapshot.commitment };
    db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
    db.close(); db = undefined;
    await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: `INSTALL#crash#STORE#spool-${phase}` }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'crash' }, store_id: { S: `spool-${phase}` }, generation_id: { S: 'g' }, epoch_id: { S: 'e' }, version: { N: '0' }, position: { N: '0' }, commitment: { S: genesis.commitment }, state: { S: 'CONFIRMED' } } }));
    child = fork(new URL('./dynamo-local-crash-worker.mjs', import.meta.url), [path, table, JSON.stringify(genesis), phase], { stdio: ['ignore', 'pipe', 'ignore', 'ipc'] });
    exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('fixture process timeout')), 10000);
      let stdout = '';
      child.stdout.on('data', chunk => { stdout += chunk.toString(); if (phase === 'during' && stdout.includes('synthetic-transaction-open\n')) { clearTimeout(timer); resolve(); } });
      child.once('message', msg => { clearTimeout(timer); const expected = phase === 'before' ? 'reservation-before-local-write' : phase === 'confirmed' ? 'confirmed-before-ack' : 'local-commit-before-confirmation'; msg?.status === expected && phase !== 'during' ? resolve() : reject(new Error('fixture process unavailable')); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('fixture process unavailable')); });
    });
    await ready;
    child.kill('SIGKILL');
    const exit = await exited;
    if (exit.signal !== 'SIGKILL') throw new Error('fixture process not fenced');
    child = undefined;
    db = new DatabaseSync(path); db.exec('PRAGMA foreign_keys=ON');
    const before = db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n;
    const nonce = db.prepare('SELECT counter FROM intake_nonce_epochs WHERE installation=? AND purpose=? AND epoch=?').get('crash', 'payload', 'e');
    const committed = phase === 'after' || phase === 'confirmed';
    if (before !== (committed ? 1 : 0) || decodeU64(nonce.counter) !== (committed ? 1n : 0n)) throw new Error('fixture local commit unavailable');
    authority = createFreshnessDynamoClientCore({ client, identity: { table, installationId: 'crash', storeId: `spool-${phase}`, generationId: 'g', epochId: 'e' }, timeoutMs: 5000 });
    let confirmCalls = 0;
    const observedAuthority = { ...authority, async confirm(request) { confirmCalls++; return authority.confirm(request); } };
    executor = createAsyncCommitExecutor({ db, authority: observedAuthority, ...identity, integrityKey, genesis, assertFence, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 });
    const recovered = committed ? await executor.reconcileCommitted() : await executor.reconcileUncommitted();
    const nonceAfter = db.prepare('SELECT counter FROM intake_nonce_epochs WHERE installation=? AND purpose=? AND epoch=?').get('crash', 'payload', 'e');
    const log = db.prepare('SELECT operation_type FROM posta_freshness_log').all();
    if (!recovered.reconciled || recovered.clean !== false || recovered.httpAcknowledgementPermitted !== false || log.length !== 1 || log[0].operation_type !== (committed ? 'nonce' : 'cancel-nonce') || decodeU64(nonceAfter.counter) !== (committed ? 1n : 0n) || confirmCalls !== (phase === 'after' ? 1 : 0)) throw new Error('fixture recovery unavailable');
    return true;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    executor?.close(); authority?.close(); db?.close(); integrityKey.fill(0);
    rmSync(dir, { recursive: true, force: true });
  }
}
