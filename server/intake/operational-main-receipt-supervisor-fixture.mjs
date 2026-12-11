import {randomBytes} from 'node:crypto';
import {capturePlainData} from '../plain-data.mjs';
import {
  inspectMainReceiptBindingPeerFixture, takeMainReceiptSupervisorChannelFixture,
} from '../../scripts/main-receipt-binding-peer-fixture.mjs';
import {inspectMainReceiptCoordinatorForSupervisorFixture} from './operational-main-receipt-possession-fixture.mjs';

export const receiptSupervisorFixtureProtocol='POSTA_MAIN_RECEIPT_FIXTURE_SUPERVISOR_FD6_V2';
const expectedProfile=Object.freeze({schemaVersion:'0019',possibleKind:'campaign-revision',
  queryOnly:true,snapshotOnly:true,scopeAvailable:false,leaseObserved:true});
const sessions=new WeakMap(), proofs=new WeakMap();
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
  const channel=takeMainReceiptSupervisorChannelFixture(peer);
  const session=Object.freeze({});
  sessions.set(session,{identity,peer,channel,sessionId:randomBytes(16).toString('hex'),spent:false});
  return session;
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

export function closeMainReceiptSupervisorSessionFixture(session){
  const state=sessions.get(session);
  if(!state)return;
  sessions.delete(session);
  state.channel.close();
}
