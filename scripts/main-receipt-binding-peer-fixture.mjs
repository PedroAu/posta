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

export async function startMainReceiptBindingPeerFixture(scope){
  if(!campaignRevisionFixtureEnabled())throw fail();
  const profile=capturePlainData(scope,scopeFields);
  if(profile.storeId!=='main'||scopeFields.some(key=>typeof profile[key]!=='string'||
     !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(profile[key])))throw fail();
  const frame=canonical(profile);
  if(launches.has(frame))throw fail();
  launches.add(frame);
  const child=spawn('python3',['-I','-B',source,frame],{stdio:['pipe','pipe','inherit','pipe']});
  let closed=false,pending,received=Buffer.alloc(0),tail=Promise.resolve();
  const close=()=>{
    if(closed)return;
    closed=true;
    pending?.reject(fail());
    pending=undefined;
    child.stdin.end();
    child.stdio[3].destroy();
  };
  child.on('error',close);
  child.on('exit',close);
  child.stdin.on('error',close);
  child.stdout.on('error',close);
  child.stdout.on('end',close);
  child.stdio[3].on('error',close);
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
    if(ready.protocol!=='POSTA_RECEIPT_BINDING_PEER_FIXTURE_V1'||
       Object.keys(ready).length!==4||typeof ready.instance!=='string'||!/^[0-9a-f]{64}$/.test(ready.instance)||
       canonical(ready.scope)!==frame)throw fail();
    const bridge=processPin(child.pid),authority=processPin(ready.authorityPid);
    if(bridge.parent!==process.pid||authority.parent!==bridge.pid)throw fail();
    const sentinel=child.stdio[3]._handle?.fd;
    const peer=Object.freeze({});
    const identity=Object.freeze({instance:ready.instance,authorityPid:authority.pid,scope:profile});
    peers.set(peer,{pins:[bridge,authority],identity,sentinel,sentinelInode:fdPin(sentinel),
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
