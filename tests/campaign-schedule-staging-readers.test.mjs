import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from './helpers/app-fixture.mjs';
import { seedOperationalScheduleFixture } from './helpers/operational-schedule-seed.mjs';
import { CAMPAIGN_SCHEDULE_STAGING_SQL } from '../server/campaign-schedule-staging-schema.mjs';
import { operationalScheduleOperations, operationalScheduleStore } from '../server/intake/operational-schedule-domain.mjs';
import { stageScheduleBatch,publishScheduleStage } from '../server/campaign-schedule-staging.mjs';
import { assertPublishedScheduleHistory } from '../server/published-job-visibility.mjs';
import { applyUp,loadMigrations } from '../server/migrations/runner.mjs';
import stagingMigration from '../server/migrations/0011-schedule-staging.mjs';
import { supportedApplicationSchema } from '../server/supported-application-schema.mjs';
const atomic=(db,work)=>{db.exec('BEGIN IMMEDIATE');try{const result=work();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}};
async function fixture(contacts=1){
 const directory=mkdtempSync(join(tmpdir(),'posta-stage-readers-')),path=join(directory,'main.sqlite');
 const seedDb=new DatabaseSync(path),now=Date.now()-180000;
 const seed=seedOperationalScheduleFixture(seedDb,{now,contacts});seedDb.exec(CAMPAIGN_SCHEDULE_STAGING_SQL);
 const intent=operationalScheduleOperations.createRealScheduleIntent(operationalScheduleStore(seedDb),{tenant:'tenant',actor:'actor',campaign:seed.campaign,...seed.request,mode:'smtp',now});seedDb.close();
 const calls=[];
 const app=createApp({dbPath:path,env:{NODE_ENV:'test',EMAIL_PROVIDER:'smtp',SEND_ENABLED:'true',TEST_SEND_ENABLED:'false',APP_URL:'https://posta.example.invalid',SES_OWNER_EMAIL:'owner@example.invalid',VERIFIED_SENDER_EMAIL:'owner@example.invalid',SMTP_HOST:'fixture.invalid',SMTP_USER:'fixture',SMTP_PASSWORD:'fixture'},transport:{async sendMail(message){calls.push(message);return{accepted:[message.to],messageId:`fixture-${calls.length}`};}}});
 const server=app.app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 const request=async(path,method='GET',body)=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:{cookie:'posta_session=fixture-session','x-posta-request':'1',...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  const type=response.headers.get('content-type')??'';return{status:response.status,body:type.includes('json')?await response.json():await response.text()};
 };
 const args={tenant:'tenant',intentId:intent.id,installationId:'installation',generationId:'generation',ownerEmail:'owner@example.invalid',now:Date.now(),ready:true,sendEnabled:true,providerMode:'smtp',appUrl:'https://posta.example.invalid',sender:'owner@example.invalid',remaining:10000,expectedCursor:null,expectedCount:0};
 return{...app,db:app.store.db,args,calls,request,path,async close(){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));app.store.db.close();rmSync(directory,{recursive:true,force:true});}};
}
test('normal HTTP readers and worker hide staging, then honor pause/resume and published consent',async()=>{
 const f=await fixture();try{
  atomic(f.db,()=>stageScheduleBatch(f.db,f.args));
  const job=f.db.prepare('SELECT id,token FROM jobs').get();
  const state=await f.request('/api/state');assert.equal(state.status,200);assert.equal(state.body.inbox.length,0);assert.equal(state.body.deliveryStats.length,0);
  assert.equal((await f.request(`/api/inbox/${job.id}`)).status,404);
  assert.equal((await f.request(`/u/${job.token}`)).status,404);
  const report=await f.request('/api/campaigns/campaign/report');assert.equal(report.body.actual.total,0);
  await f.tick();assert.equal(f.calls.length,0);
  assert.throws(()=>assertPublishedScheduleHistory(f.db,'tenant','campaign',job.id),/reconciliação/);
  atomic(f.db,()=>publishScheduleStage(f.db,f.args));
  assertPublishedScheduleHistory(f.db,'tenant','campaign',job.id);
  assert.equal((await f.request('/api/state')).body.inbox[0].status,'queued');
  assert.equal((await f.request(`/api/inbox/${job.id}`)).status,200);
  assert.equal((await f.request(`/u/${job.token}`)).status,200);
  assert.equal((await f.request('/api/campaigns/campaign/report')).body.actual.queued,1);
  assert.equal((await f.request('/api/campaigns/campaign/pause','POST',{confirmName:'Curso'})).status,200);
  await f.tick();assert.equal(f.calls.length,0);
  assert.equal((await f.request('/api/campaigns/campaign/resume','POST',{confirmName:'Curso'})).status,200);
  await f.tick();assert.equal(f.calls.length,1);
  assert.equal(f.db.prepare('SELECT status FROM jobs').get().status,'accepted');
  await f.tick();assert.equal(f.calls.length,1);
 }finally{await f.close();}
});
test('HTTP remains available between committed batches and cancel prevents publication',async()=>{
 const f=await fixture(129);try{
  const one=atomic(f.db,()=>stageScheduleBatch(f.db,f.args));assert.equal(one.count,128);assert.equal(f.db.isTransaction,false);
  const observer=new DatabaseSync(f.path,{readOnly:true});try{assert.equal(observer.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);}finally{observer.close();}
  const [state,cancel]=await Promise.all([f.request('/api/state'),f.request(`/api/campaigns/campaign/schedule-operations/12345678-1234-4123-8123-123456789abc`,'POST',{action:'cancel',intentId:f.args.intentId})]);
  assert.equal(state.status,200);assert.equal(state.body.inbox.length,0);assert.equal(cancel.body.state,'completed');
  assert.throws(()=>atomic(f.db,()=>stageScheduleBatch(f.db,{...f.args,expectedCursor:one.cursor,expectedCount:128})),/indisponível/);
  await f.tick();assert.equal(f.calls.length,0);assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
 }finally{await f.close();}
});
test('published cancel includes physical staged rows and history survives schema 0011 migration',async()=>{
 const f=await fixture();try{
  atomic(f.db,()=>stageScheduleBatch(f.db,f.args));atomic(f.db,()=>publishScheduleStage(f.db,f.args));
  assert.equal((await f.request('/api/campaigns/campaign/cancel','POST',{confirmName:'Curso'})).status,200);
  assert.equal(f.db.prepare('SELECT status FROM jobs').get().status,'cancelled');await f.tick();assert.equal(f.calls.length,0);
 }finally{await f.close();}
 const directory=mkdtempSync(join(tmpdir(),'posta-stage-migration-'));try{
  const path=join(directory,'main.sqlite'),migrations=await loadMigrations();
  const db=new DatabaseSync(path);try{
   applyUp({db,databasePath:path,backupDirectory:join(directory,'backup'),migrations:migrations.filter(m=>m.id<='0010'),env:{SEND_ENABLED:'false',TEST_SEND_ENABLED:'false'}});
   assert.equal(supportedApplicationSchema({databaseValid:true,schemaVersion:'0010',migrations:{pending:['0011']}}),false);
   const pending=['0011','0012','0013','0014','0015','0016','0017','0018'];
   assert.equal(supportedApplicationSchema({databaseValid:true,schemaVersion:'0010',migrations:{pending}}),true);
   assert.equal(supportedApplicationSchema({databaseValid:true,schemaVersion:'0010',migrations:{pending:pending.slice(0,-1)}}),false);
   assert.equal(supportedApplicationSchema({databaseValid:true,schemaVersion:'0010',migrations:{pending:[...pending,'0019']}}),false);
   db.exec("INSERT INTO jobs VALUES('old','tenant','campaign','contact','email','accepted','smtp','html','subject','sender','reply','token',NULL,NULL,'created')");
   const old=db.prepare('SELECT * FROM jobs').get();db.exec("UPDATE jobs SET status='staged'");assert.throws(()=>stagingMigration.preflight(db),/reconciliação/);db.exec("UPDATE jobs SET status='accepted'");stagingMigration.preflight(db);atomic(db,()=>stagingMigration.up(db));stagingMigration.validateSchema(db);
   assert.deepEqual(db.prepare('SELECT * FROM posta_visible_jobs').get(),old);
  }finally{db.close();}
 }finally{rmSync(directory,{recursive:true,force:true});}
});
test('read consumers explicitly select published relation, while raw duplicate detection stays conservative',()=>{
 for(const file of ['app-core','campaign-report','queue-reconciliation','maintenance-v2','campaign-approvals-engine','ses-events']){
  const source=readFileSync(new URL(`../server/${file}.mjs`,import.meta.url),'utf8');
  const raw=[...source.matchAll(/(?:FROM|JOIN) jobs\b/g)];
  assert.equal(raw.length,file==='app-core'?1:0,file);
 }
});

