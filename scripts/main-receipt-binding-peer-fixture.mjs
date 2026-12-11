import {spawn} from 'node:child_process';
import {constants,fstatSync,readFileSync,readSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {campaignRevisionFixtureEnabled} from '../server/intake/operational-campaign-revision-fixture.mjs';
import {parseStrictJson} from '../server/intake/strict-json.mjs';
import {capturePlainData} from '../server/plain-data.mjs';

const peers=new WeakMap();
// A scope is launched once per fixture harness. This tracks launch policy,
// not elections, and is deliberately retained after loss of the authority.
const launches=new Set();
const scopeFields=['installationId','storeId','generationId','epochId'];
const limit=4096;
const source=fileURLToPath(new URL('./posta-receipt-binding-peer-fixture.py',import.meta.url));
const fail=()=>new Error('Processo autoritativo da fixture 0019 indisponível.');
const canonical=value=>JSON.stringify(sort(value))+'\n';

function sort(value){
  if(value===null||typeof value!=='object')return value;
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,sort(value[key])]));
}

function processPin(pid){
  if(!Number.isSafeInteger(pid)||pid<=1)throw fail();
  const stat=readFileSync(`/proc/${pid}/stat`,'ascii');
  const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
  if(!/^[RSDTtIW]$/.test(fields[0])||!/^\d+$/.test(fields[19]))throw fail();
  return {pid,start:fields[19],parent:Number(fields[1])};
}

