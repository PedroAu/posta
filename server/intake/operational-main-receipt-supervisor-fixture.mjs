import {randomBytes} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {capturePlainData} from '../plain-data.mjs';
import {
  inspectMainReceiptBindingPeerFixture, takeMainReceiptSupervisorSessionChannelFixture,
} from '../../scripts/main-receipt-binding-peer-fixture.mjs';
import {inspectMainReceiptCoordinatorForSupervisorFixture} from './operational-main-receipt-possession-fixture.mjs';

export const receiptSupervisorFixtureProtocol='POSTA_MAIN_RECEIPT_FIXTURE_SUPERVISOR_FD6_V2';
export const receiptSupervisorReviewFixtureProtocol='POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_GRANT_FD6_V1';
const reviewTtlMs=5000;
const expectedProfile=Object.freeze({schemaVersion:'0019',possibleKind:'campaign-revision',
  queryOnly:true,snapshotOnly:true,scopeAvailable:false,leaseObserved:true});
const sessions=new WeakMap(), pendingChannels=new WeakMap(), proofs=new WeakMap(), reviewGrants=new WeakMap();
const fail=()=>{throw new Error('Handshake FD6 da fixture 0019 indisponível.');};

function sameRecord(record,expected){
  const fields=Object.keys(expected),value=capturePlainData(record,fields);
  if(Object.keys(value).length!==fields.length||fields.some(field=>value[field]!==expected[field]))fail();
}

export function assertReceiptSupervisorSnapshotFixture(response,request,instance,binding){
  const fields=[...Object.keys(request),'instance','profile','winner'];
  const result=capturePlainData(response,fields);
  const {scope,profile,winner,...header}=result;
  const {scope:expectedScope,...expectedHeader}=request;
  sameRecord(header,{...expectedHeader,instance});
  sameRecord(scope,expectedScope);
  sameRecord(profile,expectedProfile);
  sameRecord(winner,binding);
}

export function createMainReceiptSupervisorSessionFixture(peer){
  const identity=inspectMainReceiptBindingPeerFixture(peer);
  const session=Object.freeze({});
  pendingChannels.set(session,peer);
  try{
    const channel=takeMainReceiptSupervisorSessionChannelFixture(peer,session);
    sessions.set(session,{identity,peer,channel,sessionId:channel.reviewSessionId??randomBytes(16).toString('hex'),spent:false});
    return session;
  }finally{pendingChannels.delete(session);}
}

// The one-shot ticket lives only during session construction.
export function claimMainReceiptSupervisorSessionFixtureChannel(ticket,peer){
  if(pendingChannels.get(ticket)!==peer||!pendingChannels.delete(ticket))fail();
}

function sessionState(session){
  const state=sessions.get(session);
  if(!state||inspectMainReceiptBindingPeerFixture(state.peer)!==state.identity)fail();
  state.channel.assertLive();
  return state;
}

export async function handshakeMainReceiptSupervisorFixture(session,context){
  const state=sessionState(session);
  if(state.spent)fail();
  state.spent=true;
  try{
    const initial=await inspectMainReceiptCoordinatorForSupervisorFixture(context,state.peer);
    if(sessionState(session)!==state)fail();
    const request=Object.freeze({protocol:receiptSupervisorFixtureProtocol,op:'hello',
      challenge:randomBytes(16).toString('hex'),sessionId:state.sessionId,scope:initial.scope});
    const response=await state.channel.exchange(request);
    if(sessionState(session)!==state)fail();
    const observed=await inspectMainReceiptCoordinatorForSupervisorFixture(context,state.peer);
    if(sessionState(session)!==state||observed!==initial)fail();
    assertReceiptSupervisorSnapshotFixture(response,request,state.identity.instance,observed.binding);
    const proof=Object.freeze({});
    proofs.set(proof,{session,context,observed});
    return proof;
  }catch(error){closeMainReceiptSupervisorSessionFixture(session);throw error;}
}

