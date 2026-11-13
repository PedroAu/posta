import test from 'node:test';
import assert from 'node:assert/strict';
import { queueFixture } from './helpers/queue-fixture.mjs';
import { QUEUE_RECONCILIATION_SCHEMA_SQL } from '../server/migrations/0007-queue-reconciliation.mjs';
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from '../server/migrations/0004-maintenance-attribution.mjs';
import { listUnresolvedSendAttempts } from '../server/queue-reconciliation.mjs';
import { randomUUID } from 'node:crypto';

test('sem catálogo de tentativas o encerramento permanece indisponível', async t => {
  const f = await queueFixture({ env: { SES_OWNER_EMAIL: 'owner@example.com' } }); t.after(() => f.close());
  f.store.db.exec(QUEUE_RECONCILIATION_SCHEMA_SQL);
  const c = f.contacts[0];
  f.store.db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('missing-attempt-schema', f.tenant, f.campaign.id, c.id, c.email, 'failed', 'smtp', 'body', 'subject', '{}', 'reply', 'missing-schema-token', new Date().toISOString());
  const snapshot = await f.request('/api/reconciliation?job=missing-attempt-schema');
  assert.equal(snapshot.data.items[0].unresolvedAttempt, null);
  const decision = await f.request('/api/reconciliation/missing-attempt-schema/close', 'POST', { evidence: 'provider_reviewed', reason: 'no_further_action' });
  assert.equal(decision.status, 503);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM queue_reconciliation_decisions').get().n, 0);
});

