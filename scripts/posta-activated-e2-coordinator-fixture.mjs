// Fixture-only selected Node entry. FD6 proves a snapshot-only receipt session;
// FD7 remains deny-only and never opens a database or a send scope.
import {createHash, randomBytes} from 'node:crypto';
import {fstatSync, readFileSync, readSync, writeSync} from 'node:fs';
import {closeOperationalDomainChannel, loadOperationalDomainCoordinatorChannel,
  runOperationalDomainRequestLoop} from '/workspace/server/intake/operational-domain-channel.mjs';
import {campaignRevisionOperationIdValid, campaignRevisionWriteOperation,
  captureCampaignRevisionWritePayload} from '/workspace/server/campaign-revision-write-contract.mjs';

const fail=()=>{throw new Error('Activated E2 coordinator fixture unavailable');};
const O_PATH=0o10000000;
const O_NONBLOCK=0o4000;
const O_ACCMODE=3;
const hex64=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const wire=value=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'?
  Object.fromEntries(Object.entries(item).sort(([a],[b])=>a<b?-1:a>b?1:0)):item)+'\n';

function fdFlags(fd){
  const info=readFileSync(`/proc/self/fdinfo/${fd}`,'ascii');
  const flags=/^flags:\s+([0-7]+)$/m.exec(info);
  if(!flags||info.length>8192)fail();
  return {flags:Number.parseInt(flags[1],8),info};
}

function original(fd,mode){
  const first=fstatSync(fd,{bigint:true});
  if(!first.isFile()||first.uid!==23101n||first.gid!==23101n||first.mode!==mode||
     first.nlink!==1n||first.size<512n||first.size>67108864n||
     (fdFlags(fd).flags&(O_ACCMODE|O_PATH))!==0)fail();
  const hash=createHash('sha256'),buffer=Buffer.alloc(65536);
  try{
    for(let offset=0;offset<Number(first.size);){
      const count=readSync(fd,buffer,0,Math.min(buffer.length,Number(first.size)-offset),offset);
      if(count<=0)fail();
      hash.update(buffer.subarray(0,count));
      offset+=count;
    }
    const last=fstatSync(fd,{bigint:true});
    if(['dev','ino','mode','uid','gid','nlink','size','mtimeNs','ctimeNs']
       .some(field=>first[field]!==last[field]))fail();
    return {dev:String(first.dev),ino:String(first.ino),sha256:hash.digest('hex')};
  }finally{buffer.fill(0);}
}

function leaseHeld(){
  const lease=fstatSync(24,{bigint:true}),{flags,info}=fdFlags(24);
  const locks=[...info.matchAll(/^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+-?\d+\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s+0 EOF$/gm)];
  if(!lease.isFile()||lease.mode!==0o100600n||lease.uid!==23101n||lease.gid!==23101n||
     lease.nlink!==1n||lease.size!==0n||(flags&(O_ACCMODE|O_PATH))!==0||
     locks.length!==1||locks[0][1]!==String(lease.ino))fail();
  return {dev:lease.dev,ino:lease.ino,ctimeNs:lease.ctimeNs};
}

async function readHello(){
  const deadline=performance.now()+4000;
  const frame=Buffer.alloc(8192);
  let length=0;
  while(length<frame.length){
    if(performance.now()>=deadline)fail();
    let count;
    try{count=readSync(6,frame,length,frame.length-length,null);}
    catch(error){
      if(!['EAGAIN','EWOULDBLOCK'].includes(error?.code))throw error;
      await new Promise(resolve=>setTimeout(resolve,10));
      continue;
    }
    if(count<=0)fail();
    length+=count;
    const newline=frame.subarray(0,length).indexOf(10);
    if(newline!==-1){
      if(newline!==length-1)fail();
      return frame.subarray(0,length);
    }
  }
  fail();
}

function quietSocket(fd){
  if(!(fdFlags(fd).flags&O_NONBLOCK)||!fstatSync(fd).isSocket())fail();
  try{
    readSync(fd,Buffer.alloc(1),0,1,null);
    fail();
  }catch(error){if(!['EAGAIN','EWOULDBLOCK'].includes(error?.code))throw error;}
}

if(process.platform!=='linux'||process.version!=='v22.23.5'||
   process.geteuid()!==23101||process.getegid()!==23101)fail();
