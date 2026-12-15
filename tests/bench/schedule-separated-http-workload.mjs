// External load driver. No AWS or mail; fixture cookies/data are synthetic.
import {fork} from 'node:child_process';
import {closeSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {setTimeout as wait} from 'node:timers/promises';
import {SCHEDULE_CONTROL_PROBES} from '../helpers/schedule-benchmark-probes.mjs';
import {createControlProbeObservations} from './control-probe-observation.mjs';
const profileCoordinator=process.argv.includes('--profile-coordinator');
const injectDiagnosticFailure=process.argv.includes('--inject-fd7-callback-failure');
const reviewedBatchSchema=process.argv.includes('--reviewed-batch-0016');
const reviewedInitialSchema=process.argv.includes('--reviewed-initial-0017');
const reviewedIdentitySchema=process.argv.includes('--reviewed-identity-0018');
const realControls=reviewedInitialSchema||reviewedIdentitySchema;
if([reviewedBatchSchema,reviewedInitialSchema,reviewedIdentitySchema].filter(Boolean).length>1)throw new Error('Select one schema profile.');
// The structural FD7 oracle needs a first pass and one replay even when
// the schedule completes during the first pass. Load runs remain open-ended.
const twoRounds=process.argv.includes('--fd7-two-rounds');
const counts=process.argv.slice(2).filter(value=>!['--reviewed-batch-0016','--reviewed-initial-0017','--reviewed-identity-0018','--profile-coordinator','--inject-fd7-callback-failure','--fd7-two-rounds'].includes(value)).map(Number);if(counts.length!==1||counts.some(n=>!Number.isSafeInteger(n)||n<1||n>15000))throw new Error('Provide counts 1..15000.');
if(twoRounds&&(!reviewedIdentitySchema||![3,129].includes(counts[0])))throw Error('two rounds require the reviewed FD7 diagnostic');
if(injectDiagnosticFailure&&!reviewedIdentitySchema)throw Error('diagnostic failure injection requires reviewed identity fixture');
const probes=[['schedule-inspection','GET','/api/campaigns/campaign/schedule-operations/11111111-1111-4111-8111-111111111111',true],['session','GET','/api/session',true],['unsubscribe','GET','/u/synthetic-nonexistent-token',false],['feedback','POST','/api/webhooks/ses',false],['queue-report','GET','/api/campaigns/campaign/report',true],...(realControls?SCHEDULE_CONTROL_PROBES.map(probe=>[`queue-${probe.action}`,'POST',`/api/campaigns/${probe.campaign}/${probe.action}`,true,{operationId:probe.operationId,body:probe.action==='pause'?{}:{confirmName:probe.name}}]):[])];
for(const count of counts){
 const start=performance.now();
 const child=fork(new URL('./schedule-separated-coordinator.mjs',import.meta.url),[String(count),...(reviewedIdentitySchema?['reviewed-identity-0018']:reviewedInitialSchema?['reviewed-initial-0017']:reviewedBatchSchema?['reviewed-batch-0016']:[])],{stdio:['ignore','ignore','inherit','ipc','ignore','ignore','ignore',20],execArgv:profileCoordinator?['--experimental-loader','./tests/bench/ac9-separated-phase-loader.mjs','--cpu-prof','--cpu-prof-dir=/perf']:['--experimental-loader','./tests/bench/ac9-schedule-phase-loader.mjs']});
 const app=fork(new URL('./schedule-separated-application.mjs',import.meta.url),[],{stdio:['ignore','ignore','inherit','ipc','ignore','ignore','ignore',21],...(injectDiagnosticFailure?{env:{...process.env,POSTA_TEST_DIAGNOSTIC_FAIL_ONCE:'1'}}:{})});
 closeSync(20);closeSync(21);
 let port,appPort,appPid,coordinatorPid,appReady=false,coordinatorReady=false,appMetrics=null,appEnded=false,readyAt=null,done=false,doneAt=null,failure=null,metrics=null,ended=false,round=0;const samples=[],heads=[],headTimeline=[],fd7Phases=[],schedulePhases=[],diagnosticStates=[],observations=createControlProbeObservations();
 const exited=new Promise(resolve=>child.once('exit',(code,signal)=>{ended=true;resolve({code,signal});}));
 const maybeReady=()=>{if(appReady&&coordinatorReady&&!port){port=appPort;readyAt=performance.now();}};
 const appExit=new Promise(resolve=>app.once('exit',(code,signal)=>{appEnded=true;resolve({code,signal});}));
 app.on('message',value=>{if(value.event==='app-ready'){appPort=value.port;appPid=value.pid;appReady=true;maybeReady();}if(value.event==='app-metrics')appMetrics=value;if(value.event==='diagnostic-state')diagnosticStates.push(value);if(value.event==='fd7-phase')fd7Phases.push({...value,observedHead:heads.at(-1)??'0',headSource:'driver-monitor',elapsedMs:Number((performance.now()-start).toFixed(3))});});
 child.on('message',value=>{if(value.event==='coordinator-ready'){coordinatorPid=value.pid;coordinatorReady=true;maybeReady();}if(value.event==='head'){heads.push(value.head);headTimeline.push({head:value.head,scheduleCommits:value.scheduleCommits,otherCommits: value.otherCommits,elapsedMs:Number((performance.now()-start).toFixed(3))});}if(value.event==='done'){done=true;doneAt=performance.now();}if(value.event==='failed')failure=value.reason;if(value.event==='metrics')metrics=value;if(value.event==='diagnostic-state')diagnosticStates.push(value);if(value.event==='schedule-phases')schedulePhases.push(...value.phases);if(value.event==='fd7-phase')fd7Phases.push({...value,headSource:'coordinator-observation',elapsedMs:Number((performance.now()-start).toFixed(3))});});
 let timedOut=false;
 while(!port&&!failure&&!ended&&!appEnded&&performance.now()-start<240000)await wait(50);
 if(port)while((twoRounds?round<2:!done)&&!failure&&!ended&&!appEnded&&performance.now()-start<240000){
  await Promise.all(probes.map(async([name,method,path,implemented,control])=>{
   const begin=performance.now();let status=null,error=null;
   try{const response=await fetch(`http://127.0.0.1:${port}${path}`,{method,headers:{cookie:'posta_session=fixture-session','x-posta-request':'1',...(method==='POST'?{'content-type':'application/json'}:{}),...(control?{'x-posta-operation-id':control.operationId,origin:'http://127.0.0.1'}:{})},...(method==='POST'?{body:JSON.stringify(control?.body??{})}:{}),signal:AbortSignal.timeout(60000)});status=response.status;await response.arrayBuffer();}catch(cause){error=cause?.name==='TimeoutError'?'timeout':'request-failed';}
   samples.push({name,implemented,status,error,round,observedHead:heads.at(-1)??'0',headSource:'driver-monitor',classification:!implemented&&[404,503].includes(status)?'ingress-absent':error?'error':implemented?'implemented-response':'unimplemented-response',...observations.record(control?.operationId,status,error),ms:Number((performance.now()-begin).toFixed(3))});
  }));
  round++;if(!twoRounds&&!done)await wait(1000);
 }
 // Never create a third probe to wait for a slow commit notification.
 if(twoRounds)while(!done&&!failure&&!ended&&!appEnded&&performance.now()-start<240000)await wait(50);
 if(twoRounds&&round!==2&&!failure)failure='incomplete-fd7-rounds';
 if(appEnded&&!done)failure='application-exited';
 if(!done&&!failure)timedOut=true;
 if(child.connected)child.send({event:'stop'});if(app.connected)app.send({event:'stop'});const exit=await exited,applicationExit=await appExit;
 const summary=probes.map(([name,,,implemented])=>{const rows=samples.filter(s=>s.name===name),latencies=rows.map(s=>s.ms).sort((a,b)=>a-b),statuses={};for(const row of rows){const outcome=row.error??row.status;statuses[outcome]=(statuses[outcome]??0)+1;}return{name,implemented,samples:rows.length,statuses,p95Ms:latencies[Math.max(0,Math.ceil(latencies.length*.95)-1)]??null,maxMs:latencies.at(-1)??null};});
 const diagnosticValid=diagnosticStates.length===2&&diagnosticStates.every(state=>state.ok);
 console.log(JSON.stringify({protocol:'POSTA_COMPACT_HTTP_WORKLOAD_V2',node:process.version,schemaProfile:reviewedIdentitySchema?'reviewed-0018':reviewedInitialSchema?'reviewed-0017':reviewedBatchSchema?'reviewed-0016':'legacy-fixture',count,completed:done,failure,timedOut,exit,heads,headTimeline,fd7Phases,schedulePhases,diagnosticStates,diagnosticValid,phaseTimings:{setupMs:readyAt===null?null:Number((readyAt-start).toFixed(3)),workMs:readyAt===null||doneAt===null?null:Number((doneAt-readyAt).toFixed(3)),shutdownMs:doneAt===null?null:Number((performance.now()-doneAt).toFixed(3))},metrics,probes:summary,samples,elapsedMs:Number((performance.now()-start).toFixed(3)),externalMessagesSent:0,ac9Accepted:false,authorityTransport:'fixture',supervisorTransport:'fixture',applicationAndCoordinatorSameProcess:false,processSeparationVerified:Number.isSafeInteger(appPid)&&Number.isSafeInteger(coordinatorPid)&&appPid!==coordinatorPid&&appPid!==process.pid&&coordinatorPid!==process.pid,profileCoordinator,fd7Transport:'AF_UNIX_socketpair_fixture',applicationMetrics:appMetrics,applicationExit,loadDriverSeparateProcess:true}));
 if(failure||timedOut||!diagnosticValid||exit.code!==0||applicationExit.code!==0||appPid===coordinatorPid||!appPid||!coordinatorPid)process.exitCode=1;
}
