import {createHash,randomBytes} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {closeSync} from 'node:fs';
import {capturePlainData} from '../plain-data.mjs';
import {
  inspectMainReceiptBindingPeerFixture, takeMainReceiptSupervisorSessionChannelFixture,
} from '../../scripts/main-receipt-binding-peer-fixture.mjs';
import {
  authorizeMainReceiptCoordinatorIngressFixture, closeMainReceiptCoordinatorFixture, commitMainReceiptCoordinatorFixture,
  inspectMainReceiptCoordinatorForSupervisorFixture,
} from './operational-main-receipt-possession-fixture.mjs';
import {captureOperationalCampaignRevisionFixtureRequest,fixtureCampaignRevisionClock} from './operational-campaign-revision-domain.mjs';
import {campaignRevisionConflicts,campaignRevisionOperationIdValid,campaignRevisionWriteOperation,
  captureCampaignRevisionWritePayload,encodeCampaignRevisionWriteReply} from '../campaign-revision-write-contract.mjs';
import {describeCampaignRevisionReceiptRequest} from '../campaign-revision-receipts.mjs';
import {campaignRevisionInspectOperation,validCampaignRevisionInspectId} from '../campaign-approval-inspection-contract.mjs';
import {runOperationalDomainRequestLoop} from './operational-domain-channel.mjs';
import {consentDomainFailure} from './operational-consent-domain.mjs';
import {campaignRevisionFixtureEnabled} from './operational-campaign-revision-fixture.mjs';

export const receiptSupervisorFixtureProtocol='POSTA_MAIN_RECEIPT_FIXTURE_SUPERVISOR_FD6_V2';
export const receiptSupervisorReviewFixtureProtocol='POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_GRANT_FD6_V1';
export const receiptSupervisorReviewWriteFixtureProtocol='POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_WRITE_GRANT_FD6_V1';
export const receiptSupervisorApprovalWriteFixtureProtocol='POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_WRITE_GRANT_FD6_V1';
export const receiptSupervisorReviewApprovalFixtureProtocol='POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_APPROVAL_PREPARE_FD6_V4';
export const receiptSupervisorApprovalInspectionFixtureProtocol='POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_INSPECTION_GRANT_FD6_V4';
export const receiptSupervisorApprovalContinuationFixtureProtocol='POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_WRITE_GRANT_FD6_V4';
const reviewTtlMs=5000;
const approvalInspectionTtlMs=5000;
const expectedProfile=Object.freeze({schemaVersion:'0019',possibleKind:'campaign-revision',
  queryOnly:true,snapshotOnly:true,scopeAvailable:false,leaseObserved:true});
const sessions=new WeakMap(), pendingChannels=new WeakMap(), proofs=new WeakMap();
const reviewGrants=new WeakMap(), reviewWriteGrants=new WeakMap(), approvalWriteGrants=new WeakMap();
const approvalInspectionGrants=new WeakMap();
const approvalContinuationGrants=new WeakMap(),committedContinuations=new WeakMap();
const commitTickets=new WeakMap(), committedReviews=new WeakMap();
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
  // This private channel is bound to the peer at session creation. Check
  // the identity from its live process and FD inspection in the same pass.
  if(!state||state.channel.assertLive()!==state.identity)fail();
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

function reviewGrantStatus(response,request,state,observed,write){
  const {reviewBootstrap}=state.channel;
  const fields=[...Object.keys(request),'instance','binding','profileSha256','predecessor','seed',
    'grantId','kind','ttlMs','inspectionOnly','scopeAvailable',...(write?['fixtureWriteOnly','wallUnixNs']:[])];
  const value=capturePlainData(response,fields);
  const {scope,binding,predecessor,seed,grantId,wallUnixNs,...header}=value;
  const {scope:expectedScope,...expectedHeader}=request;
  if(typeof grantId!=='string'||!/^[a-f0-9]{64}$/.test(grantId)||
     (write&&(typeof wallUnixNs!=='string'||!/^[1-9][0-9]{14,18}$/.test(wallUnixNs))))fail();
  const privilege=write?{inspectionOnly:false,fixtureWriteOnly:true}:{inspectionOnly:true};
  sameRecord(header,{...expectedHeader,instance:state.identity.instance,profileSha256:reviewBootstrap.profileSha256,
    kind:'campaign-revision',ttlMs:reviewTtlMs,scopeAvailable:false,...privilege});
  sameRecord(scope,expectedScope);
  sameRecord(binding,reviewBootstrap.binding);
  sameRecord(binding,observed.binding);
  sameRecord(predecessor,reviewBootstrap.predecessor);
  sameRecord(predecessor,observed.head);
  sameRecord(seed,reviewBootstrap.seed);
  const inspected=Object.freeze({grantId,kind:'campaign-revision',scopeAvailable:false,queryOnly:true,...privilege,
    scope:observed.scope,binding:observed.binding,head:observed.head,seed:reviewBootstrap.seed});
  return {inspected,wall:write?BigInt(wallUnixNs):null};
}