const data=JSON.parse(process.env.POSTA_NATIVE_RECEIPT_TEST??'null');
if(!data||Object.keys(data).sort().join(',')!==
   'instance,invocation,launcher,manifestSha256,pairSha256,scope,source,targetSha256,winner'||
   !hex64(data.pairSha256)||!hex64(data.manifestSha256)||!hex64(data.targetSha256)||
   typeof data.invocation!=='string'||!/^[a-f0-9]{32}$/.test(data.invocation)||
   data.launcher?.pid!==process.pid||typeof data.launcher.startTime!=='string'||
   !fstatSync(6).isSocket()||!(fdFlags(6).flags&O_NONBLOCK))fail();
const stat=readFileSync('/proc/self/stat','ascii');
if(stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]!==data.launcher.startTime||
   process.env.INVOCATION_ID!==data.invocation)fail();
const source=original(9,0o100444n),target=original(4,0o100600n);
if(source.dev!==data.source?.dev||source.ino!==data.source?.ino||
   source.sha256!==data.source?.sha256||target.dev!==data.winner?.mainDev||
   target.ino!==data.winner?.mainIno||target.sha256!==data.targetSha256)fail();
const lease=leaseHeld();
quietSocket(3);
const request={protocol:'POSTA_MAIN_RECEIPT_FIXTURE_SUPERVISOR_FD6_V2',op:'hello',
  challenge:randomBytes(16).toString('hex'),sessionId:randomBytes(16).toString('hex'),scope:data.scope};
const outgoing=Buffer.from(wire(request));
if(writeSync(6,outgoing)!==outgoing.length)fail();
const profile={schemaVersion:'0019',possibleKind:'campaign-revision',queryOnly:true,
  snapshotOnly:true,scopeAvailable:false,leaseObserved:true};
if(!(await readHello()).equals(Buffer.from(wire({...request,instance:data.instance,profile,winner:data.winner}))))fail();
const afterHello=leaseHeld();
if(afterHello.dev!==lease.dev||afterHello.ino!==lease.ino||afterHello.ctimeNs!==lease.ctimeNs)fail();
if(original(9,0o100444n).sha256!==source.sha256||original(4,0o100600n).sha256!==target.sha256)fail();
quietSocket(3);
quietSocket(7);
if(fstatSync(7).ino===fstatSync(6).ino||
   process.env.POSTA_INTAKE_ROLE!=='coordinator'||process.env.POSTA_CLOSED_E2_PAIR_SHA256!==data.pairSha256)fail();
console.log(JSON.stringify({protocol:'POSTA_ACTIVE_E2_HELLO_V1',pid:process.pid,
  role:'coordinator',fd:7,domainRequests:false,
  invocation:data.invocation,pairSha256:data.pairSha256,manifestSha256:data.manifestSha256,
  scopeAvailable:false,send:false}));

const channel=loadOperationalDomainCoordinatorChannel();
let revoked=false,denied=false;
const observe=()=>{
  if(revoked)return false;
  try{
    const current=leaseHeld();
    if(current.dev!==lease.dev||current.ino!==lease.ino||current.ctimeNs!==lease.ctimeNs)fail();
    quietSocket(3);
    quietSocket(6);
    return true;
  }catch{
    revoked=true;
    closeOperationalDomainChannel(channel);
    console.log(JSON.stringify({protocol:'POSTA_ACTIVE_E2_REVOKED_V1',pid:process.pid,
      pairSha256:data.pairSha256,invocation:data.invocation,scopeAvailable:false,send:false}));
    return false;
  }
};
const watch=setInterval(observe,100);
try{
  await runOperationalDomainRequestLoop(channel,request=>{
    if(!observe())fail();
    const payload=request.payload;
    if(request.operation!==campaignRevisionWriteOperation||
       !campaignRevisionOperationIdValid(request.operationId)||
       typeof request.session!=='string'||!/^[a-f0-9]{64}$/.test(request.session)||
       !payload||Object.keys(payload).length!==2||payload.campaign!=='campaign'||
       captureCampaignRevisionWritePayload(payload.request).action!=='review')fail();
    console.log(JSON.stringify({protocol:'POSTA_CLOSED_E2_FD7_DENIAL_V1',role:'coordinator',
      pid:process.pid,operationId:request.operationId,operation:request.operation,status:503,
      sqliteOpened:false,authorityCurrent:false,send:false}));
    denied=true;
    fail();
  });
}catch(error){if(!denied)throw error;}
finally{clearInterval(watch);}
