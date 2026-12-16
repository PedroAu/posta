// Test-only: bound recovery is interrupted after MAIN commit and before spool update.
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { privateIntakeFixture } from './private-intake-fixture.mjs';
import { createBoundPrivateAsyncRecovery, createFixtureBoundBarrierRecovery } from '../../server/intake/private-async-spool.mjs';
import {createIngressMainExecutor,resolveFixtureUnsubscribe,seedIngressMain} from './ingress-recovery-main-fixture.mjs';
import { createOperationalIngressStagingFixture, submitOperationalIngressStaging, readOperationalIngressStaging, takeOperationalIngressStagedBody, finishOperationalIngressStagingClosed } from '../../server/intake/operational-ingress-staging-channel.mjs';
if (process.env.NODE_ENV !== 'test' || process.platform !== 'linux') throw Error('fixture only');
const options={ordered:true,resolveToken:resolveFixtureUnsubscribe};
const mode=process.argv[2], existing=mode==='reopen'?JSON.parse(process.argv[3]):null;
const scenario=process.env.POSTA_FIXTURE_SCENARIO ?? 'success';
let mainGenesis;
if(mode==='reopen' && scenario==='unknown-head') options.authorityFactory=(_genesis,authority)=>({...authority,async observeHead(){return {transport:'UNKNOWN'};}});
if(mode==='reopen' && scenario==='lost-confirm') options.authorityFactory=(_genesis,authority)=>({...authority,async confirm(request){const value=await authority.confirm(request);return request.operationType==='replay-spool'?{transport:'UNKNOWN'}:value;}});
if(mode==='reopen' && scenario==='fence-lost') options.withGlobalLock=async fn=>{let checks=0;return fn({assertHeld:()=>++checks<4});};
if(mode==='write') options.authorityFactory=(_genesis,authority)=>({...authority,async reserve(request){
  if(request.operationType==='replay-spool') {
    // This exercises the fixture's existing in-process global lock only.
    await assert.rejects(f.coordinator.submitUnsubscribe('fixture-secret-token'));
    console.log(JSON.stringify({directory:dirname(f.spoolPath),genesis:f.genesis,mainGenesis,point:'before-spool-reserve'}));
    await new Promise(()=>setInterval(()=>{},1000));
  }
  return authority.reserve(request);
}});
const f=privateIntakeFixture(options,existing?{dir:existing.directory,genesis:existing.genesis}:undefined);
const db=new DatabaseSync(join(dirname(f.spoolPath),'main.sqlite'));
let executor,recovery;
try {
  if(mode==='write') {
    mainGenesis=seedIngressMain(db,f);
    const channel=createOperationalIngressStagingFixture(32,'coordinator'),receiver=createOperationalIngressStagingFixture(33,'receiver');
    const processing=(async()=>{const stage=await readOperationalIngressStaging(channel);const request=takeOperationalIngressStagedBody(channel,stage);assert.equal((await f.coordinator.submitUnsubscribe(new TextDecoder().decode(request.body))).status,'persisted');await finishOperationalIngressStagingClosed(channel,stage);})();
    const [,result]=await Promise.all([processing,submitOperationalIngressStaging(receiver,'unsubscribe',Buffer.from('fixture-secret-token'))]);
    assert.equal(result.httpStatus,503);assert.equal(result.ack,false);
  } else if(mode==='reopen') mainGenesis=existing.mainGenesis; else throw Error('fixture only');
  executor=createIngressMainExecutor(db,f,mainGenesis);
  recovery=(mode==='reopen'?createFixtureBoundBarrierRecovery:createBoundPrivateAsyncRecovery)({spool:f.spool,mainDb:db,getMainRunner:()=>executor.run,policy:{allowCurrent:true,allowHistorical:false},verifySns:async()=>{},batchSize:1});
  if(mode==='write') { await recovery.drain(); throw Error('expected kill before spool commit'); }
  const read=new DatabaseSync(f.spoolPath,{readOnly:true});
  try {
    assert.equal(read.prepare("SELECT count(*) n FROM intake_spool_intents WHERE state='pending'").get().n,1);
    assert.equal(read.prepare("SELECT count(*) n FROM intake_spool_conflicts WHERE detected_at='POSTA_INTERNAL_REPLAY_BARRIER_V1'").get().n,1);
    const effects=()=>({applied:db.prepare('SELECT count(*) n FROM intake_replay_applied').get().n,audit:db.prepare('SELECT count(*) n FROM intake_consent_audit').get().n,suppression:db.prepare('SELECT count(*) n FROM suppressions').get().n,status:db.prepare('SELECT status FROM jobs').get().status});
    const before=effects();assert.equal(before.applied,1);assert.equal(before.audit,1);assert.equal(before.suppression,1);assert.equal(before.status,'suppressed');
    if(scenario==='success') {
      const recovered=await recovery.drain();assert.equal(recovered.applied,1);assert.equal(recovered.remaining,false);assert.equal(recovered.clean,false);assert.equal(recovered.httpAcknowledgementPermitted,false);
    } else await assert.rejects(recovery.drain(),/reconciliation/);
    await assert.rejects(f.coordinator.submitUnsubscribe('fixture-secret-token'));
    assert.deepEqual(effects(),before);
    assert.equal(read.prepare(`SELECT count(*) n FROM intake_spool_intents WHERE state='${['success','lost-confirm'].includes(scenario)?'applied':'pending'}'`).get().n,1);
    assert.equal(read.prepare("SELECT count(*) n FROM intake_spool_conflicts WHERE detected_at='POSTA_INTERNAL_REPLAY_BARRIER_V1'").get().n,1);
    console.log(JSON.stringify({scenario,mainPreexisting:true,boundOriginalExecutor:true,localConcurrentIngressDenied:true,crashAfterMainCommit:true,persistedBarrier:true,resumedUnderBarrier:scenario==='success',duplicateEffects:false,clean:false,ack:false,send:false}));
  } finally {read.close();}
} finally {await recovery?.close();executor?.close();db.close();await f.coordinator.close();f.external.close();}