test('a header without the immutable materialization marker cannot expose or claim jobs',async()=>{
 const f=await fixture();try{
  atomic(f.db,()=>stageScheduleBatch(f.db,f.args));
  f.db.exec('BEGIN IMMEDIATE');
  try{
   f.db.prepare("UPDATE campaign_schedule_staging SET state='published' WHERE intent_id=?").run(f.args.intentId);
   assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
   assert.throws(()=>f.db.exec("UPDATE jobs SET status='processing'"),/publicada/);
  }finally{f.db.exec('ROLLBACK');}
  assert.equal((await f.request('/api/state')).body.inbox.length,0);
  await f.tick();assert.equal(f.calls.length,0);
 }finally{await f.close();}
});

test('unsubscribe after publication prevails before the worker claim',async()=>{
 const f=await fixture();try{
  atomic(f.db,()=>stageScheduleBatch(f.db,f.args));atomic(f.db,()=>publishScheduleStage(f.db,f.args));
  const job=f.db.prepare('SELECT token FROM jobs').get();
  assert.equal((await f.request(`/u/${job.token}`,'POST')).status,200);
  await f.tick();assert.equal(f.calls.length,0);
  assert.equal(f.db.prepare('SELECT status FROM jobs').get().status,'suppressed');
 }finally{await f.close();}
});