test('diagnóstico lista todas as tentativas preparadas e incertas sem liberar retomada', async t => {
  const f = await queueFixture({ env: { SES_OWNER_EMAIL: 'owner@example.com' } }); t.after(() => f.close());
  assert.equal((await f.request('/api/reconciliation/attempts')).status, 503);
  f.store.db.exec(MAINTENANCE_ATTRIBUTION_SCHEMA_SQL);
  f.store.db.exec(QUEUE_RECONCILIATION_SCHEMA_SQL);
  const db = f.store.db, stamp = '2026-11-07T12:00:00.000Z';
  const operation = randomUUID(), closedOperation = randomUUID();
  for (const id of [operation, closedOperation]) db.prepare('INSERT INTO maintenance_operations VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, `posta_maintenance_lease:${id}`, 'worker', 'installation', 'instance', 'host', 'boot', stamp, null, 'open');
  const job = db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const attempt = db.prepare('INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  for (let i = 0; i < 102; i++) {
    const id = `attempt-job-${i}`, attemptId = randomUUID();
    job.run(id, f.tenant, f.campaign.id, `contact-${i}`, 'private@example.invalid', i === 0 ? 'processing' : 'failed', 'smtp', 'private-body', 'private-subject', '{}', 'private-reply', `private-token-${i}`, stamp);
    attempt.run(attemptId, i === 1 ? closedOperation : operation, f.tenant, id, 'worker', stamp, null, 'prepared', null);
    if (i === 1) db.prepare("UPDATE maintenance_send_attempts SET state='uncertain',finished_at=? WHERE attempt_id=?").run(stamp, attemptId);
  }
  db.prepare("UPDATE maintenance_operations SET state='closed',ended_at=? WHERE operation_id=?").run(stamp, closedOperation);
  db.prepare('INSERT INTO job_feedback(job,status,created) VALUES(?,?,?)').run('attempt-job-1', 'complained', stamp);
  db.prepare('INSERT INTO job_feedback(job,status,created) VALUES(?,?,?)').run('attempt-job-2', 'private@example.invalid', 'private-token');
  db.exec('COMMIT');
  assert.equal((await f.request('/api/reconciliation/attempts', 'GET', undefined, '')).status, 401);
  const other = await f.register('other@example.invalid');
  assert.equal((await f.request('/api/reconciliation/attempts', 'GET', undefined, other)).status, 403);
  const first = await f.request('/api/reconciliation/attempts');
  assert.equal(first.status, 200); assert.equal(first.data.total, 102); assert.equal(first.data.items.length, 100); assert.ok(first.data.nextCursor);
  const second = await f.request(`/api/reconciliation/attempts?cursor=${first.data.nextCursor}`);
  assert.equal(second.data.items.length, 2); assert.equal(second.data.nextCursor, null);
  const all = [...first.data.items, ...second.data.items];
  assert.equal(new Set(all.map(x => x.attemptId)).size, 102);
  assert.ok(all.some(x => x.state === 'uncertain' && x.jobStatus === 'failed' && x.operationState === 'closed'));
  assert.ok(all.some(x => x.state === 'prepared' && x.jobStatus === 'processing'));
  assert.deepEqual(all.find(x => x.jobId === 'attempt-job-1').feedback, { status: 'complained', createdAt: stamp });
  assert.deepEqual(all.find(x => x.jobId === 'attempt-job-2').feedback, { status: 'unrecognized', createdAt: null });
  assert.equal(all.find(x => x.jobId === 'attempt-job-0').feedback, null);
  const close = await f.request('/api/reconciliation/attempt-job-1/close', 'POST', { evidence: 'provider_reviewed', reason: 'no_further_action' });
  assert.equal(close.status, 409);
  assert.equal((await f.request('/api/reconciliation?job=attempt-job-1')).data.items[0].unresolvedAttempt, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queue_reconciliation_decisions').get().n, 0);
  assert.equal(db.prepare('SELECT state FROM maintenance_send_attempts WHERE job_id=?').get('attempt-job-1').state, 'uncertain');
  assert.doesNotMatch(JSON.stringify(all), /private@example|private-body|private-subject|private-reply|private-token/);
  assert.equal(listUnresolvedSendAttempts(f.store, 'other-tenant').total, 0);
  assert.equal((await f.request('/api/reconciliation/attempts?cursor=invalid')).status, 400);
  assert.equal(f.calls.length, 0);
});

test('reconciliação autenticada isola tenant e encerra sem alterar ou reenviar job', async t => {
  const f=await queueFixture({env:{SES_OWNER_EMAIL:'owner@example.com'}}); t.after(()=>f.close());
  f.store.db.exec(QUEUE_RECONCILIATION_SCHEMA_SQL);
  f.store.db.exec(MAINTENANCE_ATTRIBUTION_SCHEMA_SQL);
  const c=f.contacts[0], originalToken='synthetic-reconciliation-token';
  f.store.db.prepare(`INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('job-uncertain',f.tenant,f.campaign.id,c.id,c.email,'failed','smtp','private-body','private-subject','{}','private-reply',originalToken,new Date().toISOString());
  assert.equal((await f.request('/api/reconciliation','GET',undefined,'')).status,401);
  const other=await f.register('other@example.invalid');
  assert.equal((await f.request('/api/reconciliation','GET',undefined,other)).status,403);
  const body={evidence:'provider_reviewed',reason:'no_further_action'};
  assert.equal((await f.request('/api/reconciliation/job-uncertain/close','POST',body,other)).status,403);
  f.store.db.prepare('UPDATE users SET tenant=? WHERE email=?').run(f.tenant,'other@example.invalid');
  assert.equal((await f.request('/api/reconciliation','GET',undefined,other)).status,403);
  assert.equal((await f.request('/api/reconciliation/job-uncertain/close','POST',body,other)).status,403);
  const before=await f.request('/api/reconciliation');
  assert.equal(before.data.total,1); assert.equal(before.data.items[0].classification,'requires_review');
  assert.doesNotMatch(JSON.stringify(before.data),/private-body|private-subject|private-reply|synthetic-reconciliation-token/);
  const [first,second]=await Promise.all([f.request('/api/reconciliation/job-uncertain/close','POST',body),f.request('/api/reconciliation/job-uncertain/close','POST',body)]);
  assert.equal(first.status,200); assert.deepEqual(second.data,first.data);
  assert.equal((await f.request('/api/reconciliation/job-uncertain/close','POST',{...body,reason:'unable_to_confirm'})).status,409);
  const after=(await f.request('/api/reconciliation')).data;
  assert.equal(after.items[0].decision.type,'closed_without_retry');
  assert.equal(f.store.db.prepare('SELECT status FROM jobs WHERE id=?').get('job-uncertain').status,'failed');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM jobs WHERE tenant=?').get(f.tenant).n,1);
  assert.equal(f.calls.length,0);
  assert.throws(()=>f.store.db.prepare('DELETE FROM queue_reconciliation_decisions').run(),/imutável/);
  assert.throws(()=>f.store.db.prepare('INSERT OR REPLACE INTO queue_reconciliation_decisions SELECT * FROM queue_reconciliation_decisions').run(),/Reconciliação indisponível/);
  assert.throws(()=>f.store.db.prepare("INSERT OR REPLACE INTO queue_reconciliation_decisions SELECT 'other-id',tenant,campaign,job,actor,decision,evidence,reason,created_at FROM queue_reconciliation_decisions").run(),/Reconciliação indisponível/);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM queue_reconciliation_decisions').get().n,1);
  const operation=randomUUID(), attempt=randomUUID(), stamp=new Date().toISOString();
  f.store.db.prepare('INSERT INTO maintenance_operations VALUES(?,?,?,?,?,?,?,?,?,?)').run(operation,`posta_maintenance_lease:${operation}`,'worker','installation','instance','host','boot',stamp,null,'open');
  f.store.db.prepare('INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)').run(attempt,operation,f.tenant,'job-uncertain','worker',stamp,null,'prepared',null);
  assert.equal((await f.request('/api/reconciliation/job-uncertain/close','POST',body)).status,409);
  const conflicted=(await f.request('/api/reconciliation?job=job-uncertain')).data.items[0];
  assert.equal(conflicted.unresolvedAttempt,true);
  assert.equal(conflicted.decision.type,'closed_without_retry');
  assert.equal(f.store.db.prepare('SELECT state FROM maintenance_send_attempts WHERE attempt_id=?').get(attempt).state,'prepared');
});

test('duas conexões persistem uma única decisão de encerramento', async t => {
  const { mkdtempSync,rmSync }=await import('node:fs');
  const { tmpdir }=await import('node:os');
  const { join }=await import('node:path');
  const { execFile }=await import('node:child_process');
  const { promisify }=await import('node:util');
  const dir=mkdtempSync(join(tmpdir(),'posta-reconcile-')); const path=join(dir,'db.sqlite');
  const f=await queueFixture({dbPath:path});
  t.after(async()=>{await f.close();rmSync(dir,{recursive:true,force:true});});
  f.store.db.exec(QUEUE_RECONCILIATION_SCHEMA_SQL);
  f.store.db.exec(MAINTENANCE_ATTRIBUTION_SCHEMA_SQL);
  const c=f.contacts[0];
  f.store.db.prepare(`INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('race-job',f.tenant,f.campaign.id,c.id,c.email,'failed','smtp','body','subject','{}','reply','race-token',new Date().toISOString());
  const actor=f.store.db.prepare('SELECT id FROM users WHERE tenant=?').get(f.tenant).id;
  const script=`import {DatabaseSync} from 'node:sqlite'; import {closeQueueReconciliation} from './server/queue-reconciliation.mjs'; const db=new DatabaseSync(process.argv[1]); db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON'); try { process.stdout.write(JSON.stringify(closeQueueReconciliation({db},{tenant:process.argv[2],actor:process.argv[3],job:'race-job',evidence:'provider_reviewed',reason:'no_further_action'}))); } finally { db.close(); }`;
  const run=promisify(execFile);
  const outcomes=await Promise.all([1,2].map(()=>run(process.execPath,['--input-type=module','-e',script,path,f.tenant,actor],{cwd:process.cwd(),timeout:10000})));
  assert.deepEqual(JSON.parse(outcomes[0].stdout),JSON.parse(outcomes[1].stdout));
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM queue_reconciliation_decisions').get().n,1);
});

test('reconciliação fecha acesso quando proprietário não está configurado', async t => {
  const f=await queueFixture({env:{SES_OWNER_EMAIL:''}}); t.after(()=>f.close());
  f.store.db.exec(QUEUE_RECONCILIATION_SCHEMA_SQL);
  assert.equal((await f.request('/api/reconciliation')).status,403);
  assert.equal((await f.request('/api/reconciliation/any/close','POST',{evidence:'provider_reviewed',reason:'no_further_action'})).status,403);
});

test('consulta por campanha e job não perde item atrás de 200 resultados de outras campanhas', async t => {
  const f=await queueFixture({env:{SES_OWNER_EMAIL:'owner@example.com'}}); t.after(()=>f.close());
  f.store.db.exec(QUEUE_RECONCILIATION_SCHEMA_SQL);
  const c=f.contacts[0];
  const insert=f.store.db.prepare(`INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  f.store.db.exec('BEGIN');
  for (let i=0;i<201;i++) insert.run(`other-job-${i}`,f.tenant,`other-campaign-${i}`,c.id,c.email,'failed','smtp','body','subject','{}','reply',`other-token-${i}`,'2020-01-01T00:00:00.000Z');
  insert.run('target-job',f.tenant,f.campaign.id,c.id,c.email,'failed','smtp','body','subject','{}','reply','target-token','2021-01-01T00:00:00.000Z');
  f.store.db.exec('COMMIT');
  const all=await f.request('/api/reconciliation');
  assert.equal(all.data.total,202); assert.equal(all.data.truncated,true);
  assert.equal(all.data.items.some(item=>item.jobId==='target-job'),false);
  const scoped=await f.request(`/api/reconciliation?campaign=${encodeURIComponent(f.campaign.id)}`);
  assert.equal(scoped.data.total,1); assert.equal(scoped.data.truncated,false); assert.equal(scoped.data.items[0].jobId,'target-job');
  const exact=await f.request(`/api/reconciliation?campaign=${encodeURIComponent(f.campaign.id)}&job=target-job`);
  assert.equal(exact.data.items[0].jobId,'target-job');
  const mismatch=await f.request('/api/reconciliation?campaign=other-campaign-0&job=target-job');
  assert.equal(mismatch.data.total,0);
  f.store.db.exec('BEGIN');
  for (let i=0;i<201;i++) insert.run(`page-job-${String(i).padStart(3,'0')}`,f.tenant,f.campaign.id,`synthetic-contact-${i}`,c.email,'failed','smtp','body','subject','{}','reply',`page-token-${i}`,'2090-01-01T00:00:00.000Z');
  f.store.db.exec('COMMIT');
  const first=await f.request(`/api/reconciliation?campaign=${encodeURIComponent(f.campaign.id)}`);
  assert.equal(first.data.total,202); assert.equal(first.data.items.length,200); assert.equal(first.data.truncated,true); assert.ok(first.data.nextCursor);
  const second=await f.request(`/api/reconciliation?campaign=${encodeURIComponent(f.campaign.id)}&cursor=${encodeURIComponent(first.data.nextCursor)}`);
  assert.equal(second.data.total,202); assert.equal(second.data.items.length,2); assert.equal(second.data.truncated,false); assert.equal(second.data.nextCursor,null);
  assert.equal(new Set([...first.data.items,...second.data.items].map(item=>item.jobId)).size,202);
  assert.equal((await f.request('/api/reconciliation?cursor=not_valid_json')).status,400);
  assert.equal((await f.request(`/api/reconciliation?job=target-job&cursor=${encodeURIComponent(first.data.nextCursor)}`)).status,400);
});
