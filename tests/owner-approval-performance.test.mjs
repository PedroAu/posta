import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {CURRENT_SCHEMA_SQL} from '../server/migrations/0001-current-schema.mjs';
import {APPROVAL_SCHEMA_SQL} from '../server/migrations/0002-campaign-approval.mjs';
import {MAINTENANCE_ATTRIBUTION_SCHEMA_SQL} from '../server/migrations/0004-maintenance-attribution.mjs';
import {CONSENT_LEDGER_SCHEMA_SQL} from '../server/consent-ledger.mjs';
import {createCampaignApprovalOperations} from '../server/campaign-approvals-engine.mjs';
import {parseStoredCampaign} from '../server/campaign-content-contract.mjs';
import {operationalScheduleStore} from '../server/intake/operational-schedule-domain.mjs';
import {inspectNewOwnerTest,ownerTestPlan,prepareOwnerTest,ownerTestDelivery,assertOwnerTestCurrent} from '../server/intake/operational-owner-test.mjs';

test('one approved internal recipient in a tenant with 15,000 contacts', {timeout:30000}, t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec([CURRENT_SCHEMA_SQL,APPROVAL_SCHEMA_SQL,CONSENT_LEDGER_SCHEMA_SQL,MAINTENANCE_ATTRIBUTION_SCHEMA_SQL].join(';'));
  const owner = 'owner@example.invalid';
  const config = {ownerEmail:owner,tenantId:'t',sender:owner,appUrl:'https://example.invalid',installationId:randomUUID()};
  const identity = {hostId:'fixture',bootId:randomUUID(),coordinatorInvocationId:randomUUID()};
  const now = Date.now();
  const created = new Date(now).toISOString();
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('t','fixture',0,JSON.stringify({company:'Empresa',address:'Rua Exemplo, 123'}));
  db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('u','t',owner,'Owner','fixture');
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run('session','u',now+60000);
  const insert = db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)');
  const suppress = db.prepare('INSERT INTO suppressions VALUES(?,?,?)');
  for (let i=0; i<15000; i++) {
    const email = i===14999 ? owner : 'person'+i+'@example.invalid';
    insert.run('c'+i,'t',email,'Name '+i,'Cursos','subscribed',1,'fixture',created);
    if (i%137===0) suppress.run('t',email,created);
  }
  const campaign = {name:'Teste',status:'draft',subject:'Olá',senderName:'Empresa',senderEmail:owner,
    replyTo:owner,audienceMode:'fixed',audienceName:'Titular',audienceEmails:[owner],blocks:[{id:'b',type:'text',content:'Exemplo'}]};
  db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)').run('c','t','campaigns',JSON.stringify(campaign),created);
  const store = operationalScheduleStore(db);
  const ops = createCampaignApprovalOperations(parseStoredCampaign);
  const args = {tenant:'t',actor:'u',campaign:'c',purpose:'Teste interno',now,
    windowStart:new Date(now-60000).toISOString(),windowEnd:new Date(now+3600000).toISOString()};
  const review = ops.createCampaignRevisionInTransaction(store,args);
  assert.deepEqual(review.counts,{requested:1,eligible:1,excluded:0});
  ops.approveCampaignRevisionInTransaction(store,{...args,revision:review.id});
  db.exec('COMMIT');
  const request = {operation:'campaign.owner-test',operationId:randomUUID(),session:'session',
    payload:{campaign:'c',confirmName:campaign.name,email:owner}};
  const start = performance.now();
  db.exec('BEGIN');
  const input = inspectNewOwnerTest(db,config,request,config);
  const plan = ownerTestPlan(config,request,identity,config,input);
  db.exec('ROLLBACK; BEGIN IMMEDIATE');
  prepareOwnerTest(db,config,plan);
  db.exec('COMMIT; BEGIN');
  ownerTestDelivery(db,config,plan);
  db.exec('ROLLBACK; BEGIN');
  const challenge = performance.now();
  assertOwnerTestCurrent(db,config,plan);
  const end = performance.now();
  db.exec('ROLLBACK');
  t.diagnostic('Domain checks in memory: '+Math.round(end-start)+' ms including '+Math.round(end-challenge)+' ms at challenge');
  assert.deepEqual(db.prepare('SELECT email FROM jobs').all().map(row=>row.email),[owner]);
  db.exec('BEGIN IMMEDIATE');
  suppress.run('t',owner,created);
  assert.throws(() => assertOwnerTestCurrent(db,config,plan),{status:400});
  db.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT count(*) AS n FROM maintenance_send_attempts').get().n,1);
});
