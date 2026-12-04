// Fixture process: production Express handlers on an inherited AF_UNIX FD7.
import {performance} from 'node:perf_hooks';
import {createOperationalApplication} from '../../server/operational-application.mjs';
import {separatedFd7} from './separated-fd7-fixture.mjs';
const pair=separatedFd7('application',phase=>process.send?.({event:'fd7-phase',...phase})),delays=[];let previous=performance.now();
const timer=setInterval(()=>{const now=performance.now();delays.push(Math.max(0,now-previous-50));previous=now;},50);
const server=createOperationalApplication({channel:pair.channel,appUrl:'http://127.0.0.1'}).listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
process.send?.({event:'app-ready',port:server.address().port,pid:process.pid});
await new Promise(resolve=>process.once('message',resolve));
clearInterval(timer);server.closeAllConnections();await new Promise(resolve=>server.close(resolve));pair.close();
delays.sort((a,b)=>a-b);process.send?.({event:'app-metrics',heartbeatSamples:delays.length,heartbeatP95Ms:delays[Math.max(0,Math.ceil(delays.length*.95)-1)]??null,heartbeatMaxMs:delays.at(-1)??null});
