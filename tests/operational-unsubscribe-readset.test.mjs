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

async function fixture(revisionIdentity = true, revisionReceipts = false) {
  const source = await createMainV3Fixture({ staging: true, compact: true, runtimeStatus: true,
    reviewedBatchSchema: true, queueControls: true, revisionIdentity, revisionReceipts, contacts: 1 });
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

test('0018 readset proves absence and a visible local/foreign token without selecting runtime', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    assert.deepEqual(proveTwice(f, request('absent')), { found: false });
    insertJob(f);
    const input = request('private-token');
    assert.deepEqual(inspectPublicTokenInSnapshot(f.db, f.anchor, input), { found: true });
    assert.deepEqual(proveTwice(f, input), { found: true });
    assert.throws(() => finishOperationalUnsubscribeInspect({}, f.db, f.gateway, f.root(), f.anchor, input, () => true), error => error.status === 503);
  } finally { await f.close(); }
});

test('0018 readset refuses a revoked fence and a changed request', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    insertJob(f);
    const input = request('private-token'), root = f.root();
    const proof = proveOperationalUnsubscribeInspect(f.db, f.gateway, root, f.anchor, input, () => true);
    assert.throws(() => finishOperationalUnsubscribeInspect(proof, f.db, f.gateway, root, f.anchor, request('other'), () => true), error => error.status === 503);
    const second = proveOperationalUnsubscribeInspect(f.db, f.gateway, root, f.anchor, input, () => true);
    assert.throws(() => finishOperationalUnsubscribeInspect(second, f.db, f.gateway, root, f.anchor, input, () => false));
    closeOperationalUnsubscribeInspect(second);
    const third = proveOperationalUnsubscribeInspect(f.db, f.gateway, root, f.anchor, input, () => true);
    f.db.exec('ROLLBACK; BEGIN');
    insertJob(f, { token: 'later-token', id: 'job-2' });
    assert.throws(() => finishOperationalUnsubscribeInspect(third, f.db, f.gateway, root, f.anchor, input, () => true));
  } finally { await f.close(); }
});

test('known 0017 catalogue retains the full-audit caller path', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture(false);
  try { assert.equal(proveOperationalUnsubscribeInspect(f.db, f.gateway, f.root(), f.anchor, request('absent'), () => true), undefined); }
  finally { await f.close(); }
});

function projectionFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,provider_id,error,created);
    CREATE TABLE campaign_schedule_staged_jobs(job,intent_id,tenant,contact);
    CREATE TABLE campaign_schedule_staging(intent_id,tenant,campaign,revision,state,total);
    CREATE TABLE campaign_schedule_materializations(intent_id,tenant,campaign,revision,job_count);
    CREATE TABLE campaign_schedule_audit(intent_id,action);
    CREATE TABLE campaign_queue_control_state(tenant,campaign,status);`);
  const view = CAMPAIGN_QUEUE_CONTROLS_SQL.split('CREATE VIEW posta_visible_jobs AS\n')[1]?.split(';\n')[0];
  assert.ok(view); db.exec(`CREATE VIEW posta_visible_jobs AS\n${view}; BEGIN`);
  const queries = {
    jobs: 'SELECT * FROM jobs WHERE token=?', bindings: 'SELECT * FROM campaign_schedule_staged_jobs WHERE job=?',
    staging: 'SELECT * FROM campaign_schedule_staging WHERE intent_id=?',
    materializations: 'SELECT * FROM campaign_schedule_materializations WHERE intent_id=?',
    audit: 'SELECT * FROM campaign_schedule_audit WHERE intent_id=? AND action=?',
  };
  const reader = (name, values) => db.prepare(queries[name]).all(...values).map(value => ({
    row: Object.fromEntries(Object.entries(value).map(([key, cell]) => [key,
      (key === 'total' || key === 'job_count') && cell !== null ? BigInt(cell) : cell])), count: 1 }));
  const input = request('token');
  const anchor = { tenantId: 'tenant' };
  const compare = () => {
    const oracle = db.prepare("SELECT id,tenant,token FROM posta_visible_jobs WHERE token=? AND mode IN ('smtp','ses','ses-test') LIMIT 2").all(input.payload.token);
    let expected;
    if (oracle.length > 1 || (oracle.length && (typeof oracle[0].id !== 'string' || !oracle[0].id.length ||
      typeof oracle[0].tenant !== 'string' || oracle[0].token !== input.payload.token))) expected = '503';
    else expected = oracle.length ? oracle[0].tenant === anchor.tenantId : false;
    if (expected === '503') assert.throws(() => projectUnsubscribeTokenFixture(reader, anchor, input), error => error.status === 503);
    else assert.deepEqual(projectUnsubscribeTokenFixture(reader, anchor, input), { found: expected });
  };
  const job = (id = 'job', tenant = 'tenant', mode = 'ses', status = 'queued') =>
    db.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, tenant, 'campaign', id, 'person@example.invalid', status,
      mode, '<p>synthetic</p>', 'Synthetic', 'sender@example.invalid', 'reply@example.invalid', 'token', null, null, '2026-12-04T00:00:00Z');
  return { db, compare, job, reader, input, anchor, close() { db.exec('ROLLBACK'); db.close(); } };
}

test('projection matches the pinned SQL for legacy, staged, NULL, cancel and multiplicity cases', { skip: process.platform !== 'linux' }, () => {
  const f = projectionFixture();
  try {
    f.compare(); f.job(); f.compare();
    f.db.exec("UPDATE jobs SET tenant='foreign'"); f.compare();
    f.db.exec("UPDATE jobs SET tenant='tenant',mode='local'"); f.compare();
    f.db.exec("UPDATE jobs SET mode='ses',status='staged'"); f.compare();
    f.db.exec("INSERT INTO campaign_schedule_staged_jobs VALUES('job','intent','tenant','job')"); f.compare();
    f.db.exec("INSERT INTO campaign_schedule_staging VALUES('intent','tenant','campaign','revision','building',1)"); f.compare();
    f.db.exec("UPDATE campaign_schedule_staging SET state='published'"); f.compare();
    f.db.exec("INSERT INTO campaign_schedule_materializations VALUES('intent','tenant','campaign','revision',1)"); f.compare();
    f.db.exec("INSERT INTO campaign_queue_control_state VALUES('tenant','campaign','cancelled')"); f.compare();
    f.db.exec("INSERT INTO campaign_schedule_audit VALUES('intent','cancel')"); f.compare();
    f.db.exec("DELETE FROM campaign_schedule_audit; INSERT INTO campaign_schedule_staged_jobs VALUES('job','intent','tenant','job')"); f.compare();
    f.db.exec("DELETE FROM campaign_schedule_staged_jobs; INSERT INTO campaign_schedule_staged_jobs VALUES('job',NULL,'tenant','job')"); f.compare();
    f.db.exec("DELETE FROM campaign_schedule_staged_jobs; UPDATE jobs SET status='queued',id=NULL"); f.compare();
  } finally { f.close(); }
});

test('projection does not infer uniqueness from 129 hidden candidates or duplicated EXISTS rows', { skip: process.platform !== 'linux' }, () => {
  const f = projectionFixture();
  try {
    for (let i = 0; i < 129; i++) f.job(`job-${i}`, 'tenant', 'ses', 'staged');
    f.compare();
    f.db.exec("UPDATE jobs SET status='queued' WHERE id='job-128'"); f.compare();
    f.db.exec("INSERT INTO campaign_schedule_staged_jobs VALUES('job-128','intent','tenant','job-128'); INSERT INTO campaign_schedule_staging VALUES('intent','tenant','campaign','revision','published',1); INSERT INTO campaign_schedule_materializations VALUES('intent','tenant','campaign','revision',1),('intent','tenant','campaign','revision',1)"); f.compare();
  } finally { f.close(); }
});

test('one authenticated row with physical count two is ambiguous', { skip: process.platform !== 'linux' }, () => {
  const f = projectionFixture();
  try {
    f.job();
    assert.throws(() => projectUnsubscribeTokenFixture((name, values) =>
      f.reader(name, values).map(entry => name === 'jobs' ? { ...entry, count: 2 } : entry), f.anchor, f.input),
    error => error.status === 503);
  } finally { f.close(); }
});

test('private interval reader requires all 128/129 rows, continuous cursors and exact page roots', { skip: process.platform !== 'linux' }, () => {
  const item = n => ({ cells: [{ name: 'token', type: 'text', value: Buffer.from(`token-${n}`) }], count: 1 });
  const first = { globalRoot: 'root', indexRoot: 'index', primaryRoot: 'primary', items: Array.from({ length: 128 }, (_, n) => item(n)),
    cardinality: 128, nextCursor: '1', rangeExhausted: false, complete: false };
  const second = { globalRoot: 'root', indexRoot: 'index', primaryRoot: 'primary', items: [item(128)],
    cardinality: 1, nextCursor: null, rangeExhausted: true, complete: false };
  assert.equal(consumeUnsubscribePagesFixture([first, second]).length, 129);
  assert.throws(() => consumeUnsubscribePagesFixture([{ ...second }]), error => error.status === 503);
  assert.throws(() => consumeUnsubscribePagesFixture([first, { ...second, globalRoot: 'other' }]), error => error.status === 503);
  assert.throws(() => consumeUnsubscribePagesFixture([first, { ...second, primaryRoot: 'other' }]), error => error.status === 503);
  assert.throws(() => consumeUnsubscribePagesFixture([first, { ...second, cardinality: 2 }]), error => error.status === 503);
  assert.throws(() => consumeUnsubscribePagesFixture([first, { ...second, nextCursor: '1', rangeExhausted: false }]), error => error.status === 503);
  assert.throws(() => consumeUnsubscribePagesFixture([first, { ...second, indexRoot: 'other' }]), error => error.status === 503);
});

test('unsupported token encoding fails closed before constructing an index prefix', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    assert.throws(() => proveOperationalUnsubscribeInspect(f.db, f.gateway, f.root(), f.anchor, request('\ud800'), () => true), error => error.status === 503);
  } finally { await f.close(); }
});

test('exact 0019 reconstructed gateway cannot select the closed fixture readset on its own', {skip: process.platform !== 'linux'}, async () => {
  const f = await fixture(true, true);
  try {
    assert.throws(() => proveOperationalUnsubscribeInspect(
      f.db, f.gateway, f.root(), f.anchor, request('absent'), () => true,
    ), /unavailable/);
  } finally { await f.close(); }
});