function fdPin(fd){
  const stamp=fstatSync(fd,{bigint:true});
  const flags=/^flags:\s+([0-7]+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`,'ascii'));
  if(!stamp.isSocket()||!flags||!(Number.parseInt(flags[1],8)&constants.O_NONBLOCK))throw fail();
  return stamp.ino;
}

export function inspectMainReceiptBindingPeerFixture(peer){
  const state=peers.get(peer);
  if(!campaignRevisionFixtureEnabled()||!state||state.closed)throw fail();
  try{
    if(fdPin(state.sentinel)!==state.sentinelInode)throw fail();
    for(const {pid,start,parent} of state.pins){
      const pin=processPin(pid);
      if(pin.start!==start||pin.parent!==parent)throw fail();
    }
    // The writer in the original CAS process never sends data.
    try{readSync(state.sentinel,state.probe,0,1,null);}
    catch(error){if(['EAGAIN','EWOULDBLOCK'].includes(error.code))return state.identity;throw error;}
    throw fail();
  }catch{state.close();throw fail();}
}

export function closeMainReceiptBindingPeerFixture(peer){
  peers.get(peer)?.close();
}

function captureSupervisorPin(pin){
  if(pin===undefined)return undefined;
  const input=capturePlainData(pin,['activationDirectoryFd','leaseFd','profileSha256']);
  const {activationDirectoryFd,leaseFd,profileSha256}=input;
  if(!Number.isSafeInteger(activationDirectoryFd)||activationDirectoryFd<3||
     !Number.isSafeInteger(leaseFd)||leaseFd<3||leaseFd===activationDirectoryFd||
     typeof profileSha256!=='string'||!/^[0-9a-f]{64}$/.test(profileSha256))throw fail();
  const directory=fstatSync(activationDirectoryFd,{bigint:true}),lease=fstatSync(leaseFd,{bigint:true});
  if(!directory.isDirectory()||(directory.mode&0o7777n)!==0o700n||!lease.isFile()||
     directory.uid!==BigInt(process.getuid())||directory.gid!==BigInt(process.getgid()))throw fail();
  const activationDirectory=Object.fromEntries(['dev','ino','mode','uid','gid','nlink'].map(key=>[key,String(directory[key])]));
  return {activationDirectoryFd,profileSha256,activationDirectory,leaseSlot:leaseFd};
}

export async function startMainReceiptBindingPeerFixture(scope,supervisorInput){
  return startFixturePeer(scope,supervisorInput);
}

export async function startMainReceiptOperationAuthorityFixture(scope,bootstrapFd){
  if(!Number.isSafeInteger(bootstrapFd)||bootstrapFd<3)throw fail();
  return startFixturePeer(scope,undefined,bootstrapFd);
}

async function startFixturePeer(scope,supervisorInput,operationBootstrapFd){
  if(!campaignRevisionFixtureEnabled())throw fail();
  const profile=capturePlainData(scope,scopeFields);
  if(profile.storeId!=='main'||scopeFields.some(key=>typeof profile[key]!=='string'||
     !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(profile[key])))throw fail();
  const frame=canonical(profile),supervisorPin=captureSupervisorPin(supervisorInput);
  if(launches.has(frame))throw fail();
  launches.add(frame);
  const stdio=['pipe','pipe','inherit','pipe','ignore','ignore','ignore'];
  const args=['-I','-B',source,frame];
  if(supervisorPin){
    const {activationDirectoryFd,...pin}=supervisorPin;
    stdio[6]='pipe';
    stdio[7]=activationDirectoryFd;
    args.push(canonical(pin));
  }else if(operationBootstrapFd!==undefined){
    stdio[7]='ignore';
    stdio[8]=operationBootstrapFd;
    args.push('--operation-bootstrap');
  }
  const child=spawn('python3',args,{stdio});
  let closed=false,pending,received=Buffer.alloc(0),tail=Promise.resolve();
  const close=()=>{
    if(closed)return;
    closed=true;
    pending?.reject(fail());
    pending=undefined;
    child.stdin.end();
    child.stdio[3].destroy();
    child.stdio[6]?.destroy();
  };
  child.on('error',close);
  child.on('exit',close);
  child.stdin.on('error',close);
  child.stdout.on('error',close);
  child.stdout.on('end',close);
  child.stdio[3].on('error',close);
  child.stdio[6]?.on('error',close);
  child.stdio[6]?.on('end',close);
  child.stdio[6]?.on('close',close);
  child.stdout.on('data',chunk=>{
    if(closed)return;
    received=Buffer.concat([received,chunk]);
    if(received.length>limit){close();return;}
    const nl=received.indexOf(10);
    if(nl===-1)return;
    if(!pending||nl!==received.length-1){close();return;}
    const current=pending;
    pending=undefined;
    try{
      const value=parseStrictJson(received,{maxBytes:limit,maxDepth:4});
      if(canonical(value)!==received.toString('ascii'))throw fail();
      received=Buffer.alloc(0);
      current.resolve(value);
    }catch(error){current.reject(error);close();}
  });
  const next=(request)=>new Promise((resolve,reject)=>{
    if(closed||pending){reject(fail());return;}
    const timer=setTimeout(close,5000);
    pending={reject:error=>{clearTimeout(timer);reject(error);},
      resolve:value=>{clearTimeout(timer);resolve(value);}};
    if(request)child.stdin.write(request);
  });
  try{
    const ready=await next();
    const operationEnabled=operationBootstrapFd!==undefined;
    if(ready.protocol!=='POSTA_RECEIPT_BINDING_PEER_FIXTURE_V1'||
       Object.keys(ready).length!==(operationEnabled?7:6)||
       ready.operationEnabled!==(operationEnabled?true:undefined)||ready.supervisorEnabled!==Boolean(supervisorPin)||
       typeof ready.instance!=='string'||!/^[0-9a-f]{64}$/.test(ready.instance)||
       canonical(ready.scope)!==frame)throw fail();
    const bridge=processPin(child.pid),authority=processPin(ready.authorityPid),supervisor=processPin(ready.supervisorPid);
    if(bridge.parent!==process.pid||authority.parent!==bridge.pid||supervisor.parent!==bridge.pid||
       authority.pid===supervisor.pid)throw fail();
    const sentinel=child.stdio[3]._handle?.fd,supervisorFd=child.stdio[6]?._handle?.fd;
    const peer=Object.freeze({});
    const identity=Object.freeze({instance:ready.instance,authorityPid:authority.pid,scope:profile,
      ...(operationEnabled?{operationEnabled:true}:{})});
    peers.set(peer,{pins:[bridge,authority,supervisor],identity,sentinel,sentinelInode:fdPin(sentinel),
      supervisorFd,supervisorInode:supervisorPin?fdPin(supervisorFd):null,supervisorClaimed:false,supervisorSocket:child.stdio[6],
      probe:Buffer.alloc(1),close,get closed(){return closed;},
      exchange(request){
        const queued=tail.then(async()=>{
          inspectMainReceiptBindingPeerFixture(peer);
          const frame=canonical(request);
          if(Buffer.byteLength(frame)>limit)throw fail();
          const result=await next(frame);
          inspectMainReceiptBindingPeerFixture(peer);
          return result;
        });
        tail=queued.catch(()=>{});
        return queued;
      },
    });
    inspectMainReceiptBindingPeerFixture(peer);
    return peer;
  }catch(error){close();throw error;}
}

export async function exchangeMainReceiptBindingPeerFixture(peer,request){
  inspectMainReceiptBindingPeerFixture(peer);
  return peers.get(peer).exchange(request);
}

// One dedicated fixture Unix channel. Its child endpoint is inherited as FD6
// by the supervisor; the Node end uses the launcher-owned descriptor.
export function takeMainReceiptSupervisorChannelFixture(peer){
  inspectMainReceiptBindingPeerFixture(peer);
  const state=peers.get(peer);
  if(state.supervisorClaimed||!state.supervisorSocket)throw fail();
  state.supervisorClaimed=true;
  const assertLive=()=>{
    inspectMainReceiptBindingPeerFixture(peer);
    if(state.supervisorSocket.destroyed||state.supervisorSocket.readableEnded||
       fdPin(state.supervisorFd)!==state.supervisorInode)throw fail();
  };
  let busy=false;
  return Object.freeze({
    assertLive,
    close:state.close,
    async exchange(request){
      if(busy)throw fail();
      busy=true;
      try{
        assertLive();
        const socket=state.supervisorSocket,outgoing=Buffer.from(canonical(request));
        if(outgoing.length>limit)throw fail();
        return await new Promise((resolve,reject)=>{
          let received=Buffer.alloc(0);
          const finish=(error,response)=>{
            clearTimeout(timer);
            socket.off('data',collect);
            socket.off('end',closed);
            socket.off('close',closed);
            if(error)reject(error);else resolve(response);
          };
          const closed=()=>finish(fail());
          const collect=chunk=>{
            try{
              received=Buffer.concat([received,chunk]);
              if(received.length>limit)throw fail();
              const nl=received.indexOf(10);
              if(nl===-1)return;
              if(nl!==received.length-1)throw fail();
              const response=parseStrictJson(received,{maxBytes:limit,maxDepth:4});
              if(canonical(response)!==received.toString('ascii'))throw fail();
              assertLive();
              finish(null,response);
              socket.resume();
            }catch(error){finish(error);}
          };
          const timer=setTimeout(closed,5000);
          socket.on('data',collect);
          socket.once('end',closed);
          socket.once('close',closed);
          socket.write(outgoing,error=>{if(error)finish(error);});
        });
      }catch{state.close();throw fail();}
      finally{busy=false;}
    },
  });
}
