// External load driver. No AWS or mail; fixture cookies/data are synthetic.
import {fork} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import {setTimeout as wait} from 'node:timers/promises';
const counts=process.argv.slice(2).map(Number);if(!counts.length||counts.some(n=>!Number.isSafeInteger(n)||n<1||n>15000))throw new Error('Provide counts 1..15000.');
const probes=[['schedule-inspection','GET','/api/campaigns/campaign/schedule-operations/11111111-1111-4111-8111-111111111111',true],['session','GET','/api/session',false],['unsubscribe','GET','/u/synthetic-nonexistent-token',false],['feedback','POST','/api/webhooks/ses',false],['queue-control','GET','/api/campaigns/campaign/queue',false]];
for(const count of counts){
 const child=fork(new URL('./schedule-compact-http-child.mjs',import.meta.url),[String(count)],{stdio:['ignore','ignore','inherit','ipc']});
 let port,done=false,failure=null,metrics=null,ended=false;const samples=[],heads=[];
 const exited=new Promise(resolve=>child.once('exit',(code,signal)=>{ended=true;resolve({code,signal});}));
 child.on('message',value=>{if(value.event==='ready')port=value.port;if(value.event==='head')heads.push(value.head);if(value.event==='done')done=true;if(value.event==='failed')failure=value.reason;if(value.event==='metrics')metrics=value;});
 const start=performance.now();let timedOut=false;
 while(!port&&!failure&&!ended&&performance.now()-start<240000)await wait(50);
 if(port)while(!done&&!failure&&!ended&&performance.now()-start<240000){
  await Promise.all(probes.map(async([name,method,path,implemented])=>{
   const begin=performance.now();let status=null,error=null;
   try{const response=await fetch(`http://127.0.0.1:${port}${path}`,{method,headers:{cookie:'posta_session=fixture-session','x-posta-request':'1',...(method==='POST'?{'content-type':'application/json'}:{})},...(method==='POST'?{body:'{}'}:{}),signal:AbortSignal.timeout(60000)});status=response.status;await response.arrayBuffer();}catch{error='request-failed';}
   samples.push({name,implemented,status,error,ms:Number((performance.now()-begin).toFixed(3))});
  }));
  if(!done)await wait(1000);
 }
 if(!done&&!failure)timedOut=true;
 if(child.connected)child.send({event:'stop'});const exit=await exited;
 const summary=probes.map(([name,,,implemented])=>{const rows=samples.filter(s=>s.name===name),latencies=rows.map(s=>s.ms).sort((a,b)=>a-b),statuses={};for(const row of rows)statuses[row.status??row.error]=(statuses[row.status??row.error]??0)+1;return{name,implemented,samples:rows.length,statuses,p95Ms:latencies[Math.max(0,Math.ceil(latencies.length*.95)-1)]??null,maxMs:latencies.at(-1)??null};});
 console.log(JSON.stringify({protocol:'POSTA_COMPACT_HTTP_WORKLOAD_V1',node:process.version,count,completed:done,failure,timedOut,exit,heads,metrics,probes:summary,samples,elapsedMs:Number((performance.now()-start).toFixed(3)),ac9Accepted:false,authorityTransport:'fixture',supervisorTransport:'fixture',applicationAndCoordinatorSameProcess:true,loadDriverSeparateProcess:true}));
 if(failure||timedOut||exit.code!==0)process.exitCode=1;
}
