import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { loadMigrations } from '../server/migrations/runner.mjs';
import { populateOperationalScheduleFixture } from './helpers/operational-schedule-seed.mjs';
import { inspectQueueControl, applyQueueControl } from '../server/intake/operational-queue-controls.mjs';
import { captureOperationalQueueRequest, inspectOperationalQueueRequest, authorizeOperationalQueueRequest } from '../server/intake/operational-queue-domain.mjs';
import { auditCampaignQueueCounters } from '../server/campaign-queue-counters.mjs';
import { campaignReportInTransaction } from '../server/campaign-report.mjs';
const args = { tenant: 'tenant', actor: 'actor', campaign: 'campaign' }, anchor = { tenantId: 'tenant', ownerEmail: 'owner@example.invalid' };
const atomic = (db, fn) => { db.exec('BEGIN'); try { const value = fn(); db.exec('COMMIT'); return value; } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; } };
async function fixture() {
  const db = new DatabaseSync(':memory:'); db.exec('PRAGMA recursive_triggers=ON; BEGIN');
  for (const m of (await loadMigrations()).filter(value => value.id <= '0017')) m.up(db);
  db.exec('COMMIT'); populateOperationalScheduleFixture(db, { now: Date.now(), contacts: 1 });
  const campaign = JSON.parse(db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data);
  db.prepare("UPDATE entities SET data=? WHERE id='campaign'").run(JSON.stringify({ ...campaign, status: 'queued', sendMode: 'ses', customNull: null, unicode: '😀á'.repeat(1800) }));
  return db;
}
const control = (action, extra = {}) => captureOperationalQueueRequest({ operation: 'queue.control', operationId: randomUUID(), session: 'fixture-session', payload: { campaign: 'campaign', action, confirmName: action === 'pause' ? null : 'Curso', expectedVersion: null, ...extra } });
const execute = (db, request) => atomic(db, () => { const identity = authorizeOperationalQueueRequest(db, anchor, request); return applyQueueControl(db, identity, request, inspectQueueControl(db, identity, request)); });

test('QA cancellation cleans multiple NULL job IDs in batches128 and preserves processing/failed quota history', async () => {
  const db = await fixture();
  try {
    const insert = db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(NULL,'tenant','campaign',?,'person@example.invalid',?,'ses','html','subject','sender','reply',?,'time')");
    atomic(db, () => { for (let n = 0; n < 259; n++) insert.run(`legacy-${n}`, n === 256 ? 'processing' : n === 257 ? 'failed' : n === 258 ? 'accepted' : 'queued', `token-${n}`); });
    const request = control('cancel'), result = execute(db, request), cleanup = captureOperationalQueueRequest({ ...request, operation: 'queue.cleanup', payload: { campaign: 'campaign' } });
    assert.equal(result.cleanupPending, true);
    assert.equal(db.prepare("SELECT count(*) n FROM posta_visible_jobs WHERE status='cancelled'").get().n, 256);
    assert.equal(db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses, 257);
    const plan = atomic(db, () => inspectQueueControl(db, args, cleanup));
    db.exec('BEGIN'); applyQueueControl(db, args, cleanup, plan); db.exec('ROLLBACK');
    assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get().n, 256);
    for (const remaining of [128, 0]) {
      assert.equal(execute(db, cleanup).cleanupPending, true);
      assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get().n, remaining);
      assert.equal(db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses, remaining + 1);
      atomic(db, () => assert.equal(auditCampaignQueueCounters(db), true));
    }
    assert.equal(execute(db, cleanup).cleanupPending, false);
    assert.equal(db.prepare('SELECT cleanup_count FROM campaign_queue_control_operations').get().cleanup_count, 256);
    for (const status of ['processing', 'failed', 'accepted']) assert.equal(db.prepare('SELECT count(*) n FROM jobs WHERE status=?').get(status).n, 1);
    const report = atomic(db, () => campaignReportInTransaction(db, args)); assert.equal(report.actual.total, 259); assert.equal(report.actual.cancelled, 256); assert.equal(report.actual.processing, 1);
    assert.deepEqual(execute(db, request), result);
  } finally { db.close(); }
});

