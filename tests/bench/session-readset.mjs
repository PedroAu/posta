// Isolates read latency from scheduler queueing. Not an AC9 acceptance probe.
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {randomUUID} from 'node:crypto';
import {createMainV3Fixture,createMainV3Supervisor} from '../helpers/operational-main-v3-fixture.mjs';
import {executeOperationalAuthRequest} from '../../server/intake/operational-main-coordinator-context-engine.mjs';
import {closeOperationalSupervisorSession} from '../../server/intake/operational-supervisor-scope.mjs';
for(const count of process.argv.slice(2).map(Number)){
 if(!Number.isSafeInteger(count)||count<1||count>15000||process.platform!=='linux')throw new Error('Linux fixture count required');
 const fixture=await createMainV3Fixture({staging:true,compact:true,contacts:count});let context,supervisor;
 try{
  context=await fixture.load();supervisor=createMainV3Supervisor(context);const samples=[];
  for(let n=0;n<5;n++){const start=performance.now();const result=await executeOperationalAuthRequest(context,supervisor,{operation:'auth.inspect',operationId:randomUUID(),session:'fixture-session',payload:{}});samples.push(performance.now()-start);assert.equal(result.user.id,'actor');}
  const sorted=[...samples].sort((a,b)=>a-b);assert.equal(fixture.calls.filter(method=>method==='reserve').length,0);assert.equal(context.status().headPosition,'0');
  console.log(JSON.stringify({protocol:'POSTA_SESSION_READ_WORKLOAD_V1',node:process.version,count,samplesMs:samples,medianMs:sorted[2],maxMs:sorted.at(-1),reserveCount:0,head:'0',authorityTransport:'fixture',supervisorTransport:'fixture',schedulerActive:false,ac9Accepted:false}));
 }finally{if(supervisor)closeOperationalSupervisorSession(supervisor);context?.close();await fixture.close();}
}