export async function inspectMainReceiptSupervisorProofFixture(proof){
  const active=proofs.get(proof);
  if(!active)fail();
  try{
    const state=sessionState(active.session);
    const fresh=await inspectMainReceiptCoordinatorForSupervisorFixture(active.context,state.peer);
    if(sessionState(active.session)!==state||fresh!==active.observed)fail();
    return Object.freeze({...expectedProfile,scope:fresh.scope,binding:fresh.binding,head:fresh.head});
  }catch(error){closeMainReceiptSupervisorSessionFixture(active.session);throw error;}
}

function reviewGrantStatus(response,request,state,observed){
  const {reviewBootstrap}=state.channel;
  const fields=[...Object.keys(request),'instance','binding','profileSha256','predecessor','seed',
    'grantId','kind','ttlMs','inspectionOnly','scopeAvailable'];
  const value=capturePlainData(response,fields);
  const {scope,binding,predecessor,seed,grantId,...header}=value;
  const {scope:expectedScope,...expectedHeader}=request;
  if(typeof grantId!=='string'||!/^[a-f0-9]{64}$/.test(grantId))fail();
  sameRecord(header,{...expectedHeader,instance:state.identity.instance,profileSha256:reviewBootstrap.profileSha256,
    kind:'campaign-revision',ttlMs:reviewTtlMs,inspectionOnly:true,scopeAvailable:false});
  sameRecord(scope,expectedScope);
  sameRecord(binding,reviewBootstrap.binding);
  sameRecord(binding,observed.binding);
  sameRecord(predecessor,reviewBootstrap.predecessor);
  sameRecord(predecessor,observed.head);
  sameRecord(seed,reviewBootstrap.seed);
  return Object.freeze({grantId,kind:'campaign-revision',inspectionOnly:true,scopeAvailable:false,queryOnly:true,
    scope:observed.scope,binding:observed.binding,head:observed.head,seed:reviewBootstrap.seed});
}

function checkGrantFence(session,state,deadline){
  if(sessionState(session)!==state||performance.now()>=deadline)fail();
}

export async function requestMainReceiptSupervisorReviewGrantFixture(session,context,...extra){
  const state=sessionState(session);
  if(extra.length||state.spent||!state.identity.compoundActivation||!state.channel.reviewBootstrap)fail();
  state.spent=true;
  try{
    const initial=await inspectMainReceiptCoordinatorForSupervisorFixture(context,state.peer);
    if(sessionState(session)!==state)fail();
    sameRecord(initial.head,state.channel.reviewBootstrap.predecessor);
    sameRecord(initial.binding,state.channel.reviewBootstrap.binding);
    const request=Object.freeze({protocol:receiptSupervisorReviewFixtureProtocol,op:'beginReview',
      challenge:randomBytes(16).toString('hex'),sessionId:state.sessionId,scope:initial.scope});
    const deadline=performance.now()+reviewTtlMs;
    const response=await state.channel.exchange(request);
    checkGrantFence(session,state,deadline);
    const inspected=reviewGrantStatus(response,request,state,initial);
    const observed=await inspectMainReceiptCoordinatorForSupervisorFixture(context,state.peer);
    checkGrantFence(session,state,deadline);
    if(observed!==initial)fail();
    const grant=Object.freeze({});
    reviewGrants.set(grant,{session,state,context,observed,inspected,deadline});
    return grant;
  }catch(error){closeMainReceiptSupervisorSessionFixture(session);throw error;}
}

export async function inspectMainReceiptSupervisorReviewGrantFixture(grant){
  const entry=reviewGrants.get(grant);
  if(!entry)fail();
  const {session,state,context,observed,inspected,deadline}=entry;
  try{
    checkGrantFence(session,state,deadline);
    const fresh=await inspectMainReceiptCoordinatorForSupervisorFixture(context,state.peer);
    checkGrantFence(session,state,deadline);
    if(fresh!==observed)fail();
    return inspected;
  }catch(error){
    reviewGrants.delete(grant);
    closeMainReceiptSupervisorSessionFixture(session);
    throw error;
  }
}

export function closeMainReceiptSupervisorSessionFixture(session){
  const state=sessions.get(session);
  if(!state)return;
  sessions.delete(session);
  state.channel.close();
}
