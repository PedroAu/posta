// Fixture-only selected application: inspection and one revision write route.
import {observeClosedE2Pair} from './posta-closed-e2-paired-observation.mjs';
import {loadOperationalDomainApplicationChannel, requestOperationalDomainOperation} from
  '/workspace/server/intake/operational-domain-channel.mjs';
import {readOperationalSessionCookie, inspectCampaignRevisionHttp} from
  '/workspace/server/campaign-revision-http-inspection.mjs';
import {writeCampaignRevisionHttp} from '/workspace/server/campaign-revision-http-write.mjs';
import {parseStrictJson} from '/workspace/server/intake/strict-json.mjs';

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

async function strictBody(request){
  if(request.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json'||
     request.headers['content-encoding']&&request.headers['content-encoding']!=='identity')
    throw new Error('Pedido inválido.');
  const chunks=[];
  let length=0;
  for await(const chunk of request){
    length+=chunk.length;
    if(length>8192)throw new Error('Pedido inválido.');
    chunks.push(chunk);
  }
  return parseStrictJson(Buffer.concat(chunks),{maxBytes:8192,maxDepth:2});
}

const server=createServer(async(request,response)=>{
  const send=(status,body,operationId)=>{
    response.writeHead(status,{'Cache-Control':'no-store',
      'Content-Type':'application/json; charset=utf-8',
      ...(operationId?{'X-Posta-Operation-Id':operationId}:{})});
    response.end(JSON.stringify(body));
  };
  try{
    const url=new URL(request.url,origin);
    if(url.origin!==origin){request.resume();send(503,unavailable);return;}
    const get=/^\/api\/campaigns\/([^/]+)\/revisions\/([^/]+)$/.exec(url.pathname);
    if(request.method==='GET'&&get){
      const campaign=decodeURIComponent(get[1]),revision=decodeURIComponent(get[2]);
      const session=readOperationalSessionCookie(request.headers.cookie);
      const result=await inspectCampaignRevisionHttp({campaign,revision,
        session:session===null||/^[a-f0-9]{64}$/.test(session)?session:'',queued,
        requestDomain:enqueueDomain});
      send(result.status,result.body);
      return;
    }
    const post=/^\/api\/campaigns\/([^/]+)\/revision-operations\/([^/]+)$/.exec(url.pathname);
    if(request.method==='POST'&&post){
      if(request.headers.origin!==origin){request.resume();send(403,{error:'Origem inválida.'});return;}
      const campaign=decodeURIComponent(post[1]),operationId=decodeURIComponent(post[2]);
      let body;
      try{body=await strictBody(request);}
      catch{send(400,{error:'Pedido inválido.'});return;}
      const session=readOperationalSessionCookie(request.headers.cookie);
      const result=await writeCampaignRevisionHttp({campaign,operationId,
        session:session===null||/^[a-f0-9]{64}$/.test(session)?session:'',
        body,queued,requestDomain:enqueueDomain});
      send(result.status,result.body,result.operationId);
      return;
    }
    request.resume();
    send(503,unavailable);
  }catch{if(!response.headersSent)send(503,unavailable);else response.destroy();}
});
server.listen(0,'127.0.0.1',()=>{
  origin=`http://127.0.0.1:${server.address().port}`;
  console.log(JSON.stringify({protocol:'POSTA_CLOSED_E2_HTTP_READY_V1',pid:process.pid,
    origin,route:'revision-only',send:false}));
});
