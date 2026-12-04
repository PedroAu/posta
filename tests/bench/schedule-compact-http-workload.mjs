// External load driver. No AWS or mail; fixture cookies/data are synthetic.
import {fork} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import {setTimeout as wait} from 'node:timers/promises';
import {SCHEDULE_CONTROL_PROBES} from '../helpers/schedule-benchmark-probes.mjs';
import {createControlProbeObservations} from './control-probe-observation.mjs';
const reviewedBatchSchema=process.argv.includes('--reviewed-batch-0016');
const reviewedInitialSchema=process.argv.includes('--reviewed-initial-0017');
const reviewedIdentitySchema=process.argv.includes('--reviewed-identity-0018');
const realControls=reviewedInitialSchema||reviewedIdentitySchema;
if([reviewedBatchSchema,reviewedInitialSchema,reviewedIdentitySchema].filter(Boolean).length>1)throw new Error('Select one schema profile.');
const counts=process.argv.slice(2).filter(value=>!['--reviewed-batch-0016','--reviewed-initial-0017','--reviewed-identity-0018'].includes(value)).map(Number);if(!counts.length||counts.some(n=>!Number.isSafeInteger(n)||n<1||n>15000))throw new Error('Provide counts 1..15000.');
const probes=[['schedule-inspection','GET','/api/campaigns/campaign/schedule-operations/11111111-1111-4111-8111-111111111111',true],['session','GET','/api/session',true],['unsubscribe','GET','/u/synthetic-nonexistent-token',false],['feedback','POST','/api/webhooks/ses',false],['queue-report','GET','/api/campaigns/campaign/report',true],...(realControls?SCHEDULE_CONTROL_PROBES.map(probe=>[`queue-${probe.action}`,'POST',`/api/campaigns/${probe.campaign}/${probe.action}`,true,{operationId:probe.operationId,body:probe.action==='pause'?{}:{confirmName:probe.name}}]):[])];
for(const count of counts){
 const start=performance.now();
 const child=fork(new URL('./schedule-compact-http-child.mjs',import.meta.url),[String(count),...(reviewedIdentitySchema?['reviewed-identity-0018']:reviewedInitialSchema?['reviewed-initial-0017']:reviewedBatchSchema?['reviewed-batch-0016']:[])],{stdio:['ignore','ignore','inherit','ipc']});
 let port,readyAt=null,done=false,doneAt=null,failure=null,metrics=null,ended=false,round=0;const samples=[],heads=[],headTimeline=[],observations=createControlProbeObservations();
 const exited=new Promise(resolve=>child.once('exit',(code,signal)=>{ended=true;resolve({code,signal});}));
 child.on('message',value=>{if(value.event==='ready'){port=value.port;readyAt=performance.now();}if(value.event==='head'){heads.push(value.head);headTimeline.push({head:value.head,scheduleCommits:value.scheduleCommits,otherCommits:value.otherCommits,elapsedMs:Number((performance.now()-start).toFixed(3))});}if(value.event==='done'){done=true;doneAt=performance.now();}if(value.event==='failed')failure=value.reason;if(value.event==='metrics')metrics=value;});
 let timedOut=false;
 while(!port&&!failure&&!ended&&performance.now()-start<240000)await wait(50);
 if(port)while(!done&&!failure&&!ended&&performance.now()-start<240000){
  await Promise.all(probes.map(async([name,method,path,implemented,control])=>{
   const begin=performance.now();let status=null,error=null;
   try{const response=await fetch(`http://127.0.0.1:${port}${path}`,{method,headers:{cookie:'posta_session=fixture-session','x-posta-request':'1',...(method==='POST'?{'content-type':'application/json'}:{}),...(control?{'x-posta-operation-id':control.operationId,origin:'http://127.0.0.1'}:{})},...(method==='POST'?{body:JSON.stringify(control?.body??{})}:{}),signal:AbortSignal.timeout(60000)});status=response.status;await response.arrayBuffer();}catch{error='request-failed';}
   samples.push({name,implemented,status,error,round,...observations.record(control?.operationId,status,error),ms:Number((performance.now()-begin).toFixed(3))});
  }));
  round++;if(!done)await wait(1000);
 }
 if(!done&&!failure)timedOut=true;
 if(child.connected)child.send({event:'stop'});const exit=await exited;
 const summary=probes.map(([name,,,implemented])=>{const rows=samples.filter(s=>s.name===name),latencies=rows.map(s=>s.ms).sort((a,b)=>a-b),statuses={};for(const row of rows){const outcome=row.error??row.status;statuses[outcome]=(statuses[outcome]??0)+1;}return{name,implemented,samples:rows.length,statuses,p95Ms:latencies[Math.max(0,Math.ceil(latencies.length*.95)-1)]??null,maxMs:latencies.at(-1)??null};});
 console.log(JSON.stringify({protocol:'POSTA_COMPACT_HTTP_WORKLOAD_V2',node:process.version,schemaProfile:reviewedIdentitySchema?'reviewed-0018':reviewedInitialSchema?'reviewed-0017':reviewedBatchSchema?'reviewed-0016':'legacy-fixture',count,completed:done,failure,timedOut,exit,heads,headTimeline,phaseTimings:{setupMs:readyAt===null?null:Number((readyAt-start).toFixed(3)),workMs:readyAt===null||doneAt===null?null:Number((doneAt-readyAt).toFixed(3)),shutdownMs:doneAt===null?null:Number((performance.now()-doneAt).toFixed(3))},metrics,probes:summary,samples,elapsedMs:Number((performance.now()-start).toFixed(3)),ac9Accepted:false,authorityTransport:'fixture',supervisorTransport:'fixture',applicationAndCoordinatorSameProcess:true,loadDriverSeparateProcess:true}));
 if(failure||timedOut||exit.code!==0)process.exitCode=1;
}