function checkGrantFence(session,state,deadline){
  if(sessionState(session)!==state||performance.now()>=deadline)fail();
}

export async function requestMainReceiptSupervisorReviewGrantFixture(session,context,...extra){
  if(extra.length)fail();
  return requestReviewGrant(session,context,undefined);
}

export async function requestMainReceiptSupervisorReviewWriteGrantFixture(session,context,...extra){
  if(extra.length)fail();
  return requestReviewGrant(session,context,'review');
}

export async function requestMainReceiptSupervisorApprovalWriteGrantFixture(session,context,...extra){
  if(extra.length)fail();
  return requestReviewGrant(session,context,'approve');
}

async function requestReviewGrant(session,context,action){
  const state=sessionState(session);
  const actual=state.identity.compoundApprovalWrite?'approve':state.identity.compoundReviewWrite?'review':undefined;
  if(state.spent||!state.identity.compoundActivation||!state.channel.reviewBootstrap||action!==actual)fail();
  const write=action!==undefined;
  const approval=action==='approve';
  state.spent=true;
  try{
    const initial=await inspectMainReceiptCoordinatorForSupervisorFixture(context,state.peer);
    if(sessionState(session)!==state)fail();
    sameRecord(initial.head,state.channel.reviewBootstrap.predecessor);
    sameRecord(initial.binding,state.channel.reviewBootstrap.binding);
    const protocol=state.identity.compoundReviewApproval?receiptSupervisorReviewApprovalFixtureProtocol:
      approval?receiptSupervisorApprovalWriteFixtureProtocol:
      write?receiptSupervisorReviewWriteFixtureProtocol:receiptSupervisorReviewFixtureProtocol;
    const op=approval?'beginApprovalWrite':write?'beginReviewWrite':'beginReview';
    const request=Object.freeze({protocol,op,challenge:randomBytes(16).toString('hex'),
      sessionId:state.sessionId,scope:initial.scope});
    const deadline=performance.now()+reviewTtlMs;
    const sent=process.hrtime.bigint();
    const response=await state.channel.exchange(request);
    const received=process.hrtime.bigint();
    checkGrantFence(session,state,deadline);
    const {inspected,wall}=reviewGrantStatus(response,request,state,initial,write);
    const observed=await inspectMainReceiptCoordinatorForSupervisorFixture(context,state.peer);
    checkGrantFence(session,state,deadline);
    if(observed!==initial)fail();
    const grant=Object.freeze({});
    const grants=approval?approvalWriteGrants:write?reviewWriteGrants:reviewGrants;
    grants.set(grant,{session,state,context,observed,inspected,deadline,sent,received,wall});
    return grant;
  }catch(error){closeMainReceiptSupervisorSessionFixture(session);throw error;}
}

export async function inspectMainReceiptSupervisorReviewGrantFixture(grant){
  return inspectReviewGrant(grant,reviewGrants);
}

export async function inspectMainReceiptSupervisorReviewWriteGrantFixture(grant){
  return inspectReviewGrant(grant,reviewWriteGrants);
}

export async function inspectMainReceiptSupervisorApprovalWriteGrantFixture(grant){
  return inspectReviewGrant(grant,approvalWriteGrants);
}

