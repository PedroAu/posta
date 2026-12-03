import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {seedOperationalScheduleFixture} from './helpers/operational-schedule-seed.mjs';
import {CAMPAIGN_SCHEDULE_STAGING_SQL} from '../server/campaign-schedule-staging-schema.mjs';
import {operationalScheduleOperations,operationalScheduleStore} from '../server/intake/operational-schedule-domain.mjs';
import {stageScheduleBatch,publishScheduleStage} from '../server/campaign-schedule-staging.mjs';
function atomic(db,action){db.exec('BEGIN IMMEDIATE');try{const result=action();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}
function fixture(count,path=':memory:'){
 const db=new DatabaseSync(path);const now=Date.now();
 const seed=seedOperationalScheduleFixture(db,{now,contacts:count});db.exec(CAMPAIGN_SCHEDULE_STAGING_SQL);
 const intent=operationalScheduleOperations.createRealScheduleIntent(operationalScheduleStore(db),{tenant:'tenant',actor:'actor',campaign:seed.campaign,...seed.request,now});
 const args={tenant:'tenant',intentId:intent.id,installationId:'installation',generationId:'generation',ownerEmail:'owner@example.invalid',now:Date.parse(seed.request.dueAt)+1,ready:true,sendEnabled:true,providerMode:'ses',appUrl:'https://posta.example.invalid',sender:'owner@example.invalid',remaining:10000,expectedCursor:null,expectedCount:0};
 return{db,args};
}
test('QA prepared stage cannot continue under a different authority generation',()=>{
 const {db,args}=fixture(129);
 try{
  const first=atomic(db,()=>stageScheduleBatch(db,args));
  assert.throws(()=>atomic(db,()=>stageScheduleBatch(db,{...args,generationId:'foreign-generation',expectedCursor:first.cursor,expectedCount:first.count})));
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,128);
 }finally{db.close();}
});
test('QA publication cannot consume a stage from a different installation or generation',()=>{
 for(const mutation of [{generationId:'foreign-generation'},{installationId:'foreign-installation'}]){
  const {db,args}=fixture(1);
  try{
   atomic(db,()=>stageScheduleBatch(db,args));
   assert.throws(()=>atomic(db,()=>publishScheduleStage(db,{...args,...mutation})));
   assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
  }finally{db.close();}
 }
});

test('QA publication is invisible to another connection until commit and rollback restores the marker',()=>{
 const directory=mkdtempSync(join(tmpdir(),'posta-qa-stage-publication-'));
 const path=join(directory,'main.sqlite');const {db,args}=fixture(2,path);const observer=new DatabaseSync(path,{readOnly:true});
 try{
  atomic(db,()=>stageScheduleBatch(db,args));
  db.exec('BEGIN IMMEDIATE');publishScheduleStage(db,args);
  assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,2);
  assert.equal(observer.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
  db.exec('ROLLBACK');
  assert.equal(observer.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
  assert.equal(db.prepare('SELECT state FROM campaign_schedule_staging').get().state,'building');
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n,0);
  atomic(db,()=>publishScheduleStage(db,args));
  assert.equal(observer.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,2);
  assert.equal(observer.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n,1);
 }finally{if(db.isTransaction)db.exec('ROLLBACK');observer.close();db.close();rmSync(directory,{recursive:true,force:true});}
});
