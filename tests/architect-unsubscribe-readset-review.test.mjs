import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createMainV3Fixture } from './helpers/operational-main-v3-fixture.mjs';
import { operationalV2AuthorityFixtureIdentity as identity } from './helpers/operational-v2-authority-fixture.mjs';
import { rebuildInstalledMainCheckpointV2, closeMainCheckpointV2 } from '../server/intake/main-checkpoint-v2.mjs';
import { openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway, computeMainCheckpointV2Gateway,
  beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { proveOperationalUnsubscribeInspect, finishOperationalUnsubscribeInspect, closeOperationalUnsubscribeInspect, projectUnsubscribeTokenFixture, consumeUnsubscribePagesFixture } from '../server/intake/operational-unsubscribe-readset.mjs';
import { inspectPublicTokenInSnapshot } from '../server/intake/operational-public-token-domain.mjs';
import { CAMPAIGN_QUEUE_CONTROLS_SQL } from '../server/campaign-queue-controls-schema.mjs';

async function fixture(revisionIdentity = true) {
  const source = await createMainV3Fixture({ staging: true, compact: true, runtimeStatus: true,
    reviewedBatchSchema: true, queueControls: true, revisionIdentity, contacts: 1 });
  let db, gateway, rebuilt;
  try {
    db = new DatabaseSync(source.mainPath); db.exec('BEGIN');
    const options = { db, installationId: identity.installationId, storeId: 'main',
      generationId: identity.generationId, epochId: identity.epochId, policyVersion: 'policy-v2',
      integrityKey: Buffer.alloc(32, 19), maxRows: 10000, maxBytes: 10000000,
      maxNodes: 100000, assertFence: () => true };
    rebuilt = rebuildInstalledMainCheckpointV2(options);
    gateway = openMainCheckpointV2Gateway({ ...options, expectedRoot: rebuilt.root });
    const anchor = { ...options, tenantId: 'tenant', ownerEmail: 'owner@example.invalid' };
    return { db, gateway, anchor, source, root: () => computeMainCheckpointV2Gateway(gateway).commitment,
      close: async () => { closeMainCheckpointV2Gateway(gateway); closeMainCheckpointV2(rebuilt);
        if (db.isTransaction) db.exec('ROLLBACK'); db.close(); await source.close(); } };
  } catch (error) {
    if (gateway) closeMainCheckpointV2Gateway(gateway);
    if (rebuilt) closeMainCheckpointV2(rebuilt);
    if (db) { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
    await source.close(); throw error;
  }
}
const request = token => ({ operation: 'intake.unsubscribe.inspect', operationId: randomUUID(), session: '', payload: { token } });
function insertJob(f, { token = 'private-token', tenant = 'tenant', mode = 'ses', status = 'queued', id = 'job-1' } = {}) {
  beginMainCheckpointV2Mutation(f.gateway, f.root());
  f.db.prepare(`INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,provider_id,error,created)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, tenant, 'campaign', id, 'person@example.invalid', status, mode,
      '<p>synthetic</p>', 'Synthetic', 'sender@example.invalid', 'reply@example.invalid', token, null, null, '2026-12-04T00:00:00Z');
  finishMainCheckpointV2Mutation(f.gateway);
  f.db.exec('COMMIT; BEGIN');
}
function proveTwice(f, input, fence = () => true) {
  const root = f.root(), proof = proveOperationalUnsubscribeInspect(f.db, f.gateway, root, f.anchor, input, fence);
  assert.ok(proof);
  f.db.exec('ROLLBACK; BEGIN');
  return finishOperationalUnsubscribeInspect(proof, f.db, f.gateway, root, f.anchor, input, fence);
}

// Independent architecture counterexamples; synthetic DB and original gateway.
test('original proof is consumed on success, close and wrong-anchor failure', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    insertJob(f);
    const input = request('private-token'), root = f.root();
    const proof = proveOperationalUnsubscribeInspect(f.db, f.gateway, root, f.anchor, input, () => true);
    f.db.exec('ROLLBACK; BEGIN');
    const result = finishOperationalUnsubscribeInspect(proof, f.db, f.gateway, root, f.anchor, input, () => true);
    assert.deepEqual(result, { found: true });
    assert.equal(JSON.stringify(result), '{"found":true}');
    assert.throws(() => finishOperationalUnsubscribeInspect(proof, f.db, f.gateway, root, f.anchor, input, () => true), error => error.status === 503);
    const closed = proveOperationalUnsubscribeInspect(f.db, f.gateway, root, f.anchor, input, () => true);
    closeOperationalUnsubscribeInspect(closed);
    assert.throws(() => finishOperationalUnsubscribeInspect(closed, f.db, f.gateway, root, f.anchor, input, () => true), error => error.status === 503);
    const foreign = proveOperationalUnsubscribeInspect(f.db, f.gateway, root, f.anchor, input, () => true);
    assert.throws(() => finishOperationalUnsubscribeInspect(foreign, f.db, f.gateway, root, {...f.anchor, tenantId:'other'}, input, () => true), error => error.status === 503);
    assert.throws(() => finishOperationalUnsubscribeInspect(foreign, f.db, f.gateway, root, f.anchor, input, () => true), error => error.status === 503);
  } finally { await f.close(); }
});

test('changed physical row with restored schema cannot satisfy an old authenticated root', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    insertJob(f);
    const input = request('private-token'), root = f.root();
    const proof = proveOperationalUnsubscribeInspect(f.db, f.gateway, root, f.anchor, input, () => true);
    f.db.exec('ROLLBACK; BEGIN');
    const triggers = f.db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='jobs'").all();
    for (const trigger of triggers) f.db.exec(`DROP TRIGGER "${trigger.name}"`);
    f.db.exec("UPDATE jobs SET html='<p>tampered synthetic</p>' WHERE id='job-1'");
    for (const trigger of triggers) f.db.exec(trigger.sql);
    assert.equal(f.root(), root);
    assert.throws(() => finishOperationalUnsubscribeInspect(proof, f.db, f.gateway, root, f.anchor, input, () => true));
  } finally { await f.close(); }
});

test('unknown business schema and removed authenticated index fail instead of fallback', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const input = request('absent'), root = f.root();
    f.db.exec('SAVEPOINT drift; CREATE INDEX unexpected_token_index ON jobs(token)');
    assert.throws(() => proveOperationalUnsubscribeInspect(f.db, f.gateway, root, f.anchor, input, () => true));
    f.db.exec('ROLLBACK TO drift; RELEASE drift');
    f.db.prepare("DELETE FROM posta_main_v2_index_roots WHERE index_id='read_jobs_token_v1'").run();
    assert.throws(() => proveOperationalUnsubscribeInspect(f.db, f.gateway, root, f.anchor, input, () => true));
  } finally { await f.close(); }
});

test('foreign tenant uses a complete authenticated lookup, and absence output contains no token', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    insertJob(f, {tenant:'foreign'});
    assert.deepEqual(proveTwice(f, request('private-token')), {found:false});
    const result = proveTwice(f, request('absent-private-token'));
    assert.equal(JSON.stringify(result), '{"found":false}');
  } finally { await f.close(); }
});