async function inspectReviewGrant(grant,grants){
  const entry=grants.get(grant);
  if(!entry)fail();
  const {session,state,context,observed,inspected,deadline}=entry;
  try{
    checkGrantFence(session,state,deadline);
    const fresh=await inspectMainReceiptCoordinatorForSupervisorFixture(context,state.peer);
    checkGrantFence(session,state,deadline);
    if(fresh!==observed)fail();
    return inspected;
  }catch(error){
    grants.delete(grant);
    closeMainReceiptSupervisorSessionFixture(session);
    throw error;
  }
}

function operationRequest(input,action){
  const request=captureOperationalCampaignRevisionFixtureRequest(input);
  const payload=captureCampaignRevisionWritePayload(request.payload);
  if(payload.action!==action)fail();
  return Object.freeze({...request,payload});
}

function clockFromGrant(entry,windowEnd,replay=false){
  if(!replay)checkGrantFence(entry.session,entry.state,entry.deadline);
  const now=process.hrtime.bigint();
  if(now<entry.received||entry.received<entry.sent||entry.wall===null)fail();
  const bounds={lower:entry.wall+now-entry.received,upper:entry.wall+now-entry.sent};
  const clock=fixtureCampaignRevisionClock(bounds,windowEnd);
  if(entry.inspected.seed.action==='review'&&windowEnd!==null&&clock.sessionNow>=Date.parse(windowEnd))fail();
  return clock;
}

export function claimMainReceiptWriteCommitTicketFixture(ticket,context){
  const entry=commitTickets.get(ticket);
  if(!entry||entry.context!==context||!commitTickets.delete(ticket))fail();
  return {
    seed:entry.inspected.seed,
    guard:()=>checkGrantFence(entry.session,entry.state,entry.deadline),
    clock:(windowEnd,replay)=>clockFromGrant(entry,windowEnd,replay),
  };
}

function proofDigest(entry,snapshot){
  return createHash('sha256').update(JSON.stringify([
    entry.inspected.seed.action==='approve'?'POSTA_MAIN_RECEIPT_FIXTURE_COMMITTED_APPROVAL_PROOF_V1':
      'POSTA_MAIN_RECEIPT_FIXTURE_COMMITTED_REVIEW_PROOF_V1',entry.state.identity.instance,
    entry.state.sessionId,entry.inspected.grantId,entry.observed.scope,entry.observed.binding,entry.inspected.seed,
    entry.observed.head,snapshot.head,snapshot.receipt,...(snapshot.projection?[snapshot.projection]:[]),
  ])).digest('hex');
}

function committedReviewUnavailable(cause){
  return Object.assign(new Error('Confirmação da revisão da fixture 0019 indeterminada.',{cause}),
    {status:503,indeterminate:true});
}

async function exchangeCommittedReview(entry,committed,observe,cookie){
  const {state,session}=entry;
  if(sessionState(session)!==state)fail();
  const current=committed.reprove(observe,undefined,cookie);
  const digest=proofDigest(entry,current);
  if(digest!==proofDigest(entry,committed.snapshot))fail();
  const approval=entry.inspected.seed.action==='approve';
  const reviewApproval=state.identity.compoundReviewApproval===true;
  const protocol=reviewApproval?receiptSupervisorReviewApprovalFixtureProtocol:
    approval?receiptSupervisorApprovalWriteFixtureProtocol:receiptSupervisorReviewWriteFixtureProtocol;
  const op=approval?(observe?'observeCommittedApproval':'confirmCommittedApproval'):
    (observe?'observeCommittedReview':'confirmCommittedReview');
  const request=Object.freeze({protocol,op,grantId:entry.inspected.grantId,
    sessionId:state.sessionId,challenge:randomBytes(16).toString('hex'),scope:entry.observed.scope,
    successor:current.head,proofDigest:digest,...(reviewApproval&&!observe?{receipt:current.projection}:{})});
  const response=await state.channel.exchange(request);
  if(sessionState(session)!==state)fail();
  const expected={...request,state:'CONFIRMED',transport:'RESPONSE_RECEIVED',simulatorOnly:true,sqliteCommitVerified:false};
  const {scope,successor,receipt,...header}=capturePlainData(response,Object.keys(expected));
  const {scope:expectedScope,successor:expectedSuccessor,receipt:expectedReceipt,...expectedHeader}=expected;
  sameRecord(header,expectedHeader);
  sameRecord(scope,expectedScope);
  sameRecord(successor,expectedSuccessor);
  if(expectedReceipt)sameRecord(receipt,expectedReceipt);
  const audited=committed.reprove(observe,undefined,cookie);
  if(proofDigest(entry,audited)!==digest||sessionState(session)!==state)fail();
  return Object.freeze({locallyCommitted:true,authorityConfirmed:true,simulatorOnly:true,sqliteCommitVerified:false,
    scopeAvailable:false,admission:false,ack:false,send:false,replay:observe,head:audited.head,result:audited.receipt});
}

