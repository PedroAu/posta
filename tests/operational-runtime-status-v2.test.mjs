import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {executeOperationalScheduleTick} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {runOperationalCoordinatorRecovery} from '../server/intake/operational-coordinator-recovery.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
import {effectiveCampaign} from '../server/campaign-runtime-status.mjs';
const saved={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
test.after(()=>{for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
test('supervised 0016 publication and lost confirmation recover one marker and unchanged editorial content',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,contacts:2});let context,session,diagnostics,recovery;
 try{
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  const tick=()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);
  for(const step of ['compact-start','compact-page','compact-activate','initial'])assert.equal((await tick()).value.step,step);
  const observer=new DatabaseSync(f.mainPath,{readOnly:true});let original;
  try{original=observer.prepare("SELECT data FROM entities WHERE id='campaign'").get().data;assert.equal(observer.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);}finally{observer.close();}
  f.holdConfirm();await assert.rejects(tick());const reserves=f.calls.filter(x=>x==='reserve').length;assert.equal(reserves,5);
  await assert.rejects(tick());assert.equal(f.calls.filter(x=>x==='reserve').length,reserves);
  context=await f.load();assert.equal(context.status().recoveryRequired,true);recovery=createMainV3Supervisor(context,'recovery');f.releaseConfirm();
  assert.equal((await runOperationalCoordinatorRecovery(context,recovery)).reconciled,true);assert.equal(f.calls.filter(x=>x==='reserve').length,reserves);
  context=await f.load();assert.equal(context.status().recoveryRequired,false);
  closeOperationalSupervisorSession(session);closeProviderDiagnosticsChannel(diagnostics.channel);session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  const next=await tick();assert.notEqual(next.value?.step,'publish');assert.equal(f.calls.filter(x=>x==='reserve').length,reserves);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{
   assert.equal(db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data,original);
   assert.equal(effectiveCampaign(db,'tenant','campaign',JSON.parse(original)).status,'queued');
   for(const table of ['campaign_runtime_status','campaign_schedule_materializations'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,1);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,2);assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,5);
   for(const table of ['campaign_schedule_stage_scope','campaign_schedule_publish_scope'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0);
  }finally{db.close();}
 }finally{if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
});
