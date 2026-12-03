import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {executeOperationalScheduleTick} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {runOperationalCoordinatorRecovery} from '../server/intake/operational-coordinator-recovery.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
const saved=Object.fromEntries(['NODE_ENV','POSTA_TEST_SLICE','AWS_LAMBDA_FUNCTION_NAME'].map(name=>[name,process.env[name]]));
test.after(()=>{for(const [name,value]of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
for(const mode of ['normal','lost-confirm','revoked'])test(`0018 publication ${mode} proves control before/after reserve and preserves exact marker lifecycle`,{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,revisionIdentity:true,contacts:3});let context,session,diagnostics,recovery;const prepare=DatabaseSync.prototype.prepare,reads=[];let audits=0,closed=false;
 const reserves=()=>f.calls.filter(value=>value==='reserve').length;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);const tick=()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);
  for(const step of ['compact-start','compact-page','compact-activate','initial'])assert.equal((await tick()).value.step,step);
  const dbBefore=new DatabaseSync(f.mainPath,{readOnly:true});let old;try{old=dbBefore.prepare('SELECT * FROM campaign_queue_control_state WHERE tenant=? AND campaign=?').get('tenant','campaign');}finally{dbBefore.close();}
  DatabaseSync.prototype.prepare=function(sql){
   if(sql==='PRAGMA main.integrity_check(1)')audits++;
   assert.ok(!/\b(?:FROM|JOIN)\s+(?:main\.)?"?campaign_revisions"?\b/i.test(sql),'publication must not read historical payload');
   if(sql.includes('FROM main."campaign_queue_control_state" WHERE')){reads.push(reserves());if(mode==='revoked'&&!closed&&reserves()===5){closed=true;closeOperationalSupervisorSession(session);}}
   return prepare.call(this,sql);
  };
  if(mode==='normal')assert.equal((await tick()).value.queued,3);else{if(mode==='lost-confirm')f.holdConfirm();await assert.rejects(tick());}
  DatabaseSync.prototype.prepare=prepare;assert.equal(audits,0);assert.ok(reads.includes(4));assert.ok(reads.includes(5));assert.equal(reserves(),5);
  if(mode!=='normal'){await assert.rejects(tick());assert.equal(reserves(),5);}
  if(mode==='lost-confirm'){
   context=await f.load();assert.equal(context.status().recoveryRequired,true);recovery=createMainV3Supervisor(context,'recovery');f.releaseConfirm();assert.equal((await runOperationalCoordinatorRecovery(context,recovery)).reconciled,true);context=await f.load();assert.equal(context.status().recoveryRequired,false);
  }else if(mode==='normal'){context.close();context=await f.load();assert.equal(context.status().recoveryRequired,false);}
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{
   const published=mode!=='revoked',row=db.prepare('SELECT * FROM campaign_queue_control_state WHERE tenant=? AND campaign=?').get('tenant','campaign');
   assert.equal(row.version,old.version+(published?1:0));assert.equal(row.status,published?'queued':'draft');
   for(const table of ['campaign_runtime_status','campaign_schedule_materializations'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,published?1:0);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);assert.equal(db.prepare('SELECT count(*) n FROM campaign_queue_control_operations').get().n,0);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,published?3:0);assert.equal(db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses,published?3:0);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,published?5:4);
  }finally{db.close();}
 }finally{DatabaseSync.prototype.prepare=prepare;if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
});