export async function executeMainReceiptSupervisorReviewWriteFixture(grant,context,pinFd,input){
  return executeWriteGrant(grant,context,pinFd,input,reviewWriteGrants);
}

export async function executeMainReceiptSupervisorApprovalWriteFixture(grant,context,pinFd,input){
  return executeWriteGrant(grant,context,pinFd,input,approvalWriteGrants);
}

async function executeWriteGrant(grant,context,pinFd,input,grants,ownsPin=false){
  const entry=grants.get(grant);
  if(!entry||entry.context!==context||!grants.delete(grant))fail();
  const {state,session,deadline,observed}=entry;
  const ticket=Object.freeze({});
  let committed,delegated=false;
  try{
    checkGrantFence(session,state,deadline);
    const {seed}=entry.inspected;
    const request=operationRequest(input,seed.action);
    if(request.operationId!==seed.operationId||(seed.action==='approve'&&request.payload.revision!==seed.revision))fail();
    const fresh=await inspectMainReceiptCoordinatorForSupervisorFixture(context,state.peer);
    checkGrantFence(session,state,deadline);
    if(fresh!==observed)fail();
    commitTickets.set(ticket,entry);
    delegated=true;
    committed=commitMainReceiptCoordinatorFixture(context,ticket,pinFd,request);
    state.closeCommit=committed.close;
    const result=await exchangeCommittedReview(entry,committed,false);
    committedReviews.set(grant,{entry,committed,request,busy:false});
    return result;
  }catch(error){
    closeMainReceiptSupervisorSessionFixture(session);
    if(committed&&!error.indeterminate)throw committedReviewUnavailable(error);
    throw error;
  }finally{
    commitTickets.delete(ticket);
    if(ownsPin&&!delegated)closeSync(pinFd);
  }
}

export async function replayMainReceiptSupervisorCommittedReviewFixture(grant,input){
  return replayCommitted(grant,input,'review');
}

export async function replayMainReceiptSupervisorCommittedApprovalFixture(grant,input){
  return replayCommitted(grant,input,'approve');
}

export async function prepareMainReceiptSupervisorApprovalFixture(grant,...extra){
  if(extra.length)fail();
  return prepareReceiptApproval(grant);
}

