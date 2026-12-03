import test from 'node:test';
import assert from 'node:assert/strict';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {claimPublishedJob} from '../server/published-job-visibility.mjs';
import {effectiveCampaign,saveCampaignRuntimeStatus} from '../server/campaign-runtime-status.mjs';
const campaign=db=>effectiveCampaign(db,'tenant','campaign',JSON.parse(db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data));
test('atomic claim rechecks paused or cancelled sidecar even if a worker previously selected the job',()=>{
 for(const action of ['paused','cancelled']){
  const f=createScheduleV2Fixture(1,{compact:true,runtimeStatus:true});try{
   for(let n=0;n<6;n++)if(f.step().step==='publish')break;
   const selected=f.db.prepare("SELECT id FROM posta_visible_jobs WHERE status='queued'").get();assert.ok(selected);
   const before=campaign(f.db);f.mutate(()=>saveCampaignRuntimeStatus(f.db,'tenant','campaign',before,{...before,status:action}));
   f.mutate(()=>assert.equal(claimPublishedJob(f.db,'tenant',selected.id).changes,0));
   assert.equal(f.db.prepare('SELECT status FROM jobs WHERE id=?').get(selected.id).status,'staged');
   if(action==='paused'){
    const paused=campaign(f.db);f.mutate(()=>saveCampaignRuntimeStatus(f.db,'tenant','campaign',paused,{...paused,status:'queued'}));
    f.mutate(()=>assert.equal(claimPublishedJob(f.db,'tenant',selected.id).changes,1));
    assert.equal(f.db.prepare('SELECT status FROM jobs WHERE id=?').get(selected.id).status,'processing');
   }
  }finally{f.close();}
 }
});
