import {campaignRevisionFixtureEnabled,FIXTURE_REVISION_RECEIPT_SCHEMA_PIN} from './operational-campaign-revision-fixture.mjs';
import {
  authenticateMainCheckpointV2JournalHead, closeFreshnessJournalVerifier, createMainCheckpointV2JournalHeadVerifier,
} from './freshness-journal-verifier.mjs';
import {assertMainCheckpointV2Gateway, captureMainCheckpointV2ReadRoots, closeMainCheckpointV2Gateway, describeMainCheckpointV2Gateway, openMainCheckpointV2Gateway} from './main-checkpoint-v2-gateway.mjs';
import {checkpointBusinessCatalogueHashV2} from './stage-revision-identity-schema-v2.mjs';
import {claimMainReceiptWriteCommitTicketFixture} from './operational-main-receipt-supervisor-fixture.mjs';

const pending=new WeakSet(), contexts=new WeakMap();
const fail=()=>{throw new Error('Contexto MAIN da fixture 0019 indisponível.');};
const headFields=['position','version','commitment','snapshot'];

function requireFixture(){
  if(!campaignRevisionFixtureEnabled())fail();
}

export function authenticateMainReceiptFixtureHead(db,journalConfig,genesis,lease,read){
  return inspectHead(db,journalConfig,genesis,lease,read);
}

// The retained handle is private to one compound pre-write handoff. It can
// never be supplied to the public head reader or carried into a commit.
function inspectHead(db,journalConfig,genesis,lease,read,image){
  requireFixture();
  const {schemaHash,indexCatalogHash,...identity}=journalConfig;
  const config={...identity,db,genesis,assertFence:lease.check,resourceKind:'main',orderedSpool:false};
  const verifier=createMainCheckpointV2JournalHeadVerifier(config);
  let gateway;
  try{
    db.exec('BEGIN');
    const head=authenticateMainCheckpointV2JournalHead(verifier);
    if(image?.gateway){
      gateway=image.gateway;
      assertMainCheckpointV2Gateway(gateway,config);
      captureMainCheckpointV2ReadRoots(gateway,{expectedGlobalRoot:head.snapshot});
    }else{
      gateway=openMainCheckpointV2Gateway({...config,expectedRoot:head.snapshot});
      if(image)image.gateway=gateway;
    }
    const catalogue=describeMainCheckpointV2Gateway(gateway);
    if(checkpointBusinessCatalogueHashV2(db)!==FIXTURE_REVISION_RECEIPT_SCHEMA_PIN||
       catalogue.schemaHash!==schemaHash||catalogue.indexCatalogHash!==indexCatalogHash)fail();
    const tuple=Object.freeze(Object.fromEntries(headFields.map(field=>[field,head[field]])));
    if(read===undefined)return tuple;
    if(db.prepare('PRAGMA query_only').get().query_only!==1)fail();
    return read(tuple);
  }finally{
    if(gateway&&!image)closeMainCheckpointV2Gateway(gateway);
    closeFreshnessJournalVerifier(verifier);
    if(db.isTransaction)db.exec('ROLLBACK');
  }
}

// The destination is created here and travels only through the fixture handoff.
// In particular it is never published as a live context before the fresh fence.
export function receiveMainReceiptPossessionFixture(destination,owned){
  requireFixture();
  if(!pending.delete(destination))fail();
  contexts.set(destination,owned);
}

export async function openMainReceiptCoordinatorFixture(possession){
  requireFixture();
  const {handoffMainReceiptPossessionFixture}=await import('../../scripts/main-checkpoint-receipt-fixture-activation.mjs');
  requireFixture();
  const context=Object.freeze({});
  pending.add(context);
  try{
    handoffMainReceiptPossessionFixture(possession,context);
    await inspectMainReceiptCoordinatorFixture(context);
    if(!contexts.has(context))fail();
    return context;
  }catch(error){
    closeMainReceiptCoordinatorFixture(context);
    throw error;
  }finally{pending.delete(context);}
}

export async function inspectMainReceiptCoordinatorForSupervisorFixture(context,peer){
  requireFixture();
  const owned=contexts.get(context);
  if(!owned||owned.bindingPeer!==peer)fail();
  return inspectMainReceiptCoordinatorFixture(context);
}

export function authorizeMainReceiptCoordinatorIngressFixture(context,peer,pinFd,session){
  requireFixture();
  const owned=contexts.get(context);
  if(!owned||owned.bindingPeer!==peer)fail();
  return owned.authorizeIngress(pinFd,session);
}

export function commitMainReceiptCoordinatorFixture(context,ticket,pinFd,input){
  requireFixture();
  const owned=contexts.get(context);
  if(!owned)fail();
  const {seed,guard,clock}=claimMainReceiptWriteCommitTicketFixture(ticket,context);
  contexts.delete(context);
  releaseImage(owned);
  try{return owned.commitReview(pinFd,input,seed,guard,clock);}
  catch(error){owned.close();throw error;}
}

function releaseImage(owned){
  if(owned.image?.gateway)closeMainCheckpointV2Gateway(owned.image.gateway);
  delete owned.image;
}

export async function inspectMainReceiptCoordinatorFixture(context){
  requireFixture();
  const owned=contexts.get(context);
  if(!owned)fail();
  const {db,journalConfig,history,lease}=owned.state;
  const readDataVersion=()=>{
    if(db.isTransaction!==false)fail();
    const version=db.prepare('PRAGMA main.data_version').get()?.data_version;
    if(!Number.isSafeInteger(version)||version<0)fail();
    return version;
  };
  const checkHead=()=>{
    // Bind the initial full audit AND every later journal/root check to the
    // same complete database bytes, connection and unchanged physical pin.
    // Reject drift rather than silently renewing the image.
    const checkImage=()=>{
      if(!owned.requireImage)return;
      const digest=owned.requireImage(),revision=readDataVersion();
      const changes=db.prepare('SELECT total_changes() AS n').get().n;
      if(!Number.isSafeInteger(changes)||changes<0)fail();
      const image=owned.image??={db,digest,revision,changes};
      if(image.db!==db||image.digest!==digest||image.revision!==revision||image.changes!==changes)fail();
    };
    checkImage();
    const head=inspectHead(db,journalConfig,history.verified.genesis,lease,undefined,owned.image);
    checkImage();
    if(headFields.some(field=>head[field]!==owned.observation.head[field]))fail();
  };
  try{
    owned.checkRuntime();
    const beforeAudit=readDataVersion();
    checkHead();
    const revision=readDataVersion();
    if(revision!==beforeAudit)fail();
    const check=()=>{
      requireFixture();
      if(contexts.get(context)!==owned)fail();
      owned.checkRuntime();
      if(readDataVersion()!==revision)fail();
    };
    // Fence the verified image across authority I/O on the same query-only
    // connection. A commit and reversal still advance SQLite's data_version.
    await owned.confirmAuthority(check);
    check();
    checkHead();
    check();
    return owned.observation;
  }catch(error){
    closeMainReceiptCoordinatorFixture(context);
    throw error;
  }
}

export function closeMainReceiptCoordinatorFixture(context){
  const owned=contexts.get(context);
  if(!owned)return;
  contexts.delete(context);
  releaseImage(owned);
  owned.close();
}