async function prepareReceiptApproval(grant,cookie){
  const active=committedReviews.get(grant);
  if(!active||active.busy||active.prepareSpent||!active.entry.state.identity.compoundReviewApproval)fail();
  active.prepareSpent=true;
  active.busy=true;
  const {entry,committed}=active,{session,state}=entry;
  let dispatched=false;
  try{
    if(sessionState(session)!==state)fail();
    const current=committed.reprove(true,undefined,cookie),digest=proofDigest(entry,current);
    if(digest!==proofDigest(entry,committed.snapshot))fail();
    const intent=state.channel.reviewBootstrap.approvalIntent;
    const {tenant,actor,campaign,revision}=current.projection;
    sameRecord({tenant,actor,campaign},{tenant:intent.tenant,actor:intent.actor,campaign:intent.campaign});
    const {installationId,storeId}=entry.observed.scope;
    const identity=describeCampaignRevisionReceiptRequest({installationId,storeId,tenant,actor,campaign,
      operationId:intent.operationId,payload:{action:'approve',revision}});
    const request=Object.freeze({protocol:receiptSupervisorReviewApprovalFixtureProtocol,op:'prepareApproval',
      scope:entry.observed.scope,sessionId:state.sessionId,grantId:entry.inspected.grantId,
      challenge:randomBytes(16).toString('hex'),successor:current.head,proofDigest:digest});
    dispatched=true;
    const response=await state.channel.exchange(request);
    const tags={state:'PREPARED',transport:'RESPONSE_RECEIVED',simulatorOnly:true,sqliteCommitVerified:false,
      scopeAvailable:false};
    const {scope,successor,seed,...header}=capturePlainData(response,[...Object.keys(request),...Object.keys(tags),'seed']);
    const {scope:expectedScope,successor:expectedSuccessor,...expectedHeader}=request;
    sameRecord(header,{...expectedHeader,...tags});
    sameRecord(scope,expectedScope);
    sameRecord(successor,expectedSuccessor);
    const expectedSeed=Object.freeze({...identity,operationId:intent.operationId,revision});
    sameRecord(seed,expectedSeed);
    const audited=committed.reprove(true,undefined,cookie);
    if(proofDigest(entry,audited)!==digest||sessionState(session)!==state)fail();
    active.prepared=Object.freeze({seed:expectedSeed,head:audited.head,parentProofDigest:digest});
    return Object.freeze({...tags,head:audited.head,seed:expectedSeed});
  }catch(error){
    closeMainReceiptSupervisorSessionFixture(session);
    if(dispatched)throw Object.assign(new Error('Preparo da aprovação da fixture 0019 indeterminado.',{cause:error}),
      {status:503,indeterminate:true});
    throw error;
  }finally{active.busy=false;}
}

function reprovePreparedApproval(active,sampleSessionClock,cookie){
  const {entry,committed,prepared}=active,{session,state}=entry;
  if(sessionState(session)!==state)fail();
  const audited=committed.reprove(true,sampleSessionClock,cookie);
  sameRecord(audited.head,prepared.head);
  if(proofDigest(entry,audited)!==prepared.parentProofDigest||sessionState(session)!==state)fail();
}

export async function requestMainReceiptSupervisorApprovalInspectionGrantFixture(reviewGrant,...extra){
  if(extra.length)fail();
  return requestPreparedApprovalGrant(reviewGrant,false);
}

export async function requestMainReceiptSupervisorPreparedApprovalWriteGrantFixture(reviewGrant,...extra){
  if(extra.length)fail();
  return requestPreparedApprovalGrant(reviewGrant,true);
}

async function requestPreparedApprovalGrant(reviewGrant,write,cookie){
  const active=committedReviews.get(reviewGrant);
  if(!active?.prepared||active.busy||active.approvalGrantSpent)fail();
  active.approvalGrantSpent=true;
  active.busy=true;
  const {entry,prepared}=active,{session,state}=entry;
  try{
    reprovePreparedApproval(active,undefined,cookie);
    const challenge=randomBytes(16).toString('hex');
    const protocol=write?receiptSupervisorApprovalContinuationFixtureProtocol:receiptSupervisorApprovalInspectionFixtureProtocol;
    const op=write?'beginPreparedApprovalWrite':'beginPreparedApprovalInspection';
    const request=Object.freeze({protocol,op,scope:entry.observed.scope,sessionId:state.sessionId,
      parentGrantId:entry.inspected.grantId,predecessor:prepared.head,parentProofDigest:prepared.parentProofDigest,challenge});
    const deadline=performance.now()+approvalInspectionTtlMs;
    const sent=process.hrtime.bigint();
    const reply=await state.channel.exchange(request);
    const received=process.hrtime.bigint();
    checkGrantFence(session,state,deadline);
    const tags={state:'PREPARED',successor:null,scopeAvailable:false,transport:'RESPONSE_RECEIVED',
      simulatorOnly:true,sqliteCommitVerified:false,inspectionOnly:!write,fixtureWriteOnly:write,
      kind:'campaign-revision',ttlMs:approvalInspectionTtlMs,instance:state.identity.instance};
    const {scope,predecessor,binding,seed,grantId,wallUnixNs,...header}=capturePlainData(reply,
      [...Object.keys(request),...Object.keys(tags),'binding','seed','grantId','wallUnixNs']);
    const {scope:expectedScope,predecessor:expectedHead,...expectedHeader}=request;
    if(typeof grantId!=='string'||!/^[0-9a-f]{64}$/.test(grantId)||grantId===request.parentGrantId||
       typeof wallUnixNs!=='string'||!/^[1-9][0-9]{14,18}$/.test(wallUnixNs)||received<sent)fail();
    sameRecord(header,{...expectedHeader,...tags});
    sameRecord(scope,expectedScope);
    sameRecord(predecessor,expectedHead);
    sameRecord(binding,entry.observed.binding);
    sameRecord(seed,prepared.seed);
    const inspected=Object.freeze({grantId,parentGrantId:request.parentGrantId,scope:expectedScope,head:expectedHead,
      binding:entry.observed.binding,seed:prepared.seed,kind:tags.kind,ttlMs:tags.ttlMs,queryOnly:true,
      inspectionOnly:!write,fixtureWriteOnly:write,scopeAvailable:false});
    const evidence={active,session,state,deadline,sent,received,wall:BigInt(wallUnixNs),inspected};
    reprovePreparedApproval(active,()=>clockFromGrant(evidence,null).sessionNow,cookie);
    checkGrantFence(session,state,deadline);
    const grant=Object.freeze({});
    const grants=write?approvalContinuationGrants:approvalInspectionGrants;
    grants.set(grant,evidence);
    return grant;
  }catch(error){
    closeMainReceiptSupervisorSessionFixture(session);
    throw Object.assign(new Error('Grant da aprovação da fixture 0019 indisponível.',{cause:error}),{status:503});
  }finally{active.busy=false;}
}