test('QA concurrent control plans and ABA reject stale versions without recording a second result', async () => {
  const db = await fixture();
  try {
    const pause = control('pause'), cancel = control('cancel');
    const pausePlan = atomic(db, () => inspectQueueControl(db, args, pause)), cancelPlan = atomic(db, () => inspectQueueControl(db, args, cancel));
    const result = atomic(db, () => applyQueueControl(db, args, pause, pausePlan));
    assert.throws(() => atomic(db, () => applyQueueControl(db, args, cancel, cancelPlan)), error => error.status === 409);
    assert.equal(db.prepare('SELECT count(*) n FROM campaign_queue_control_operations').get().n, 1);
    assert.throws(() => execute(db, { ...pause, payload: { ...cancel.payload } }), error => error.status === 409);
    assert.deepEqual(execute(db, pause), result);
    const pausedPlan = atomic(db, () => inspectQueueControl(db, args, cancel));
    db.exec("UPDATE entities SET data=json_set(data,'$.status','queued') WHERE id='campaign'; UPDATE entities SET data=json_set(data,'$.status','paused') WHERE id='campaign'");
    assert.throws(() => atomic(db, () => applyQueueControl(db, args, cancel, pausedPlan)), error => error.status === 409);
    assert.equal(execute(db, cancel).status, 'cancelled');
    assert.equal(db.prepare('SELECT count(*) n FROM campaign_queue_control_operations').get().n, 2);
  } finally { db.close(); }
});

test('QA chunked Unicode results reauthorize renewed sessions, enforce actor ownership and refuse editorial drift', async () => {
  const db = await fixture();
  try {
    const request = control('pause'), result = execute(db, request);
    const page = (offset, session = request.session) => atomic(db, () => inspectOperationalQueueRequest(db, anchor, captureOperationalQueueRequest({ operation: 'queue.result', operationId: request.operationId, session, payload: { campaign: 'campaign', digest: result.digest, offset } })));
    const first = page(0); assert.equal(Buffer.from(first.chunk, 'base64').length, 2048); assert.ok(Buffer.byteLength(JSON.stringify(first)) < 4096);
    db.prepare('UPDATE sessions SET expires=0 WHERE token=?').run(request.session);
    assert.throws(() => page(first.nextOffset), error => error.status === 401);
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run('renewed', 'actor', Date.now() + 60000);
    const chunks = [Buffer.from(first.chunk, 'base64')]; let offset = first.nextOffset;
    while (offset !== null) { const value = page(offset, 'renewed'); assert.ok(Buffer.byteLength(JSON.stringify(value)) < 4096); chunks.push(Buffer.from(value.chunk, 'base64')); offset = value.nextOffset; }
    const bytes = Buffer.concat(chunks), campaign = JSON.parse(bytes.toString('utf8'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), result.digest); assert.equal(campaign.unicode, '😀á'.repeat(1800)); assert.equal(campaign.customNull, null); assert.equal(Object.hasOwn(campaign, 'sentAt'), false);
    db.prepare("UPDATE users SET email='former@example.invalid' WHERE id='actor'").run();
    db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('new-owner', 'tenant', 'owner@example.invalid', 'New', 'password');
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run('new-owner-session', 'new-owner', Date.now() + 60000);
    assert.throws(() => page(0, 'new-owner-session'), error => error.status === 404);
    db.prepare("UPDATE users SET email='other@example.invalid' WHERE id='new-owner'").run(); db.prepare("UPDATE users SET email='owner@example.invalid' WHERE id='actor'").run();
    db.prepare("UPDATE entities SET data=json_set(data,'$.unicode','edited') WHERE id='campaign'").run();
    assert.throws(() => page(2048, 'renewed'), error => error.status === 409);
  } finally { db.close(); }
});

test('QA historical id and created keys keep their original ordering during result reconstruction', async () => {
  const db = await fixture();
  try {
    const row = db.prepare("SELECT data,created FROM entities WHERE id='campaign'").get();
    db.prepare("UPDATE entities SET data=? WHERE id='campaign'").run(JSON.stringify({ id: 'campaign', created: row.created, ...JSON.parse(row.data) }));
    const request = control('pause'), result = execute(db, request);
    const chunks = []; let offset = 0;
    do {
      const page = atomic(db, () => inspectOperationalQueueRequest(db, anchor, captureOperationalQueueRequest({ operation: 'queue.result', operationId: request.operationId, session: request.session, payload: { campaign: 'campaign', digest: result.digest, offset } })));
      chunks.push(Buffer.from(page.chunk, 'base64')); offset = page.nextOffset;
    } while (offset !== null);
    const bytes = Buffer.concat(chunks), restored = JSON.parse(bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), result.digest);
    assert.equal(restored.id, 'campaign'); assert.equal(restored.created, row.created); assert.equal(restored.status, 'paused');
    assert.deepEqual(Object.keys(restored).slice(0, 2), ['id', 'created']);
  } finally { db.close(); }
});
