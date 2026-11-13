import test from 'node:test';
import assert from 'node:assert/strict';
import { queueFixture } from './helpers/queue-fixture.mjs';
import { SNS_IDENTITY_SCHEMA_SQL } from '../server/migrations/0003-sns-event-identity.mjs';
import { recordSesEvent } from '../server/ses-events.mjs';

test('relatório autenticado distingue operação, simulação, aceite e feedback sem expor dados de destinatário', async t => {
  const s = await queueFixture({env:{SES_OWNER_EMAIL:'owner@example.com'}}); t.after(() => s.close());
  const db = s.store.db;
  const insert = db.prepare(`INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const add = (id, tenant, mode, status) => insert.run(id,tenant,s.campaign.id,id,`${id}@example.invalid`,status,mode,'secret body','secret subject','sender','reply',`secret-${id}`,'2026-01-01T00:00:00Z');
  add('accepted',s.tenant,'ses','accepted');
  add('failed',s.tenant,'smtp','failed');
  add('simulated',s.tenant,'local','simulated');
  add('test',s.tenant,'ses-test','accepted');
  add('other-tenant','other','ses','accepted');
  db.prepare('INSERT INTO job_feedback(job,status,created) VALUES(?,?,?)').run('accepted','delivered','2026-01-02T00:00:00Z');
  const report = await s.request(`/api/campaigns/${s.campaign.id}/report`);
  assert.equal(report.status,200);
  assert.equal(report.data.actual.total,2);
  assert.equal(report.data.actual.accepted,1);
  assert.equal(report.data.actual.failedOrUncertain,1);
  assert.equal(report.data.actual.feedback.delivered,1);
  assert.equal(report.data.simulation.total,2);
  assert.equal(report.data.metadata.clicks.reliability,'unavailable');
  assert.equal(report.data.metadata.versions.reliability,'unavailable');
  assert.ok(Number.isFinite(Date.parse(report.data.capturedAt)));
  assert.doesNotMatch(JSON.stringify(report.data),/secret|example\.invalid|other-tenant/);
  assert.equal((await s.request(`/api/campaigns/${s.campaign.id}/report`,'GET',undefined,'')).status,401);
  const other = await s.register('other@example.invalid');
  assert.equal((await s.request(`/api/campaigns/${s.campaign.id}/report`,'GET',undefined,other)).status,403);
});

test('sem proprietário configurado a rota falha fechada', async t => {
  const s = await queueFixture({env:{SES_OWNER_EMAIL:''}}); t.after(() => s.close());
  assert.equal((await s.request(`/api/campaigns/${s.campaign.id}/report`)).status,403);
});

test('reclamação prevalece sobre entrega posterior no feedback apresentado', async t => {
  const s = await queueFixture({env:{SES_OWNER_EMAIL:'owner@example.com'}}); t.after(() => s.close());
  const db=s.store.db; db.exec(SNS_IDENTITY_SCHEMA_SQL);
  db.prepare(`INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created,provider_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('j',s.tenant,s.campaign.id,'c','recipient@example.invalid','accepted','ses','h','s','{}','','token-j','2026-01-01','provider-1');
  const wrap = (id,event) => ({ Type:'Notification', TopicArn:'arn:aws:sns:us-east-2:123456789012:test', MessageId:id, Timestamp:'2026-01-01T00:00:00Z', Message:JSON.stringify(event) });
  assert.equal(recordSesEvent(s.store,wrap('complaint',{eventType:'Complaint',mail:{messageId:'provider-1'},complaint:{complainedRecipients:[{emailAddress:'recipient@example.invalid'}]}})).processed,1);
  assert.equal(recordSesEvent(s.store,wrap('delivery',{eventType:'Delivery',mail:{messageId:'provider-1'},delivery:{recipients:['recipient@example.invalid']}})).processed,1);
  const result=await s.request(`/api/campaigns/${s.campaign.id}/report`);
  assert.equal(result.status,200);
  assert.equal(result.data.actual.feedback.complained,1);
  assert.equal(result.data.actual.feedback.delivered,0);
  assert.match(result.data.metadata.feedback.note,/maior gravidade/);
});