export async function inspectMainReceiptSupervisorApprovalInspectionGrantFixture(grant,...extra){
  if(extra.length)fail();
  return inspectPreparedApprovalGrant(grant,approvalInspectionGrants);
}

export async function inspectMainReceiptSupervisorPreparedApprovalWriteGrantFixture(grant,...extra){
  if(extra.length)fail();
  return inspectPreparedApprovalGrant(grant,approvalContinuationGrants);
}

function inspectPreparedApprovalGrant(grant,grants){
  const item=grants.get(grant);
  if(!item)fail();
  const {active,session,state,deadline,inspected}=item;
  if(active.busy)fail();
  try{
    reprovePreparedApproval(active,()=>clockFromGrant(item,null).sessionNow);
    checkGrantFence(session,state,deadline);
    return inspected;
  }catch(error){
    grants.delete(grant);
    closeMainReceiptSupervisorSessionFixture(session);
    throw error;
  }
}

function unavailableApprovalContinuation(cause){
  return Object.assign(new Error('Confirmação da aprovação V4 da fixture 0019 indeterminada.',{cause}),
    {status:503,indeterminate:true});
}

async function exchangeApprovalContinuation(item,committed,replay,cookie){
  const {active,session,state,inspected}=item,{prepared}=active;
  if(sessionState(session)!==state)fail();
  const sample=()=>clockFromGrant(item,null,true).sessionNow;
  const snapshot=committed.reprove(replay,sample,cookie);
  const digest=value=>createHash('sha256').update(JSON.stringify(['POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_WRITE_PROOF_V4',
    state.identity.instance,state.sessionId,inspected.grantId,inspected.parentGrantId,inspected.scope,
    inspected.binding,prepared.parentProofDigest,inspected.seed,inspected.head,value.head,value.projection,value.receipt])).digest('hex');
  const proof=digest(snapshot);
  if(proof!==digest(committed.snapshot))fail();
  const request=Object.freeze({protocol:receiptSupervisorApprovalContinuationFixtureProtocol,
    op:replay?'observeCommittedApproval':'confirmCommittedApproval',challenge:randomBytes(16).toString('hex'),
    sessionId:state.sessionId,scope:inspected.scope,grantId:inspected.grantId,parentGrantId:inspected.parentGrantId,
    predecessor:inspected.head,successor:snapshot.head,proofDigest:proof,receipt:snapshot.projection});
  const reply=await state.channel.exchange(request);
  const tags={state:'CONFIRMED',scopeAvailable:false,transport:'RESPONSE_RECEIVED',simulatorOnly:true,sqliteCommitVerified:false};
  const {scope,predecessor,successor,receipt,...header}=capturePlainData(reply,[...Object.keys(request),...Object.keys(tags)]);
  const {scope:expectedScope,predecessor:expectedPredecessor,successor:expectedSuccessor,receipt:expectedReceipt,...expected}=request;
  sameRecord(header,{...expected,...tags});
  sameRecord(scope,expectedScope);
  sameRecord(predecessor,expectedPredecessor);
  sameRecord(successor,expectedSuccessor);
  sameRecord(receipt,expectedReceipt);
  const audited=committed.reprove(replay,sample,cookie);
  if(digest(audited)!==proof||sessionState(session)!==state)fail();
  return Object.freeze({locallyCommitted:true,authorityConfirmed:true,simulatorOnly:true,sqliteCommitVerified:false,
    scopeAvailable:false,admission:false,ack:false,send:false,replay,head:audited.head,result:audited.receipt});
}

