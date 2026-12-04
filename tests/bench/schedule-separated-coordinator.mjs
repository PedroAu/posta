// Synthetic Linux workload process: real adapter, domain queue, V3 executor and
// automatic timer. Authority/supervisor transports are fixtures. Application
// and coordinator are separate processes linked through an AF_UNIX socketpair.
import {performance} from 'node:perf_hooks';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from '../helpers/operational-main-v3-fixture.mjs';
import {separatedFd7} from './separated-fd7-fixture.mjs';
import {runOperationalDomainRequests} from '../../server/intake/operational-domain-coordinator.mjs';
import {closeOperationalSupervisorSession} from '../../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../../server/intake/operational-provider-diagnostics-channel.mjs';
const count=Number(process.argv[2]);if(!Number.isSafeInteger(count)||count<1||count>15000||process.platform!=='linux')throw new Error('Linux synthetic workload count required.');
const revisionIdentity=process.argv[3]==='reviewed-identity-0018';
const queueControls=revisionIdentity||process.argv[3]==='reviewed-initial-0017';
const reviewedBatchSchema=queueControls||process.argv[3]==='reviewed-batch-0016';
const schedulePhases=[];
globalThis.__ac9ScheduleTrace={record(phase,startedAtMs,details){const endedAtMs=performance.now();schedulePhases.push({event:'schedule-phase',phase,startedAtMs:Number(startedAtMs.toFixed(3)),endedAtMs:Number(endedAtMs.toFixed(3)),durationMs:Number((endedAtMs-startedAtMs).toFixed(3)),...details});}};
let f,context,session,provider,pair,loop,server,monitor,stopping=false;
try{
 f=await createMainV3Fixture({staging:true,compact:true,contacts:count,queueControls,revisionIdentity,probeCampaigns:queueControls,...(reviewedBatchSchema?{runtimeStatus:true,reviewedBatchSchema:true}:{})});context=await f.load();session=createMainV3Supervisor(context,'normal',true);provider=createMainV3Diagnostics(context);pair=separatedFd7('coordinator',(phase,done)=>{if(!process.connected)throw Error('diagnostic IPC unavailable');process.send({event:'fd7-phase',...phase,observedHead:context.status().headPosition},done);});
 const stop=new Promise(resolve=>process.once('message',resolve));
 let previous=performance.now(),lastHead='0',done=false;const delays=[],expected=String(3+2*Math.ceil(count/128));
 monitor=setInterval(()=>{const now=performance.now();delays.push(Math.max(0,now-previous-50));previous=now;try{const head=context.status().headPosition,commits=f.confirmedOperationCounts();if(head!==lastHead){lastHead=head;process.send?.({event:'head',head,scheduleCommits:commits.schedule,otherCommits:commits.other});}if(commits.schedule===Number(expected)&&head===String(commits.total)&&!done){done=true;process.send?.({event:'done',head});}}catch{process.send?.({event:'failed',reason:'context-unavailable'});}},50);
 loop=runOperationalDomainRequests(pair.channel,context,session,provider).catch(error=>{if(!stopping)process.send?.({event:'failed',reason:error?.status===409?'business-preflight':'coordinator-unavailable'});});
 process.send?.({event:'coordinator-ready',pid:process.pid,count});await stop;
 stopping=true;clearInterval(monitor);pair.close();await loop;
 process.send?.({event:'diagnostic-state',role:'coordinator',...await pair.flushDiagnostics()});
 process.send?.({event:'schedule-phases',phases:schedulePhases});
 delays.sort((a,b)=>a-b);process.send?.({event:'metrics',heartbeatSamples:delays.length,heartbeatP95Ms:delays[Math.max(0,Math.ceil(delays.length*.95)-1)]??null,heartbeatMaxMs:delays.at(-1)??null,phaseStats:globalThis.__ac9Phase?.stats??null,reserves:f.calls.filter(method=>method==='reserve').length,commits:f.confirmedOperationCounts(),head:context.status().headPosition});
}finally{
 clearInterval(monitor);pair?.close();if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}if(provider)closeProviderDiagnosticsChannel(provider.channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f?.close();
}
