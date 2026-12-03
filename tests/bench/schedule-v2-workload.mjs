// Diagnostic synthetic workload, NOT an AC9 acceptance or host admission test.
// It measures blocking synchronous phases and event-loop probes between batches.
// The fixture root is test-owned; production must authenticate it via journal/authority.
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { createScheduleV2Fixture } from '../helpers/schedule-materialization-v2-fixture.mjs';
import { computeMainCheckpointV2Gateway,captureMainCheckpointV2ReadRoots,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation } from '../../server/intake/main-checkpoint-v2-gateway.mjs';
import { prepareScheduleMaterializationV2,applyScheduleMaterializationV2 } from '../../server/intake/schedule-materialization-v2.mjs';
const counts=process.argv.slice(2).map(Number);
if(!counts.length || counts.some(n=>!Number.isSafeInteger(n)||n<1||n>10000))throw new Error('Use synthetic counts between 1 and 10000.');
const round=n=>Number(n.toFixed(3));
for(const count of counts){
 const setup=performance.now(),f=createScheduleV2Fixture(count),setupMs=round(performance.now()-setup),phases=[];
 try {
  let root;
  f.db.exec('BEGIN');root=computeMainCheckpointV2Gateway(f.gateway).commitment;f.db.exec('COMMIT');
  let done=false;
  while(!done){
   const start=performance.now();let observed;
   const probe=yieldLoop().then(()=>{observed=round(performance.now()-start);});
   f.db.exec('BEGIN');
   let result;
   try {
    const t0=performance.now(),proof={gateway:f.gateway,receipt:captureMainCheckpointV2ReadRoots(f.gateway,{expectedGlobalRoot:root})};
    const t1=performance.now(),plan=prepareScheduleMaterializationV2(f.db,f.args,proof),t2=performance.now();
    beginMainCheckpointV2Mutation(f.gateway,root);const t3=performance.now();
    result=applyScheduleMaterializationV2(f.db,plan.decision,proof);const t4=performance.now();
    const next=finishMainCheckpointV2Mutation(f.gateway).commitment,t5=performance.now();
    f.db.exec('COMMIT');root=next;
    phases.push({step:result.step,rootReceiptMs:round(t1-t0),prepareMs:round(t2-t1),beginMs:round(t3-t2),applyMs:round(t4-t3),finishMs:round(t5-t4),commitMs:round(performance.now()-t5)});
   }catch(error){if(f.db.isTransaction)f.db.exec('ROLLBACK');throw error;}
   await probe;phases.at(-1).eventLoopProbeDelayMs=observed;done=result.step==='publish';
  }
  const delays=phases.map(p=>p.eventLoopProbeDelayMs).sort((a,b)=>a-b);
  console.log(JSON.stringify({protocol:'POSTA_SCHEDULE_V2_SYNTHETIC_WORKLOAD_V1',node:process.version,count,setupMs,phases,p95ProbeDelayMs:delays[Math.ceil(delays.length*.95)-1],visible:f.db.prepare('SELECT COUNT(*) n FROM posta_visible_jobs').get().n,ac9Accepted:false,includesAuthorityRPC:false,includesFullReadSetAudit:false,includesHttpProbes:false}));
 }finally{f.close();}
}