export async function executeMainReceiptSupervisorPreparedApprovalWriteFixture(grant,...extra){
  if(extra.length)fail();
  return executePreparedApproval(grant);
}

async function executePreparedApproval(grant,cookie){
  const item=approvalContinuationGrants.get(grant);
  if(!item||item.active.busy||!approvalContinuationGrants.delete(grant))fail();
  const {active,session,state,deadline,inspected}=item;
  active.busy=true;
  let committed;
  try{
    const clock=(windowEnd,replay)=>clockFromGrant(item,windowEnd,replay);
    const guard=()=>checkGrantFence(session,state,deadline);
    guard();
    committed=active.committed.approve(state.channel.reviewBootstrap.approvalIntent,inspected.seed,inspected.head,guard,clock,cookie);
    const result=await exchangeApprovalContinuation(item,committed,false);
    committedContinuations.set(grant,{item,committed});
    return result;
  }catch(error){
    closeMainReceiptSupervisorSessionFixture(session);
    if(committed&&!error.indeterminate)throw unavailableApprovalContinuation(error);
    throw error;
  }finally{active.busy=false;}
}

export async function replayMainReceiptSupervisorPreparedApprovalWriteFixture(grant,...extra){
  if(extra.length)fail();
  return replayPreparedApproval(grant);
}

async function replayPreparedApproval(grant,cookie){
  const replay=committedContinuations.get(grant);
  if(!replay||replay.item.active.busy)fail();
  const {item,committed}=replay,{active,session}=item;
  active.busy=true;
  try{return await exchangeApprovalContinuation(item,committed,true,cookie);}
  catch(error){
    committedContinuations.delete(grant);
    closeMainReceiptSupervisorSessionFixture(session);
    throw unavailableApprovalContinuation(error);
  }finally{active.busy=false;}
}

async function replayCommitted(grant,input,action,cookie){
  const active=committedReviews.get(grant);
  if(!active||active.busy||active.entry.inspected.seed.action!==action)fail();
  const {entry,committed,request}=active;
  const {payload,session,...header}=operationRequest(input,action);
  const {payload:expectedPayload,session:expectedSession,...expectedHeader}=request;
  sameRecord(header,expectedHeader);
  sameRecord(payload,expectedPayload);
  if(cookie===undefined?session!==expectedSession:session!==cookie)fail();
  active.busy=true;
  try{return await exchangeCommittedReview(entry,committed,true,cookie);}
  catch(error){
    committedReviews.delete(grant);
    closeMainReceiptSupervisorSessionFixture(entry.session);
    throw committedReviewUnavailable(error);
  }finally{active.busy=false;}
}

function captureReceiptIngressRequest(request){
  try{
    const {operation,operationId,session,payload}=capturePlainData(request,['operation','operationId','session','payload']);
    if(!campaignRevisionOperationIdValid(operationId)||typeof session!=='string'||Buffer.byteLength(session)>4096)fail();
    if(operation===campaignRevisionWriteOperation){
      const {campaign,request:body}=capturePlainData(payload,['campaign','request']);
      if(!validCampaignRevisionInspectId(campaign))fail();
      return {operationId,session,campaign,payload:captureCampaignRevisionWritePayload(body)};
    }
    if(operation===campaignRevisionInspectOperation){
      const {campaign,revision}=capturePlainData(payload,['campaign','revision']);
      if(!validCampaignRevisionInspectId(campaign)||!validCampaignRevisionInspectId(revision))fail();
      return {operationId,session,campaign,revision};
    }
    fail();
  }catch{throw consentDomainFailure(400);}
}

