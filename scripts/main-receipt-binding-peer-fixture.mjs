import {spawn} from 'node:child_process';
import {constants,fstatSync,readFileSync,readSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {campaignRevisionFixtureEnabled} from '../server/intake/operational-campaign-revision-fixture.mjs';
import {parseStrictJson} from '../server/intake/strict-json.mjs';
import {capturePlainData} from '../server/plain-data.mjs';
import {
  claimMainReceiptSupervisorSessionFixtureChannel, receiptSupervisorReviewFixtureProtocol, receiptSupervisorReviewWriteFixtureProtocol,
  receiptSupervisorApprovalWriteFixtureProtocol, receiptSupervisorReviewApprovalFixtureProtocol,
  receiptSupervisorApprovalInspectionFixtureProtocol,
  receiptSupervisorApprovalContinuationFixtureProtocol,
} from '../server/intake/operational-main-receipt-supervisor-fixture.mjs';

const peers=new WeakMap();
// A scope is launched once per fixture harness. This tracks launch policy,
// not elections, and is deliberately retained after loss of the authority.
const launches=new Set();
const scopeFields=['installationId','storeId','generationId','epochId'];
const seedFields=['operationId','authorityId','action','requestDigest'];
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

export const readOnlyReceiptLeaseProfile='POSTA_CLOSED_E2_CUSTODY_RO_V1';

function captureSupervisorPin(pin,compound){
  if(pin===undefined)return undefined;
  const input=capturePlainData(pin,['activationDirectoryFd','leaseFd','profileSha256','leaseProfile']);
  const readOnly=Object.hasOwn(input,'leaseProfile');
  if(readOnly&&(!compound||input.leaseProfile!==readOnlyReceiptLeaseProfile))throw fail();
  const {activationDirectoryFd,leaseFd,profileSha256}=input;
  if(!Number.isSafeInteger(activationDirectoryFd)||activationDirectoryFd<3||
     !Number.isSafeInteger(leaseFd)||leaseFd<3||leaseFd===activationDirectoryFd||
     typeof profileSha256!=='string'||!/^[0-9a-f]{64}$/.test(profileSha256))throw fail();
  const directory=fstatSync(activationDirectoryFd,{bigint:true}),lease=fstatSync(leaseFd,{bigint:true});
  if(!directory.isDirectory()||(directory.mode&0o7777n)!==0o700n||!lease.isFile()||
     directory.uid!==BigInt(process.getuid())||directory.gid!==BigInt(process.getgid()))throw fail();
  const activationDirectory=Object.fromEntries(['dev','ino','mode','uid','gid','nlink'].map(key=>[key,String(directory[key])]));
  return {activationDirectoryFd,profileSha256,activationDirectory,leaseSlot:leaseFd,
    ...(readOnly?{leaseProfile:readOnlyReceiptLeaseProfile}:{})};
}

export async function startMainReceiptBindingPeerFixture(scope,supervisorInput){
  return startFixturePeer(scope,supervisorInput);
}

export async function startMainReceiptOperationAuthorityFixture(scope,bootstrapFd){
  if(!Number.isSafeInteger(bootstrapFd)||bootstrapFd<3)throw fail();
  return startFixturePeer(scope,undefined,bootstrapFd);
}

export async function startMainReceiptCompoundBindingPeerFixture(permit,bootstrapFd){
  if(!campaignRevisionFixtureEnabled()||!Number.isSafeInteger(bootstrapFd)||bootstrapFd<3)throw fail();
  const {claimCompoundReceiptPeerLaunchFixture}=await import('./main-checkpoint-receipt-fixture-activation.mjs');
  const launch=claimCompoundReceiptPeerLaunchFixture(permit);
  const {peer,complete}=await startFixturePeer(launch.scope,launch.supervisorPin,bootstrapFd,launch.expected);
  try{launch.installed(peer,complete);return peer;}
  catch(error){closeMainReceiptBindingPeerFixture(peer);throw error;}
}

async function startFixturePeer(scope,supervisorInput,operationBootstrapFd,compound){
  if(!campaignRevisionFixtureEnabled())throw fail();
  const profile=capturePlainData(scope,scopeFields);
  if(profile.storeId!=='main'||scopeFields.some(key=>typeof profile[key]!=='string'||
     !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(profile[key])))throw fail();
  const frame=canonical(profile),supervisorPin=captureSupervisorPin(supervisorInput,compound);
  if(launches.has(frame))throw fail();
  launches.add(frame);
  const stdio=['pipe','pipe','inherit','pipe','ignore','ignore','ignore'];
  const args=['-I','-B',source,frame];
  if(supervisorPin){
    const {activationDirectoryFd,...pin}=supervisorPin;
    stdio[6]='pipe';
    stdio[7]=activationDirectoryFd;
    args.push(canonical(pin));
    if(compound){
      stdio[8]=operationBootstrapFd;
      stdio[9]='pipe';
      const witnessed=compound.confirmationFd!==undefined;
      if(witnessed){
        if(!compound.prepareApproval||pin.leaseProfile!==readOnlyReceiptLeaseProfile)throw fail();
        stdio[10]=compound.confirmationFd;
      }
      const launchFlag=witnessed?'--compound-review-approval-recovery-bootstrap':
        compound.prepareApproval?'--compound-review-approval-bootstrap':
        compound.writeAction==='approve'?'--compound-approval-write-bootstrap':
        compound.writeAction==='review'?'--compound-review-write-bootstrap':'--compound-bootstrap';
      args.push(launchFlag);
    }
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
    child.stdio[9]?.destroy();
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
  child.stdio[9]?.on('error',close);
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
    const operationEnabled=operationBootstrapFd!==undefined&&!compound;
    const reviewWrite=compound?.writeAction==='review';
    const approvalWrite=compound?.writeAction==='approve';
    const reviewApproval=compound?.prepareApproval===true;
    if(ready.protocol!=='POSTA_RECEIPT_BINDING_PEER_FIXTURE_V1'||
       Object.keys(ready).length!==(reviewApproval?11:reviewWrite||approvalWrite?10:compound?9:operationEnabled?7:6)||
       ready.compoundReviewWrite!==(reviewWrite?true:undefined)||ready.compoundApprovalWrite!==(approvalWrite?true:undefined)||
       ready.operationEnabled!==(operationEnabled?true:undefined)||ready.supervisorEnabled!==Boolean(supervisorPin)||
       (compound&&(ready.instance!==compound.instance||canonical(ready.compound)!==canonical(compound.profile)))||
       typeof ready.instance!=='string'||!/^[0-9a-f]{64}$/.test(ready.instance)||
       canonical(ready.scope)!==frame)throw fail();
    let reviewBootstrap,reviewSessionId;
    if(compound){
      const fields=approvalWrite?[...seedFields,'revision']:seedFields;
      const seed=capturePlainData(ready.compoundSeed,fields);
      if(Object.keys(seed).length!==fields.length||seed.action!==(approvalWrite?'approve':'review')||
         (approvalWrite&&(typeof seed.revision!=='string'||!/^[A-Za-z0-9._:-]{1,128}$/.test(seed.revision)))||
         typeof ready.compoundSessionId!=='string'||!/^[a-f0-9]{32}$/.test(ready.compoundSessionId)||
         typeof seed.operationId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(seed.operationId)||
         [seed.authorityId,seed.requestDigest].some(value=>typeof value!=='string'||!/^[a-f0-9]{64}$/.test(value)))throw fail();
      const approvalIntent=reviewApproval?capturePlainData(ready.approvalIntent,
        ['tenant','actor','campaign','action','operationId','parentReviewOperationId']):undefined;
      if(reviewApproval&&(Object.keys(approvalIntent).length!==6||approvalIntent.action!=='approve'||
         approvalIntent.parentReviewOperationId!==seed.operationId||approvalIntent.operationId===seed.operationId))throw fail();
      reviewBootstrap=Object.freeze({...compound.profile,seed:Object.freeze(seed),
        ...(reviewApproval?{approvalIntent:Object.freeze(approvalIntent)}:{})});
      reviewSessionId=ready.compoundSessionId;
    }
    const bridge=processPin(child.pid),authority=processPin(ready.authorityPid),supervisor=processPin(ready.supervisorPid);
    if(bridge.parent!==process.pid||authority.parent!==bridge.pid||supervisor.parent!==bridge.pid||
       authority.pid===supervisor.pid)throw fail();
    const sentinel=child.stdio[3]._handle?.fd,supervisorFd=child.stdio[6]?._handle?.fd;
    const peer=Object.freeze({});
    const identity=Object.freeze({instance:ready.instance,authorityPid:authority.pid,scope:profile,
      ...(operationEnabled?{operationEnabled:true}:{}),...(compound?{compoundActivation:true}:{}),
      ...(reviewWrite?{compoundReviewWrite:true}:{}),...(approvalWrite?{compoundApprovalWrite:true}:{}),
      ...(reviewApproval?{compoundReviewApproval:true}:{})});
    peers.set(peer,{pins:[bridge,authority,supervisor],identity,sentinel,sentinelInode:fdPin(sentinel),
      reviewBootstrap,reviewSessionId,supervisorFd,supervisorInode:supervisorPin?fdPin(supervisorFd):null,supervisorClaimed:false,supervisorSocket:child.stdio[6],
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
    if(!compound)return peer;
    const signal=child.stdio[9],fd=signal._handle?.fd,signalInode=fdPin(fd);
    let used=false;
    async function complete(){
      if(used)throw fail();
      used=true;
      try{
        inspectMainReceiptBindingPeerFixture(peer);
        if(fdPin(fd)!==signalInode)throw fail();
        const frame={protocol:'POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_COMPLETE_V1',
          instance:compound.instance,bindingSha256:compound.profile.binding.bindingSha256};
        await new Promise((resolve,reject)=>{
          let response=Buffer.alloc(0),ended=false;
          const stop=error=>{
            clearTimeout(timer);
            signal.off('data',collect);
            signal.off('end',finish);
            signal.off('close',closedSignal);
            if(error)reject(error);else resolve();
          };
          const collect=chunk=>{
            response=Buffer.concat([response,chunk]);
            if(response.length>limit)stop(fail());
          };
          const finish=()=>{
            ended=true;
            stop(response.equals(Buffer.from(canonical({...frame,accepted:true})))?null:fail());
          };
          const closedSignal=()=>{if(!ended)stop(fail());};
          const timer=setTimeout(()=>stop(fail()),5000);
          signal.on('data',collect);
          signal.once('end',finish);
          signal.once('close',closedSignal);
          signal.end(canonical(frame),error=>{if(error)stop(error);});
        });
        inspectMainReceiptBindingPeerFixture(peer);
      }catch(error){close();throw error;}
    }
    return {peer,complete};
  }catch(error){close();throw error;}
}

export async function exchangeMainReceiptBindingPeerFixture(peer,request){
  inspectMainReceiptBindingPeerFixture(peer);
  return peers.get(peer).exchange(request);
}

// One dedicated fixture Unix channel. Its child endpoint is inherited as FD6
// by the supervisor; the Node end uses the launcher-owned descriptor.
export function takeMainReceiptSupervisorChannelFixture(peer){
  return takeSupervisorChannel(peer,false);
}

export function takeMainReceiptSupervisorSessionChannelFixture(peer,ticket){
  claimMainReceiptSupervisorSessionFixtureChannel(ticket,peer);
  return takeSupervisorChannel(peer,true);
}

function takeSupervisorChannel(peer,branded){
  inspectMainReceiptBindingPeerFixture(peer);
  const state=peers.get(peer);
  if(state.supervisorClaimed||!state.supervisorSocket)throw fail();
  state.supervisorClaimed=true;
  const assertLive=()=>{
    const identity=inspectMainReceiptBindingPeerFixture(peer);
    if(state.supervisorSocket.destroyed||state.supervisorSocket.readableEnded||
       fdPin(state.supervisorFd)!==state.supervisorInode)throw fail();
    return identity;
  };
  let busy=false;
  return Object.freeze({
    assertLive,
    close:state.close,
    ...(branded&&state.reviewBootstrap?{reviewBootstrap:state.reviewBootstrap,reviewSessionId:state.reviewSessionId}:{}),
    async exchange(request){
      if(busy)throw fail();
      busy=true;
      try{
        assertLive();
        const socket=state.supervisorSocket,outgoing=Buffer.from(canonical(capturePlainData(request)));
        const frame=parseStrictJson(outgoing,{maxBytes:limit,maxDepth:4});
        const inspection=frame?.op==='beginReview'||frame?.protocol===receiptSupervisorReviewFixtureProtocol;
        const review=['beginReviewWrite','confirmCommittedReview','observeCommittedReview'].includes(frame?.op)||
          frame?.protocol===receiptSupervisorReviewWriteFixtureProtocol;
        const approval=['beginApprovalWrite','confirmCommittedApproval','observeCommittedApproval'].includes(frame?.op)||
          frame?.protocol===receiptSupervisorApprovalWriteFixtureProtocol;
        const reviewApproval=frame?.protocol===receiptSupervisorReviewApprovalFixtureProtocol;
        const approvalInspection=frame?.protocol===receiptSupervisorApprovalInspectionFixtureProtocol;
        const continuation=frame?.protocol===receiptSupervisorApprovalContinuationFixtureProtocol;
        if(['reserveReview','observeReview','confirmReview','observePreparedApproval','armApproval',
          'confirmApproval','observeApproval'].includes(frame?.op))throw fail();
        if(continuation||frame?.op==='beginPreparedApprovalWrite'){
          if(!continuation||!['beginPreparedApprovalWrite','confirmCommittedApproval','observeCommittedApproval'].includes(frame?.op)||
             !branded||state.identity.compoundReviewApproval!==true||frame.sessionId!==state.reviewSessionId)throw fail();
        }
        if(approvalInspection||frame?.op==='beginPreparedApprovalInspection'){
          if(!approvalInspection||frame?.op!=='beginPreparedApprovalInspection'||!branded||
             state.identity.compoundReviewApproval!==true||frame.sessionId!==state.reviewSessionId)throw fail();
        }
        if(reviewApproval||frame?.op==='prepareApproval'){
          if(!reviewApproval||!branded||state.identity.compoundReviewApproval!==true||
             frame.sessionId!==state.reviewSessionId)throw fail();
        }else if(review&&state.identity.compoundReviewApproval===true)throw fail();
        if(!continuation&&(inspection||review||approval)&&(!branded||!state.reviewSessionId||frame.sessionId!==state.reviewSessionId||
           review!==(state.identity.compoundReviewWrite===true)||approval!==(state.identity.compoundApprovalWrite===true)))throw fail();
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
