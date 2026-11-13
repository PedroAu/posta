// Deliberately unsafe fixture: demonstrates why a point-in-time authority
// observation is not a continuous host fence. Never use with production data.
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { PutItemCommand } from '@aws-sdk/client-dynamodb';
import { initializeManagedSpoolSchema } from '../server/intake/spool-schema.mjs';
import { createNonceAllocator } from '../server/intake/envelope.mjs';
import { encodeU64, decodeU64 } from '../server/intake/u64.mjs';
import { computeSpoolCommitment } from '../server/intake/spool-checkpoint.mjs';
import { createAsyncCommitExecutor, FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';
import { createFreshnessDynamoClientCore } from '../server/intake/freshness-dynamo-client-core.mjs';
import { createExperimentalCooperativeGlobalLock } from '../server/intake/cooperative-global-lock.mjs';

export async function demonstrateFenceGap({ client, table, cooperative = false }) {
  const db = new DatabaseSync(':memory:'), integrityKey = Buffer.alloc(32, 9);
  const installationId = cooperative ? 'guarded-gap' : 'gap';
  const identity = { installationId, storeId: 'spool', generationId: 'g', epochId: 'e', policyVersion: 'p' };
  const remoteIdentity = { table, installationId, storeId: 'spool', generationId: 'g', epochId: 'e' };
  const directory = cooperative ? mkdtempSync('/tmp/posta-gap-lock-') : undefined;
  let original, rival, executor, writerLock, recoveryLock, guard;
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE'); initializeManagedSpoolSchema(db); db.exec('COMMIT');
    createNonceAllocator(db, undefined, 'managed').initialize({ installationId, purpose: 'payload', epochId: 'e', prefix: Buffer.from([1, 2, 3, 4]) });
    db.exec(FRESHNESS_JOURNAL_SCHEMA.head); db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    db.exec('BEGIN'); const snapshot = computeSpoolCommitment({ db, ...identity, integrityKey, assertFence: () => true, maxRows: 1000, maxBytes: 100000 }); db.exec('ROLLBACK');
    const genesis = { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: snapshot.commitment };
    db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
    await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: `INSTALL#${installationId}#STORE#spool` }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: installationId }, store_id: { S: 'spool' }, generation_id: { S: 'g' }, epoch_id: { S: 'e' }, version: { N: '0' }, position: { N: '0' }, commitment: { S: genesis.commitment }, state: { S: 'CONFIRMED' } } }));
    if (cooperative) {
      writerLock = createExperimentalCooperativeGlobalLock({ directory });
      recoveryLock = createExperimentalCooperativeGlobalLock({ directory });
    }
    original = createFreshnessDynamoClientCore({ client, identity: remoteIdentity, timeoutMs: 5000 });
    rival = createFreshnessDynamoClientCore({ client, identity: remoteIdentity, timeoutMs: 5000 });
    let overtook = false, attempted = false, blocked = false, claims = 0;
    const authority = { ...original, async observe(request) {
      const oldObservation = await original.observe(request);
      if (!attempted && oldObservation.remoteState === 'PREPARED') {
        attempted = true;
        const claimNow = async () => {
          claims++;
          const claim = await rival.claimCancellation(request);
          const current = await rival.observe(request);
          if (claim.transport !== 'RESPONSE_RECEIVED' || current.remoteState !== 'CANCELLING') throw new Error('fixture race unavailable');
          overtook = true;
        };
        if (cooperative) { try { await recoveryLock.withGlobalLock(claimNow); } catch { blocked = true; } }
        else await claimNow();
      }
      return oldObservation;
    } };
    executor = createAsyncCommitExecutor({ db, authority, ...identity, integrityKey, genesis, assertFence: cooperative ? () => guard.assertHeld() : () => true, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 });
    let rejected = false;
    try {
      const write = () => executor.run({ db, phase: 'nonce' }, view => {
        const row = view.prepare('SELECT prefix,counter,exhausted FROM intake_nonce_epochs WHERE installation=? AND purpose=? AND epoch=?').get(installationId, 'payload', 'e');
        if (view.prepare('UPDATE intake_nonce_epochs SET counter=?,exhausted=? WHERE installation=? AND purpose=? AND epoch=? AND counter=? AND exhausted=0').run(encodeU64(1n), 0, installationId, 'payload', 'e', row.counter).changes !== 1) throw new Error('fixture nonce unavailable');
      });
      if (cooperative) await writerLock.withGlobalLock(async capability => { guard = capability; await write(); });
      else await write();
    } catch { rejected = true; }
    const nonce = db.prepare('SELECT counter FROM intake_nonce_epochs WHERE installation=? AND purpose=? AND epoch=?').get(installationId, 'payload', 'e');
    if (!attempted || decodeU64(nonce.counter) !== 1n || db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n !== 1) throw new Error('fixture gap unavailable');
    if (cooperative ? (!blocked || claims !== 0 || overtook || rejected || executor.status().uncertain) : (!overtook || !rejected || !executor.status().uncertain)) throw new Error('fixture gap outcome unavailable');
    return true;
  } finally { executor?.close(); original?.close(); rival?.close(); if (writerLock) await writerLock.close(); if (recoveryLock) await recoveryLock.close(); db.close(); integrityKey.fill(0); if (directory) rmSync(directory, { recursive: true, force: true }); }
}