// This lane owns the protected pin and starts no automatic domain work.
export async function runMainReceiptCampaignIngressFixture(channel,supervisor,context,reviewPinFd){
  if(!campaignRevisionFixtureEnabled()||!Number.isSafeInteger(reviewPinFd)||reviewPinFd<3)fail();
  const state=sessionState(supervisor),{reviewBootstrap}=state.channel;
  if(!state.identity.compoundReviewApproval||!reviewBootstrap?.approvalIntent||state.spent||state.ingressClaimed)fail();
  state.ingressClaimed=true;
  const {seed,approvalIntent}=reviewBootstrap,{scope}=state.identity;
  let reviewGrant,approvalGrant,reviewRevision;
  try{
    return await runOperationalDomainRequestLoop(channel,async request=>{
      const captured=captureReceiptIngressRequest(request);
      const {operationId,session,campaign,revision}=captured;
      const active=committedReviews.get(reviewGrant);
      if(sessionState(supervisor)!==state)fail();
      const owner=active?active.committed.ingress(session):
        authorizeMainReceiptCoordinatorIngressFixture(context,state.peer,reviewPinFd,session);
      if(owner.actor!==approvalIntent.actor||owner.tenant!==approvalIntent.tenant)throw consentDomainFailure(403);
      if(campaign!==approvalIntent.campaign)throw consentDomainFailure(404);
      if(revision!==undefined){
        // The committed receipt anchors the current head. The requested ID
        // may be historical. Only the approval path selects reviewRevision.
        if(!active)throw consentDomainFailure(404);
        if(approvalGrant)await replayPreparedApproval(approvalGrant,session);
        else await exchangeCommittedReview(active.entry,active.committed,true,session);
        return active.committed.ingress(session,{campaign,revision});
      }
      const {payload}=captured;
      const identity=describeCampaignRevisionReceiptRequest({
        installationId:scope.installationId,storeId:scope.storeId,...owner,campaign,operationId,payload,
      });
      let result;
      const conflict=()=>encodeCampaignRevisionWriteReply({status:409,body:campaignRevisionConflicts.request_conflict},payload);
      if(operationId===seed.operationId){
        if(identity.action!==seed.action||identity.requestDigest!==seed.requestDigest||identity.authorityId!==seed.authorityId)return conflict();
        if(reviewGrant)result=await replayCommitted(reviewGrant,captured,'review',session);
        else{
          reviewGrant=await requestMainReceiptSupervisorReviewWriteGrantFixture(supervisor,context);
          const pinFd=reviewPinFd;
          reviewPinFd=undefined;
          result=await executeWriteGrant(reviewGrant,context,pinFd,captured,reviewWriteGrants,true);
          reviewRevision=result.result.body.id;
        }
      }else if(operationId===approvalIntent.operationId){
        if(!reviewGrant)throw consentDomainFailure(400);
        if(payload.action!=='approve'||payload.revision!==reviewRevision)return conflict();
        if(approvalGrant)result=await replayPreparedApproval(approvalGrant,session);
        else{
          await prepareReceiptApproval(reviewGrant,session);
          approvalGrant=await requestPreparedApprovalGrant(reviewGrant,true,session);
          result=await executePreparedApproval(approvalGrant,session);
        }
      }else throw consentDomainFailure(400);
      return encodeCampaignRevisionWriteReply(result.result,payload);
    });
  }finally{
    if(reviewPinFd!==undefined)closeSync(reviewPinFd);
    closeMainReceiptSupervisorSessionFixture(supervisor);
    closeMainReceiptCoordinatorFixture(context);
  }
}

export function closeMainReceiptSupervisorSessionFixture(session){
  const state=sessions.get(session);
  if(!state)return;
  sessions.delete(session);
  try{state.channel.close();}
  finally{state.closeCommit?.();}
}
