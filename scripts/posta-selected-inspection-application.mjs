// Selected Linux fixture ingress: authenticated inspection only.
import {observeClosedE2Pair} from './posta-closed-e2-paired-observation.mjs';
import {loadOperationalDomainApplicationChannel, requestOperationalDomainOperation} from
  '/workspace/server/intake/operational-domain-channel.mjs';
import {readOperationalSessionCookie, inspectCampaignRevisionHttp} from
  '/workspace/server/campaign-revision-http-inspection.mjs';

// The application bundle supplies the allowlisted builtin shim.
const {createServer}=require('node:http');

await observeClosedE2Pair('application',false);
const channel=loadOperationalDomainApplicationChannel();
const unavailable={error:'Operação indisponível.'};
let origin,queued=0,tail=Promise.resolve();
const enqueueDomain=request=>{
  queued+=1;
  const work=tail.then(()=>requestOperationalDomainOperation(channel,request));
  tail=work.catch(()=>{});
  return work.finally(()=>{queued-=1;});
};

const server=createServer(async(request,response)=>{
  const send=(status,body)=>{
    response.writeHead(status,{'Cache-Control':'no-store',
      'Content-Type':'application/json; charset=utf-8'});
    response.end(JSON.stringify(body));
  };
  if(request.method!=='GET'){
    request.resume();
    send(503,unavailable);
    return;
  }
  let match;
  try{
    const url=new URL(request.url,origin);
    if(url.origin!==origin){send(503,unavailable);return;}
    match=/^\/api\/campaigns\/([^/]+)\/revisions\/([^/]+)$/.exec(url.pathname);
    if(!match){send(503,unavailable);return;}
    const campaign=decodeURIComponent(match[1]),revision=decodeURIComponent(match[2]);
    const session=readOperationalSessionCookie(request.headers.cookie);
    const result=await inspectCampaignRevisionHttp({campaign,revision,
      session:session===null||/^[a-f0-9]{64}$/.test(session)?session:'',queued,
      requestDomain:enqueueDomain});
    send(result.status,result.body);
  }catch{if(!response.headersSent)send(503,unavailable);else response.destroy();}
});
server.listen(0,'127.0.0.1',()=>{
  origin=`http://127.0.0.1:${server.address().port}`;
  console.log(JSON.stringify({protocol:'POSTA_CLOSED_E2_HTTP_READY_V1',pid:process.pid,
    origin,route:'inspection-only',send:false}));
});
