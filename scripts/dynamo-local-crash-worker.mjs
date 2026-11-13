// Disposable synthetic process used only by verify-dynamo-local.mjs.
import { DatabaseSync } from 'node:sqlite';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createFreshnessDynamoClientCore } from '../server/intake/freshness-dynamo-client-core.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import { createAsyncCommitExecutor } from '../server/intake/async-commit-executor.mjs';
import { encodeU64 } from '../server/intake/u64.mjs';
import { writeSync } from 'node:fs';

const [dbPath, table, genesisText, phase] = process.argv.slice(2);
if (!/^\/tmp\/posta-dynamo-crash-[A-Za-z0-9]+\/spool\.sqlite$/.test(dbPath) || !/^posta_fixture_[a-f0-9]{16}$/.test(table) || !['before', 'during', 'after', 'confirmed'].includes(phase)) throw new Error('fixture unavailable');
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA foreign_keys=ON');
const client = new DynamoDBClient({ endpoint: 'http://dynamo:8000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy });
const core = createFreshnessDynamoClientCore({ client, identity: { table, installationId: 'crash', storeId: `spool-${phase}`, generationId: 'g', epochId: 'e' }, timeoutMs: 5000 });
const authority = { ...core, async observe(request) {
  const result = await core.observe(request);
  if (phase === 'before' && result.remoteState === 'PREPARED') {
    process.send?.({ status: 'reservation-before-local-write' });
    return new Promise(() => { setInterval(() => {}, 1000); });
  }
  return result;
}, async confirm(request) {
  if (phase === 'confirmed') {
    const result = await core.confirm(request);
    if (result.transport !== 'RESPONSE_RECEIVED') throw new Error('fixture confirmation unavailable');
    process.send?.({ status: 'confirmed-before-ack' });
    return new Promise(() => { setInterval(() => {}, 1000); });
  }
  process.send?.({ status: 'local-commit-before-confirmation' });
  return new Promise(() => { setInterval(() => {}, 1000); });
} };
const executor = createAsyncCommitExecutor({ db, authority, installationId: 'crash', storeId: `spool-${phase}`, generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9), genesis: JSON.parse(genesisText), assertFence: () => true, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 });
executor.run({ db, phase: 'nonce' }, view => {
  const row = view.prepare('SELECT prefix,counter,exhausted FROM intake_nonce_epochs WHERE installation=? AND purpose=? AND epoch=?').get('crash', 'payload', 'e');
  if (!row || row.exhausted !== 0) throw new Error('fixture nonce unavailable');
  if (view.prepare('UPDATE intake_nonce_epochs SET counter=?,exhausted=? WHERE installation=? AND purpose=? AND epoch=? AND counter=? AND exhausted=0').run(encodeU64(1n), 0, 'crash', 'payload', 'e', row.counter).changes !== 1) throw new Error('fixture nonce unavailable');
  if (phase === 'during') {
    // Synchronous notification reaches the parent while the SQLite
    // transaction is still open. The parent must terminate this process.
    writeSync(1, 'synthetic-transaction-open\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
}).then(() => { process.send?.({ status: 'unexpected-success' }); process.exitCode = 1; process.disconnect?.(); })
  .catch(() => { process.send?.({ status: 'failed' }); process.exitCode = 1; process.disconnect?.(); });
