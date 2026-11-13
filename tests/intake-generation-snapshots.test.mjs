import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { initializeManagedSpoolSchema } from '../server/intake/spool-schema.mjs';
import { initializeCandidateReceiptOrder } from '../server/intake/spool-sequence-candidate.mjs';
import { computeCandidateOrderedSpoolCommitmentAsync } from '../server/intake/spool-checkpoint.mjs';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { generationHandoverGenesisCommitment, generationHandoverSigningBytes, verifyGenerationHandover, verifyGenerationHandoverSnapshots } from '../server/intake/generation-handover.mjs';

test('handover compares both generation commitments over one SQLite snapshot', async () => {
  const db = new DatabaseSync(':memory:');
  let held = true;
  const assertFence = () => held;
  const oldIntegrityKey = Buffer.alloc(32, 1), newIntegrityKey = Buffer.alloc(32, 2);
  try {
    db.exec('BEGIN IMMEDIATE');
    initializeManagedSpoolSchema(db);
    initializeCandidateReceiptOrder(db);
    db.exec('COMMIT');
    db.exec('BEGIN');
    const common = { db, installationId: 'i', storeId: 's', policyVersion: 'policy', assertFence, maxRows: 1000, maxBytes: 100000 };
    const oldSnapshot = await computeCandidateOrderedSpoolCommitmentAsync({ ...common, generationId: 'g1', epochId: 'e1', integrityKey: oldIntegrityKey });
    const newSnapshot = await computeCandidateOrderedSpoolCommitmentAsync({ ...common, generationId: 'g2', epochId: 'e2', integrityKey: newIntegrityKey });
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const sha = bytes => createHash('sha256').update(bytes).digest('hex');
    const table = { account: '620444453976', region: 'us-east-2', tableName: 'fixture-table', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
    const anchor = rootVersion => {
      const p = { format: 1, installationId: 'i', storeId: 's', rootVersion, table };
      const bytes = authorityAnchorSigningBytes(p);
      return { envelope: { payload: p, signature: sign(null, bytes, privateKey).toString('base64url') }, digest: sha(bytes) };
    };
    const old = anchor('1'), next = anchor('2');
    const oldBinding = { installationId: 'i', storeId: 's', generationId: 'g1', epochId: 'e1', apiId: 'abcde', certificateSha256: 'a'.repeat(64), anchorDigest: old.digest, rootVersion: '1' };
    const newBinding = { ...oldBinding, generationId: 'g2', epochId: 'e2', certificateSha256: 'b'.repeat(64), anchorDigest: next.digest, rootVersion: '2' };
    const p = { format: 1, handoverId: 'handover', installationId: 'i', storeId: 's', oldGenerationId: 'g1', newGenerationId: 'g2', oldEpochId: 'e1', newEpochId: 'e2', oldRootVersion: '1', newRootVersion: '2', oldBindingDigest: sha(mediatorBindingBytes(oldBinding)), newBindingDigest: sha(mediatorBindingBytes(newBinding)), oldHead: { position: '1', version: '2', commitment: 'c'.repeat(64), snapshot: oldSnapshot.commitment }, newGenesis: { position: '0', version: '3', commitment: 'd'.repeat(64), snapshot: newSnapshot.commitment } };
    p.newGenesis.commitment = generationHandoverGenesisCommitment(p, newIntegrityKey);
    assert.notEqual(generationHandoverGenesisCommitment({ ...p, oldHead: { ...p.oldHead, commitment: '0'.repeat(64) } }, newIntegrityKey), p.newGenesis.commitment);
    const bytes = generationHandoverSigningBytes(p);
    const verified = verifyGenerationHandover({ envelope: { payload: p, signature: sign(null, bytes, privateKey).toString('base64url') }, publicKey, oldBinding, newBinding, oldAnchor: old.envelope, newAnchor: next.envelope, expectedDigest: sha(bytes) });
    const options = { db, oldIntegrityKey, newIntegrityKey, oldPolicyVersion: 'policy', newPolicyVersion: 'policy', assertFence, maxRows: 1000, maxBytes: 100000 };
    assert.deepEqual(await verifyGenerationHandoverSnapshots(verified, options), { snapshotsMatch: true, clean: false, admission: false, ack: false });
    const arbitrary = { ...p, newGenesis: { ...p.newGenesis, commitment: '9'.repeat(64) } };
    const arbitraryBytes = generationHandoverSigningBytes(arbitrary);
    const arbitraryVerified = verifyGenerationHandover({ envelope: { payload: arbitrary, signature: sign(null, arbitraryBytes, privateKey).toString('base64url') }, publicKey, oldBinding, newBinding, oldAnchor: old.envelope, newAnchor: next.envelope, expectedDigest: sha(arbitraryBytes) });
    await assert.rejects(verifyGenerationHandoverSnapshots(arbitraryVerified, options), /unavailable/);
    await assert.rejects(verifyGenerationHandoverSnapshots(verified, { ...options, newIntegrityKey: Buffer.alloc(32, 3) }), /unavailable/);
    await assert.rejects(verifyGenerationHandoverSnapshots(verified, { ...options, oldPolicyVersion: 'other' }), /unavailable/);
    held = false;
    await assert.rejects(verifyGenerationHandoverSnapshots(verified, options), /unavailable/);
    held = true;
    db.exec('SAVEPOINT concurrent_write');
    let checks = 0;
    const mutatingGuard = () => {
      if (++checks === 3) db.prepare('INSERT INTO intake_spool_conflicts(delivery,detected_at) VALUES (?,?)').run(Buffer.alloc(32, 8), 'during-scan');
      return true;
    };
    await assert.rejects(verifyGenerationHandoverSnapshots(verified, { ...options, assertFence: mutatingGuard }), /unavailable/);
    assert.ok(checks >= 3);
    db.exec('ROLLBACK TO concurrent_write');
    db.exec('RELEASE concurrent_write');
    db.prepare('INSERT INTO intake_spool_conflicts(delivery,detected_at) VALUES (?,?)').run(Buffer.alloc(32, 7), 'fixture');
    await assert.rejects(verifyGenerationHandoverSnapshots(verified, options), /unavailable/);
    await assert.rejects(verifyGenerationHandoverSnapshots({ ...verified }, options), /unavailable/);
    db.exec('ROLLBACK');
    await assert.rejects(verifyGenerationHandoverSnapshots(verified, options), /unavailable/);
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
});
