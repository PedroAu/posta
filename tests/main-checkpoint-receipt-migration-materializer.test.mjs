import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, constants, copyFileSync, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, readSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { backup, DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  inspectReceiptMigrationSealedFile, materializeMainReceiptMigrationCandidate, verifyMainReceiptMigrationCandidate,
} from '../scripts/main-checkpoint-receipt-migration-materializer.mjs';
import { describeMainReceiptMigrationPlan, proveMainReceiptMigrationCandidate } from '../scripts/main-checkpoint-receipt-migration-plan.mjs';
import {
  closeMainReceiptCandidateContextFixture, inspectMainReceiptCandidateContextFixture, loadMainReceiptCandidateContextFixture,
  closeClosedMainReceiptProjectionFixture, inspectClosedMainReceiptProjectionFixture, openClosedMainReceiptProjectionFixture,
} from '../scripts/main-checkpoint-receipt-candidate-fixture-loader.mjs';
import {
  activateMainReceiptCandidateFixture, closeMainReceiptActivationFixture, createReceiptActivationAuthorityFixture,
  activateCompoundReceiptFixture, closeCompoundReceiptActivationFixture, inspectCompoundReceiptActivationFixture,
  launchCompoundReceiptActivationFixture, launchCompoundReceiptWriteActivationFixture,
  launchCompoundReceiptApprovalActivationFixture, launchCompoundReceiptReviewApprovalActivationFixture,
  launchWitnessedReceiptReviewApprovalFixture,
  prepareCompoundReceiptActivationFixture, prepareReadOnlyLeaseCompoundReceiptActivationFixture,
  closeSeededMainReceiptReviewFixture, executeSeededMainReceiptReviewFixture, issueSeededMainReceiptReviewFixture,
  electMainReceiptActivationBindingFixture, inspectMainReceiptActivationFixture,
  inspectMainReceiptBindingElectionFixture, reopenMainReceiptActivationFixture,
  closeMainReceiptPossessionFixture, handoffMainReceiptPossessionFixture, inspectMainReceiptPossessionFixture, transferMainReceiptBindingElectionFixture,
} from '../scripts/main-checkpoint-receipt-fixture-activation.mjs';
import {
  authenticateMainCheckpointV2JournalHead, closeFreshnessJournalVerifier, createMainCheckpointV2JournalHeadVerifier,
  deriveFreshnessJournalEntryCommitment,
} from '../server/intake/freshness-journal-verifier.mjs';
import {
  beginMainCheckpointV2Mutation, closeMainCheckpointV2Gateway, finishMainCheckpointV2Mutation, openMainCheckpointV2Gateway,
} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { parseMainCheckpointMigrationLink, parseMainCheckpointMigrationSeal } from '../server/intake/main-checkpoint-migration-contract.mjs';
import { parseMainCheckpointAnchor } from '../server/intake/main-checkpoint-v2-anchor.mjs';
import { assertOperationalMainCoordinatorContext, executeOperationalMainOperation } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {
  closeMainReceiptCoordinatorFixture, inspectMainReceiptCoordinatorFixture, openMainReceiptCoordinatorFixture,
} from '../server/intake/operational-main-receipt-possession-fixture.mjs';
import {
  closeMainReceiptSupervisorSessionFixture, createMainReceiptSupervisorSessionFixture,
  handshakeMainReceiptSupervisorFixture, inspectMainReceiptSupervisorProofFixture,
  inspectMainReceiptSupervisorReviewGrantFixture, requestMainReceiptSupervisorReviewGrantFixture,
  inspectMainReceiptSupervisorReviewWriteGrantFixture, requestMainReceiptSupervisorReviewWriteGrantFixture,
  executeMainReceiptSupervisorReviewWriteFixture, replayMainReceiptSupervisorCommittedReviewFixture,
  requestMainReceiptSupervisorApprovalWriteGrantFixture, inspectMainReceiptSupervisorApprovalWriteGrantFixture,
  executeMainReceiptSupervisorApprovalWriteFixture, replayMainReceiptSupervisorCommittedApprovalFixture,
  prepareMainReceiptSupervisorApprovalFixture, receiptSupervisorReviewApprovalFixtureProtocol,
  requestMainReceiptSupervisorApprovalInspectionGrantFixture, inspectMainReceiptSupervisorApprovalInspectionGrantFixture,
  receiptSupervisorApprovalInspectionFixtureProtocol,
  requestMainReceiptSupervisorPreparedApprovalWriteGrantFixture, inspectMainReceiptSupervisorPreparedApprovalWriteGrantFixture,
  executeMainReceiptSupervisorPreparedApprovalWriteFixture, replayMainReceiptSupervisorPreparedApprovalWriteFixture,
  runMainReceiptCampaignIngressFixture,
} from '../server/intake/operational-main-receipt-supervisor-fixture.mjs';
import {loadOperationalDomainSocketFixture} from '../server/intake/operational-domain-channel.mjs';
import {
  closeMainReceiptBindingPeerFixture, exchangeMainReceiptBindingPeerFixture,
  inspectMainReceiptBindingPeerFixture, startMainReceiptBindingPeerFixture, startMainReceiptOperationAuthorityFixture,
  takeMainReceiptSupervisorChannelFixture, takeMainReceiptSupervisorSessionChannelFixture,
} from '../scripts/main-receipt-binding-peer-fixture.mjs';
import { assertOperationalSupervisorSession, closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';
import { loadMigrations } from '../server/migrations/runner.mjs';
import { createMainV3Fixture, createMainV3Supervisor } from './helpers/operational-main-v3-fixture.mjs';
import { createOperationalV2AuthorityFixture, operationalV2AuthorityFixtureIdentity } from './helpers/operational-v2-authority-fixture.mjs';
import { describeCampaignRevisionReceiptRequest } from '../server/campaign-revision-receipts.mjs';
import { createCampaignApprovalOperations } from '../server/campaign-approvals-engine.mjs';
import { parseStoredCampaign } from '../server/campaign-content-contract.mjs';
import { operationalScheduleStore } from '../server/intake/operational-schedule-domain.mjs';
import { SESSION_USER_SQL } from '../server/session-identity.mjs';
import { seedMigrationLedger } from './helpers/receipt-migration-fixture.mjs';

const directoryFixtures={skip:process.platform!=='linux'};
const headQuery='SELECT position,version,commitment,snapshot FROM posta_freshness_head';
const marker='candidate-complete.json';
const anchorName='candidate-anchor.json';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const intentName='activate-intent.json',terminalName='activate-terminal.json';
const approvalModes=['legitimate','stale','tenant','purpose','revision-mismatch','audience','suppression','certain-expired','uncertain-window','late-window'];
const sameGenerationModes=['legitimate','forged-revision','forged-parent','forged-predecessor','authority-loss',
  'lease-loss','raw-c2','sqlite-aba','grant-legitimate','grant-session','grant-head','grant-seed',
  'grant-authority-loss','grant-lease-loss','grant-timeout','grant-clock','grant-raw-c2','write-legitimate',
  'write-expired','write-ttl','write-aba','write-commit-unknown','write-authority-loss','write-lease-loss','write-ack-loss',
  'write-lost-response','write-late-window','write-seed','write-tenant','prewrite-image-aba'];
const activationDir=path=>`${path}.activation`;
const permissions=path=>lstatSync(path).mode&0o777;
const flockHelper='import fcntl; fcntl.flock(3, fcntl.LOCK_EX|fcntl.LOCK_NB)';
const competingWriter=[
  'import fcntl, os, sys',
  'fd=os.open(sys.argv[1],os.O_RDWR|os.O_NOFOLLOW)',
  'try: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)',
  'except BlockingIOError: sys.exit(73)',
].join('\n');

async function verifySeededApproval({fixtureTest,effect,approval,coordinator,supervisorSession,reviewPinPath,path}){
  const {request,seed}=approval;
  const pinFd=openSync(reviewPinPath,constants.O_RDONLY|constants.O_NOFOLLOW);
  const horizon=7_200_000_000_000n;
  const oracle=()=>{
    const db=new DatabaseSync(path,{readOnly:true});
    try{
      const id=request.campaign;
      return {
        head:{...db.prepare(headQuery).get()},
        receipts:db.prepare('SELECT status,reject_code,approval_id,revision_id,authority_id,request_digest FROM campaign_revision_receipts WHERE campaign=?').all(id).map(row=>({...row})),
        approvals:db.prepare('SELECT id,actor,revision,approved_at FROM campaign_approvals WHERE campaign=?').all(id).map(row=>({...row})),
        jobs:db.prepare('SELECT count(*) AS n FROM jobs').get().n,
      };
    }finally{db.close();}
  };
  const before=oracle(),beforeSha=hash(readFileSync(path));
  if(effect==='suppression'){
    const db=new DatabaseSync(path,{readOnly:true});
    try{
      const {payload,invalidation_reason}=db.prepare('SELECT payload,invalidation_reason FROM campaign_revisions WHERE tenant=? AND campaign=? AND id=?')
        .get('tenant',request.campaign,seed.revision);
      assert.equal(invalidation_reason,'audience_changed');
      const [email]=JSON.parse(payload).audience.requested;
      const suppressed=db.prepare('SELECT email FROM suppressions WHERE tenant=? AND email=?').get('tenant',email);
      assert.equal(suppressed.email,email);
    }finally{db.close();}
  }
  const realTick=process.hrtime.bigint.bind(process.hrtime);
  let shifted=false,headUpdated=false,clockMock,wireMock,sqlMock;
  try{
    await assert.rejects(requestMainReceiptSupervisorReviewWriteGrantFixture(supervisorSession,coordinator));
    if(effect==='uncertain-window'||effect==='late-window'){
      clockMock=fixtureTest.mock.method(process.hrtime,'bigint',()=>realTick()+(shifted?horizon:0n));
    }
    if(effect==='uncertain-window'){
      const write=Socket.prototype.write;
      wireMock=fixtureTest.mock.method(Socket.prototype,'write',function(data,...args){
        if(Buffer.isBuffer(data)&&data.includes('"op":"beginApprovalWrite"'))shifted=true;
        return write.call(this,data,...args);
      });
    }
    const grant=await requestMainReceiptSupervisorApprovalWriteGrantFixture(supervisorSession,coordinator);
    const grantStatus=await inspectMainReceiptSupervisorApprovalWriteGrantFixture(grant);
    assert.deepEqual({...grantStatus.seed},seed);
    await assert.rejects(executeMainReceiptSupervisorReviewWriteFixture(grant,coordinator,pinFd,request));
    if(effect==='late-window'){
      const prepare=DatabaseSync.prototype.prepare;
      sqlMock=fixtureTest.mock.method(DatabaseSync.prototype,'prepare',function(sql){
        const statement=prepare.call(this,sql);
        if(sql.startsWith('UPDATE main.posta_freshness_head SET')&&this.location('main')===path){
          return {run(...args){
            const result=statement.run(...args);
            assert.equal(result.changes,1);
            headUpdated=true;
            return result;
          }};
        }
        if(headUpdated&&sql===SESSION_USER_SQL&&this.location('main')===path){
          return {get(...args){
            const session=statement.get(...args);
            assert.equal(session.id,'actor');
            // The first pre-COMMIT sample already authorized this lookup.
            shifted=true;
            return session;
          }};
        }
        return statement;
      });
    }
    const execute=input=>executeMainReceiptSupervisorApprovalWriteFixture(grant,coordinator,pinFd,input);
    if(['tenant','purpose','revision-mismatch','uncertain-window','late-window'].includes(effect)){
      const sent=effect==='purpose'?{...request,payload:{...request.payload,purpose:'Outra finalidade'}}:
        effect==='revision-mismatch'?{...request,payload:{...request.payload,revision:approval.otherRevision}}:request;
      const reason=effect==='tenant'?{status:403}:effect==='revision-mismatch'?
        {message:'Handshake FD6 da fixture 0019 indisponível.'}:
        effect==='late-window'?{status:503,message:'Janela de aprovação fechada durante a operação.'}:
        effect==='uncertain-window'?{status:503}:undefined;
      if(reason)await assert.rejects(execute(sent),reason);
      else await assert.rejects(execute(sent));
      if(clockMock)assert.equal(shifted,true);
      if(effect==='late-window')assert.equal(headUpdated,true);
      await assert.rejects(execute(request));
      await assert.rejects(replayMainReceiptSupervisorCommittedApprovalFixture(grant,request));
      assert.deepEqual(oracle(),before);
      assert.equal(hash(readFileSync(path)),beforeSha);
      return;
    }
    const results=await Promise.allSettled([execute(request),execute(request)]);
    assert.equal(results[1].status,'rejected');
    if(results[0].status==='rejected')throw results[0].reason;
    const approved=results[0].value,after=oracle(),afterSha=hash(readFileSync(path));
    assert.equal(approved.authorityConfirmed,true);
    assert.equal(approved.sqliteCommitVerified,false);
    assert.equal(approved.send,false);
    assert.deepEqual(approved.head,after.head);
    assert.equal(BigInt(after.head.position),BigInt(before.head.position)+1n);
    assert.equal(after.jobs,before.jobs);
    const rejection={stale:'revision_obsolete',audience:'revision_obsolete',suppression:'revision_obsolete',
      'certain-expired':'approval_window_expired'}[effect]??null;
    assert.equal(approved.result.status,rejection?409:200);
    assert.deepEqual(after.receipts,[{status:approved.result.status,reject_code:rejection,
      approval_id:approved.result.body.id??null,revision_id:rejection?null:seed.revision,
      authority_id:seed.authorityId,request_digest:seed.requestDigest}]);
    if(rejection)assert.deepEqual(after.approvals,[]);
    else{
      const row=after.approvals[0];
      assert.deepEqual(approved.result.body,{
        id:row.id,revision:seed.revision,actor:'actor',approvedAt:row.approved_at,idempotent:false,
      });
      assert.equal(after.approvals.length,1);
    }
    await assert.rejects(replayMainReceiptSupervisorCommittedApprovalFixture(grant,{...request,operationId:randomUUID()}));
    const replay=await replayMainReceiptSupervisorCommittedApprovalFixture(grant,request);
    assert.equal(replay.replay,true);
    assert.deepEqual(replay.result,approved.result);
    assert.deepEqual(oracle(),after);
    assert.equal(hash(readFileSync(path)),afterSha);
  }finally{
    sqlMock?.mock.restore();
    wireMock?.mock.restore();
    clockMock?.mock.restore();
    try{closeSync(pinFd);}catch(error){assert.equal(error.code,'EBADF');}
  }
}

async function verifySameGenerationPreparation({fixtureTest,scenario,coordinator,supervisorSession,
  reviewPinPath,path,seededRequest,approvalIntent,scope,peer,identity,leaseFd,canonical,binding}){
  const pinFd=openSync(reviewPinPath,constants.O_RDONLY|constants.O_NOFOLLOW);
  const oracle=()=>{
    const db=new DatabaseSync(path,{readOnly:true});
    try{
      return {head:{...db.prepare(headQuery).get()},
        receipts:db.prepare('SELECT action,operation_id,status,revision_id,approval_id,reject_code FROM campaign_revision_receipts ORDER BY action DESC').all().map(row=>({...row})),
        approvals:db.prepare('SELECT count(*) n FROM campaign_approvals').get().n,
        journal:db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,
        jobs:db.prepare('SELECT count(*) n FROM jobs').get().n};
    }finally{db.close();}
  };
  const before=oracle();
  try{
    const grant=await requestMainReceiptSupervisorReviewWriteGrantFixture(supervisorSession,coordinator);
    if(scenario==='prewrite-image-aba'){
      // Two commits leave the same user_version and journal head. A prior
      // verified gateway must not survive a different physical image.
      const other=new DatabaseSync(path);
      try{
        const version=other.prepare('PRAGMA user_version').get().user_version;
        other.exec(`PRAGMA user_version=${version+1}`);
        other.exec(`PRAGMA user_version=${version}`);
        assert.equal(other.prepare('PRAGMA user_version').get().user_version,version);
      }finally{other.close();}
      assert.deepEqual(oracle(),before);
      // Exercise the write path first. An expired session or a consumed
      // grant would fail at the FD6 handshake, not this physical pin check.
      await assert.rejects(executeMainReceiptSupervisorReviewWriteFixture(grant,coordinator,pinFd,seededRequest),
        {message:'Ativação 0019 da fixture indisponível.'});
      await assert.rejects(inspectMainReceiptSupervisorReviewWriteGrantFixture(grant));
      await assert.rejects(inspectMainReceiptCoordinatorFixture(coordinator));
      assert.deepEqual(oracle(),before);
      return;
    }
    await assert.rejects(prepareMainReceiptSupervisorApprovalFixture(grant));
    await assert.rejects(requestMainReceiptSupervisorApprovalInspectionGrantFixture(grant));
    await assert.rejects(requestMainReceiptSupervisorPreparedApprovalWriteGrantFixture(grant));
    await assert.rejects(requestMainReceiptSupervisorApprovalWriteGrantFixture(supervisorSession,coordinator));
    const reviewGrantId=scenario.startsWith('grant-')?
      (await inspectMainReceiptSupervisorReviewWriteGrantFixture(grant)).grantId:undefined;
    let review;
    if(scenario==='write-lost-response'){
      await assert.rejects(async()=>{
        await executeMainReceiptSupervisorReviewWriteFixture(grant,coordinator,pinFd,seededRequest);
        throw new Error('discarded review application response');
      },/discarded review application response/);
      const recovered=await replayMainReceiptSupervisorCommittedReviewFixture(grant,seededRequest);
      assert.equal(recovered.replay,true);
      review={...recovered,replay:false};
    }else{
      review=await executeMainReceiptSupervisorReviewWriteFixture(grant,coordinator,pinFd,seededRequest);
    }
    assert.equal(review.authorityConfirmed,true);
    assert.equal(review.result.status,201);
    const after=oracle(),committedSha=hash(readFileSync(path));
    const revision=review.result.body.id;
    assert.deepEqual(after.receipts,[{action:'review',operation_id:seededRequest.operationId,status:201,revision_id:revision,
      approval_id:null,reject_code:null}]);
    assert.deepEqual(after.head,review.head);
    assert.equal(after.journal,before.journal+1);
    assert.equal(after.approvals,before.approvals);
    assert.equal(after.jobs,before.jobs);
    await assert.rejects(prepareMainReceiptSupervisorApprovalFixture({...grant}));
    await assert.rejects(prepareMainReceiptSupervisorApprovalFixture(grant,{revision:'caller-selected'}));
    await assert.rejects(requestMainReceiptSupervisorApprovalInspectionGrantFixture(grant));
    if(scenario.startsWith('write-')){
      await verifySameGenerationApprovalWrite({fixtureTest,scenario,grant,review,seededRequest,approvalIntent,revision,
        path,peer,identity,leaseFd,canonical,oracle,after,committedSha});
      return;
    }
    if(scenario.startsWith('grant-')){
      const prepared=await prepareMainReceiptSupervisorApprovalFixture(grant);
      assert.deepEqual(prepared.head,review.head);
      await verifySameGenerationApprovalInspection({fixtureTest,scenario,coordinator,supervisorSession,grant,
        reviewGrantId,prepared,peer,identity,leaseFd,canonical,binding,scope,path});
    }else if(scenario==='legitimate'){
      const {installationId,storeId}=scope;
      const {operationId,tenant,actor,campaign}=approvalIntent;
      const expected=describeCampaignRevisionReceiptRequest({installationId,storeId,tenant,actor,campaign,operationId,
        payload:{action:'approve',revision}});
      const lease=fstatSync(leaseFd,{bigint:true});
      const [prepared,duplicate]=await Promise.allSettled([
        prepareMainReceiptSupervisorApprovalFixture(grant),prepareMainReceiptSupervisorApprovalFixture(grant),
      ]);
      if(prepared.status==='rejected')throw prepared.reason;
      assert.equal(duplicate.status,'rejected');
      assert.deepEqual(prepared.value,{state:'PREPARED',transport:'RESPONSE_RECEIVED',simulatorOnly:true,
        sqliteCommitVerified:false,scopeAvailable:false,head:review.head,seed:{...expected,operationId,revision}});
      assert.equal(inspectMainReceiptBindingPeerFixture(peer),identity);
      const winner=await exchangeMainReceiptBindingPeerFixture(peer,{
        protocol:'POSTA_MAIN_RECEIPT_FIXTURE_BINDING_ELECTION_V1',op:'observeBinding',
        challenge:randomUUID().replaceAll('-',''),scope,
      });
      assert.deepEqual(winner.winner,binding);
      const currentLease=fstatSync(leaseFd,{bigint:true});
      assert.equal(currentLease.dev,lease.dev);
      assert.equal(currentLease.ino,lease.ino);
      assert.equal(lstatSync(path,{bigint:true}).ino.toString(),binding.mainIno);
      const replay=await replayMainReceiptSupervisorCommittedReviewFixture(grant,seededRequest);
      assert.deepEqual(replay.result,review.result);
      await assert.rejects(inspectMainReceiptSupervisorApprovalWriteGrantFixture(prepared.value));
    }else if(scenario==='sqlite-aba'){
      let changed=false;
      const emit=Socket.prototype.emit;
      const wire=fixtureTest.mock.method(Socket.prototype,'emit',function(event,...args){
        const [chunk]=args;
        if(event==='data'&&Buffer.isBuffer(chunk)&&chunk.includes('"op":"prepareApproval"')&&chunk.includes('"state":"PREPARED"')){
          changed=true;
          const external=new DatabaseSync(path);
          try{
            const original=external.prepare('PRAGMA user_version').get().user_version;
            external.exec(`PRAGMA user_version=${original+1}`);
            external.exec(`PRAGMA user_version=${original}`);
          }finally{external.close();}
        }
        return emit.call(this,event,...args);
      });
      try{await assert.rejects(prepareMainReceiptSupervisorApprovalFixture(grant),{status:503,indeterminate:true});}
      finally{wire.mock.restore();}
      assert.equal(changed,true);
      assert.throws(()=>inspectMainReceiptBindingPeerFixture(peer));
      await assert.rejects(prepareMainReceiptSupervisorApprovalFixture(grant));
    }else{
      let intercepted=false;
      const write=Socket.prototype.write;
      const wire=fixtureTest.mock.method(Socket.prototype,'write',function(data,...args){
        if(!Buffer.isBuffer(data)||!data.includes('"op":"prepareApproval"'))return write.call(this,data,...args);
        intercepted=true;
        const frame=JSON.parse(data);
        if(scenario==='forged-revision')frame.revision='caller-selected';
        if(scenario==='forged-parent')frame.parentReviewOperationId=randomUUID();
        if(scenario==='forged-predecessor')frame.successor.commitment='0'.repeat(64);
        if(scenario==='authority-loss')process.kill(identity.authorityPid,'SIGKILL');
        if(scenario==='lease-loss'){
          const unlock=spawnSync('python3',['-c','import fcntl; fcntl.flock(3, fcntl.LOCK_UN)'],
            {stdio:['ignore','ignore','pipe',leaseFd]});
          assert.equal(unlock.status,0,String(unlock.stderr));
        }
        return write.call(this,Buffer.from(canonical(frame)),...args);
      });
      try{await assert.rejects(prepareMainReceiptSupervisorApprovalFixture(grant),{status:503,indeterminate:true});}
      finally{wire.mock.restore();}
      assert.equal(intercepted,true);
      await assert.rejects(prepareMainReceiptSupervisorApprovalFixture(grant));
    }
    assert.deepEqual(oracle(),after);
    if(scenario!=='sqlite-aba')assert.equal(hash(readFileSync(path)),committedSha);
  }finally{
    try{closeSync(pinFd);}catch(error){assert.equal(error.code,'EBADF');}
  }
}

async function verifySameGenerationApprovalWrite({fixtureTest,scenario,grant,review,seededRequest,approvalIntent,revision,
  path,peer,identity,leaseFd,canonical,oracle,after,committedSha}){
  const issue=requestMainReceiptSupervisorPreparedApprovalWriteGrantFixture;
  const execute=executeMainReceiptSupervisorPreparedApprovalWriteFixture;
  const replay=replayMainReceiptSupervisorPreparedApprovalWriteFixture;
  await assert.rejects(issue(grant));
  await prepareMainReceiptSupervisorApprovalFixture(grant);
  const emit=Socket.prototype.emit;
  let timed=false;
  const issueFault=['write-expired','write-seed'].includes(scenario)?fixtureTest.mock.method(Socket.prototype,'emit',function(event,...args){
    const [chunk]=args;
    if(event==='data'&&Buffer.isBuffer(chunk)&&chunk.includes('"op":"beginPreparedApprovalWrite"')){
      const reply=JSON.parse(chunk);
      if(scenario==='write-expired')reply.wallUnixNs=String(BigInt(reply.wallUnixNs)+7_200_000_000_000n);
      else reply.seed.requestDigest='0'.repeat(64);
      args[0]=Buffer.from(canonical(reply));
      timed=true;
    }
    return emit.call(this,event,...args);
  }):null;
  let writer;
  try{
    if(scenario==='write-seed')await assert.rejects(issue(grant),{status:503});
    else writer=await issue(grant);
  }finally{issueFault?.mock.restore();}
  if(issueFault)assert.equal(timed,true);
  await assert.rejects(issue(grant));
  if(scenario==='write-seed'){
    assert.deepEqual(oracle(),after);
    assert.equal(hash(readFileSync(path)),committedSha);
    await assert.rejects(replayMainReceiptSupervisorCommittedReviewFixture(grant,seededRequest));
    return;
  }
  await assert.rejects(requestMainReceiptSupervisorApprovalInspectionGrantFixture(grant));
  await assert.rejects(execute({...writer}));
  await assert.rejects(execute(writer,{revision:'caller-selected',tenant:'other-tenant'}));
  await assert.rejects(executeMainReceiptSupervisorApprovalWriteFixture(writer,{},-1,{}));
  await assert.rejects(execute(grant));
  await assert.rejects(replay(writer));
  await assert.rejects(inspectMainReceiptSupervisorApprovalInspectionGrantFixture(writer));
  const inspected=await inspectMainReceiptSupervisorPreparedApprovalWriteGrantFixture(writer);
  assert.equal(inspected.inspectionOnly,false);
  assert.equal(inspected.fixtureWriteOnly,true);
  assert.notEqual(inspected.grantId,inspected.parentGrantId);
  assert.deepEqual(inspected.head,review.head);
  assert.deepEqual(oracle(),after);
  const expired=scenario==='write-expired';
  if(['write-legitimate','write-lost-response'].includes(scenario)||expired){
    const lease=fstatSync(leaseFd,{bigint:true});
    const lostResponse=scenario==='write-lost-response';
    const [result,duplicate,overlap]=await Promise.allSettled([
      execute(writer).then(approval=>{
        if(lostResponse)throw new Error('discarded approval application response');
        return approval;
      }),execute(writer),replayMainReceiptSupervisorCommittedReviewFixture(grant,seededRequest),
    ]);
    if(lostResponse){
      assert.equal(result.status,'rejected');
      assert.match(result.reason.message,/discarded approval application response/);
    }else if(result.status==='rejected')throw result.reason;
    assert.equal(duplicate.status,'rejected');
    assert.equal(overlap.status,'rejected');
    const end=oracle(),sha=hash(readFileSync(path));
    const approval=lostResponse?await replay(writer):result.value;
    assert.equal(approval.authorityConfirmed,true);
    assert.equal(approval.send,false);
    assert.equal(approval.result.status,expired?409:200);
    assert.equal(BigInt(approval.head.position),BigInt(review.head.position)+1n);
    assert.equal(BigInt(approval.head.version),BigInt(review.head.version)+2n);
    assert.deepEqual(approval.head,end.head);
    assert.equal(end.journal,after.journal+1);
    assert.equal(end.jobs,after.jobs);
    assert.equal(end.approvals,after.approvals+(expired?0:1));
    if(!expired){
      const db=new DatabaseSync(path,{readOnly:true});
      try{
        const row=db.prepare('SELECT actor,approved_at FROM campaign_approvals WHERE id=? AND revision=?')
          .get(approval.result.body.id,revision);
        assert.deepEqual({...row},{actor:'actor',approved_at:approval.result.body.approvedAt});
      }finally{db.close();}
    }
    assert.deepEqual(end.receipts,[...after.receipts,{action:'approve',operation_id:approvalIntent.operationId,
      status:expired?409:200,revision_id:expired?null:revision,approval_id:expired?null:approval.result.body.id,
      reject_code:expired?'approval_window_expired':null}]);
    const reviewReplay=()=>replayMainReceiptSupervisorCommittedReviewFixture(grant,seededRequest);
    if(expired)assert.deepEqual(await replay(writer),{...approval,replay:true});
    assert.deepEqual(await reviewReplay(),{...review,replay:true});
    if(!expired)assert.deepEqual(await replay(writer),{...approval,replay:true});
    assert.deepEqual(oracle(),end);
    assert.equal(hash(readFileSync(path)),sha);
    assert.equal(inspectMainReceiptBindingPeerFixture(peer),identity);
    const currentLease=fstatSync(leaseFd,{bigint:true});
    assert.equal(currentLease.dev,lease.dev);
    assert.equal(currentLease.ino,lease.ino);
    return;
  }
  await verifySameGenerationApprovalWriteFault({fixtureTest,scenario,grant,writer,execute,replay,seededRequest,
    path,identity,leaseFd,oracle,after,committedSha});
}

async function verifySameGenerationApprovalWriteFault({fixtureTest,scenario,grant,writer,execute,replay,seededRequest,
  path,identity,leaseFd,oracle,after,committedSha}){
  let injected=false,headUpdated=false,insideSecond=false;
  const now=performance.now.bind(performance),tick=process.hrtime.bigint.bind(process.hrtime);
  const exec=DatabaseSync.prototype.exec,prepare=DatabaseSync.prototype.prepare;
  const begin=fixtureTest.mock.method(DatabaseSync.prototype,'exec',function(sql,...args){
    const main=this.location('main')===path;
    if(main&&sql==='PRAGMA query_only=OFF; BEGIN IMMEDIATE'){
      if(scenario==='write-aba'){
        const other=new DatabaseSync(path);
        try{
          const previous=other.prepare('PRAGMA user_version').get().user_version;
          other.exec(`PRAGMA user_version=${previous+1}`);
          other.exec(`PRAGMA user_version=${previous}`);
          injected=true;
        }finally{other.close();}
      }
      if(scenario==='write-lease-loss'){
        const unlock=spawnSync('python3',['-c','import fcntl; fcntl.flock(3, fcntl.LOCK_UN)'],
          {stdio:['ignore','ignore','pipe',leaseFd]});
        assert.equal(unlock.status,0,String(unlock.stderr));
        injected=true;
      }
    }
    const output=exec.call(this,sql,...args);
    if(main&&sql==='PRAGMA query_only=OFF; BEGIN IMMEDIATE')insideSecond=true;
    if(main&&sql==='COMMIT'&&scenario==='write-commit-unknown'){
      injected=true;
      throw new Error('lost COMMIT result on approval');
    }
    return output;
  });
  const sql=fixtureTest.mock.method(DatabaseSync.prototype,'prepare',function(query){
    const statement=prepare.call(this,query),main=this.location('main')===path;
    if(main&&query.startsWith('UPDATE main.posta_freshness_head SET')&&['write-ttl','write-late-window'].includes(scenario)){
      return {run(...args){
        const result=statement.run(...args);
        assert.equal(result.changes,1);
        headUpdated=true;
        if(scenario==='write-ttl')injected=true;
        return result;
      }};
    }
    if(main&&headUpdated&&query===SESSION_USER_SQL&&scenario==='write-late-window'){
      return {get(...args){
        const result=statement.get(...args);
        injected=true;
        return result;
      }};
    }
    if(main&&insideSecond&&query===SESSION_USER_SQL&&scenario==='write-tenant'){
      return {get(...args){
        const result=statement.get(...args);
        assert.equal(result.tenant,'tenant');
        injected=true;
        return {...result,tenant:'foreign'};
      }};
    }
    return statement;
  });
  const op='"op":"confirmCommittedApproval"';
  const write=Socket.prototype.write,emit=Socket.prototype.emit;
  const outgoing=fixtureTest.mock.method(Socket.prototype,'write',function(data,...args){
    if(scenario==='write-authority-loss'&&Buffer.isBuffer(data)&&data.includes(op)){
      injected=true;
      process.kill(identity.authorityPid,'SIGKILL');
    }
    return write.call(this,data,...args);
  });
  const incoming=fixtureTest.mock.method(Socket.prototype,'emit',function(event,...args){
    const [chunk]=args;
    if(scenario==='write-ack-loss'&&event==='data'&&Buffer.isBuffer(chunk)&&chunk.includes(op)&&chunk.includes('"state":"CONFIRMED"')){
      injected=true;
      this.destroy();
      return true;
    }
    return emit.call(this,event,...args);
  });
  const ttl=scenario==='write-ttl'?fixtureTest.mock.method(performance,'now',()=>now()+(injected?5000:0)):null;
  const late=scenario==='write-late-window'?fixtureTest.mock.method(process.hrtime,'bigint',
    ()=>tick()+(injected?7_200_000_000_000n:0n)):null;
  const committed=['write-commit-unknown','write-authority-loss','write-ack-loss'].includes(scenario);
  try{
    if(committed)await assert.rejects(execute(writer),{status:503,indeterminate:true});
    else if(late)await assert.rejects(execute(writer),{status:503,message:'Janela de aprovação fechada durante a operação.'});
    else if(scenario==='write-tenant')await assert.rejects(execute(writer),{status:403});
    else await assert.rejects(execute(writer));
  }finally{
    late?.mock.restore();ttl?.mock.restore();incoming.mock.restore();outgoing.mock.restore();
    sql.mock.restore();begin.mock.restore();
  }
  assert.equal(injected,true);
  const end=oracle();
  if(committed){
    assert.equal(BigInt(end.head.position),BigInt(after.head.position)+1n);
    assert.equal(end.journal,after.journal+1);
    assert.equal(end.approvals,after.approvals+1);
    assert.equal(end.jobs,after.jobs);
    assert.deepEqual(end.receipts[0],after.receipts[0]);
    assert.equal(end.receipts[1].status,200);
  }else{
    assert.deepEqual(end,after);
    if(scenario!=='write-aba')assert.equal(hash(readFileSync(path)),committedSha);
  }
  await assert.rejects(execute(writer));
  await assert.rejects(replay(writer));
  await assert.rejects(replayMainReceiptSupervisorCommittedReviewFixture(grant,seededRequest));
}

async function verifySameGenerationApprovalInspection({fixtureTest,scenario,coordinator,supervisorSession,grant,
  reviewGrantId,prepared,peer,identity,leaseFd,canonical,binding,scope,path}){
  const issue=requestMainReceiptSupervisorApprovalInspectionGrantFixture;
  const inspect=inspectMainReceiptSupervisorApprovalInspectionGrantFixture;
  await assert.rejects(issue({...grant}));
  await assert.rejects(issue(grant,{seed:prepared.seed,ttlMs:20_000}));
  await assert.rejects(inspect(grant));
  if(scenario==='grant-legitimate'){
    const lease=fstatSync(leaseFd,{bigint:true});
    const now=performance.now.bind(performance);
    let offset=5001;
    const inspectionClock=fixtureTest.mock.method(performance,'now',()=>now()+offset);
    try{
      const [issued,duplicate]=await Promise.allSettled([issue(grant),issue(grant)]);
      if(issued.status==='rejected')throw issued.reason;
      assert.equal(duplicate.status,'rejected');
      const capability=issued.value;
      assert.deepEqual(capability,{});
      const {grantId,...status}=await inspect(capability);
      assert.match(grantId,/^[a-f0-9]{64}$/);
      assert.notEqual(grantId,reviewGrantId);
      assert.deepEqual(status,{parentGrantId:reviewGrantId,scope,binding,head:prepared.head,seed:prepared.seed,
        kind:'campaign-revision',ttlMs:5000,queryOnly:true,inspectionOnly:true,fixtureWriteOnly:false,scopeAvailable:false});
      await assert.rejects(inspect({...capability}));
      await assert.rejects(inspectMainReceiptSupervisorReviewWriteGrantFixture(capability));
      await assert.rejects(inspectMainReceiptSupervisorApprovalWriteGrantFixture(capability));
      await assert.rejects(requestMainReceiptSupervisorPreparedApprovalWriteGrantFixture(grant));
      await assert.rejects(executeMainReceiptSupervisorPreparedApprovalWriteFixture(capability));
      await assert.rejects(executeMainReceiptSupervisorApprovalWriteFixture(capability,coordinator,-1,{}));
      await assert.rejects(requestMainReceiptSupervisorApprovalWriteGrantFixture(supervisorSession,coordinator));
      assert.equal(inspectMainReceiptBindingPeerFixture(peer),identity);
      const currentLease=fstatSync(leaseFd,{bigint:true});
      assert.equal(currentLease.dev,lease.dev);
      assert.equal(currentLease.ino,lease.ino);
      assert.equal(lstatSync(path,{bigint:true}).ino.toString(),binding.mainIno);
      offset+=5001;
      await assert.rejects(inspect(capability));
      await assert.rejects(inspect(capability));
    }finally{inspectionClock.mock.restore();}
    return;
  }
  await verifyApprovalInspectionFault({fixtureTest,scenario,issue,grant,reviewGrantId,identity,leaseFd,canonical,path});
}

async function verifyApprovalInspectionFault({fixtureTest,scenario,issue,grant,reviewGrantId,identity,leaseFd,canonical,path}){
  let intercepted=false,delivered=false,auditCrossed=false;
  const op='"op":"beginPreparedApprovalInspection"';
  const write=Socket.prototype.write,emit=Socket.prototype.emit,now=performance.now.bind(performance);
  const outgoing=fixtureTest.mock.method(Socket.prototype,'write',function(data,...args){
    if(!Buffer.isBuffer(data)||!data.includes(op))return write.call(this,data,...args);
    intercepted=true;
    const frame=JSON.parse(data);
    if(scenario==='grant-session')frame.sessionId=randomUUID().replaceAll('-','');
    if(scenario==='grant-head')frame.predecessor.snapshot='0'.repeat(64);
    if(scenario==='grant-authority-loss')process.kill(identity.authorityPid,'SIGKILL');
    if(scenario==='grant-lease-loss'){
      const unlock=spawnSync('python3',['-c','import fcntl; fcntl.flock(3, fcntl.LOCK_UN)'],
        {stdio:['ignore','ignore','pipe',leaseFd]});
      assert.equal(unlock.status,0,String(unlock.stderr));
    }
    return write.call(this,Buffer.from(canonical(frame)),...args);
  });
  const incoming=fixtureTest.mock.method(Socket.prototype,'emit',function(event,...args){
    const [chunk]=args;
    if(event==='data'&&Buffer.isBuffer(chunk)&&chunk.includes(op)){
      delivered=true;
      const reply=JSON.parse(chunk);
      assert.match(reply.wallUnixNs,/^[1-9][0-9]{14,18}$/);
      assert.notEqual(reply.grantId,reviewGrantId);
      if(scenario==='grant-seed')reply.seed.requestDigest='0'.repeat(64);
      if(scenario==='grant-clock')reply.wallUnixNs=String(BigInt(reply.wallUnixNs)+1_000_000_000_000n);
      args[0]=Buffer.from(canonical(reply));
    }
    return emit.call(this,event,...args);
  });
  let deadlineClock,sessionClock,sql;
  if(scenario==='grant-timeout'){
    deadlineClock=fixtureTest.mock.method(performance,'now',()=>now()+(delivered?5000:0));
  }
  if(scenario==='grant-clock'){
    const tick=process.hrtime.bigint.bind(process.hrtime),prepare=DatabaseSync.prototype.prepare;
    sessionClock=fixtureTest.mock.method(process.hrtime,'bigint',()=>tick()+(auditCrossed?1_000_000_000_000n:0n));
    sql=fixtureTest.mock.method(DatabaseSync.prototype,'prepare',function(query){
      if(delivered&&query==='PRAGMA main.data_version'&&this.location('main')===path)auditCrossed=true;
      return prepare.call(this,query);
    });
  }
  try{await assert.rejects(issue(grant),{status:503});}
  finally{
    sql?.mock.restore();sessionClock?.mock.restore();deadlineClock?.mock.restore();
    incoming.mock.restore();outgoing.mock.restore();
  }
  assert.equal(intercepted,true);
  if(['grant-seed','grant-timeout','grant-clock'].includes(scenario))assert.equal(delivered,true);
  if(scenario==='grant-clock')assert.equal(auditCrossed,true);
  await assert.rejects(issue(grant));
}

async function sealedSnapshot(from,to,integrateWal=false){
  const db=new DatabaseSync(from,{readOnly:true});
  try{await backup(db,to);}finally{db.close();}
  if(integrateWal){
    const writer=new DatabaseSync(to);
    try{
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=2');
      assert.equal(existsSync(to+'-wal'),true);
      assert.equal(writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,0);
    }finally{writer.close();}
  }
  chmodSync(to,0o444);
  return inspectReceiptMigrationSealedFile(to);
}

function publishFixtureAndWait(fd,value){
  assert(Number.isSafeInteger(fd)&&fd>2);
  writeFileSync(fd,JSON.stringify(value)+'\n');
  closeSync(fd);
  const release=Buffer.alloc(1);
  assert.equal(readSync(0,release,0,1,null),1);
  assert.equal(release.toString(),'\n');
}

async function verifyReceiptMigrationFixture(t,approvalScenario,sameGenerationScenario,readOnlyLease=false){
  const saved=Object.fromEntries(['NODE_ENV','POSTA_TEST_SLICE','AWS_LAMBDA_FUNCTION_NAME'].map(name=>[name,process.env[name]]));
  t.after(()=>{for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
  const history=await loadMigrations();
  const shortOwnerExpiry=Date.now()+1800000;
  const fd7=sameGenerationScenario==='fd7'?JSON.parse(process.env.POSTA_FD7_V4_TEST):undefined;
  const custody=readOnlyLease||fd7?.readOnlyLease===true;
  const planned=fd7??(sameGenerationScenario==='closed-projection'&&process.env.POSTA_TEST_ROOT_0018_FD!==undefined&&
    process.env.POSTA_TEST_REVISION_PLAN?JSON.parse(process.env.POSTA_TEST_REVISION_PLAN):undefined);
  const seededRequest=planned?{session:'a'.repeat(64),campaign:'campaign',operationId:planned.reviewId,payload:planned.review}:
    {session:sameGenerationScenario==='grant-clock'?'short-owner':'fixture-session',
    campaign:'campaign',operationId:randomUUID(),payload:{
    action:'review',purpose:'Cursos',windowStart:new Date(Date.now()+60000).toISOString(),
    windowEnd:new Date(Date.now()+3600000).toISOString(),
  }};
  const {authorityId:seededAuthorityId,requestDigest}=describeCampaignRevisionReceiptRequest({
    installationId:operationalV2AuthorityFixtureIdentity.installationId,storeId:'main',tenant:'tenant',actor:'actor',
    campaign:seededRequest.campaign,operationId:seededRequest.operationId,payload:seededRequest.payload,
  });
  const seededReview={ownerEmail:'owner@example.invalid',actor:'actor',campaign:seededRequest.campaign,
    operationId:seededRequest.operationId,requestDigest};
  let seededApproval;
  const seedApprovals=db=>{
    const now=Date.now(),created=new Date(now).toISOString();
    const original=JSON.parse(db.prepare("SELECT data FROM entities WHERE id='campaign' AND tenant='tenant'").get().data);
    const approvals=createCampaignApprovalOperations(parseStoredCampaign);
    const store=operationalScheduleStore(db);
    const scenario=approvalScenario;
    const campaign=`approve-${scenario}`,contact=`contact-${campaign}`,email=`${campaign}@example.invalid`;
    db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)')
      .run(contact,'tenant',email,'Pessoa','Aprovação','subscribed',1,'fixture',created);
    const content={...original,audienceMode:'fixed',audienceName:'Público E2',audienceEmails:[email],segment:''};
    db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)').run(campaign,'tenant','campaigns',JSON.stringify(content),created);
    const expired=scenario==='certain-expired';
    const window={purpose:'Cursos',windowStart:new Date(now-180000).toISOString(),
      windowEnd:new Date(now+(expired?-60000:3600000)).toISOString()};
    const reviewArgs={tenant:'tenant',actor:'actor',campaign,...window,now:now-300000};
    const initialRevision=approvals.createCampaignRevisionInTransaction(store,reviewArgs).id;
    let revision=initialRevision;
    if(scenario==='stale'||scenario==='revision-mismatch'){
      const latest=approvals.createCampaignRevisionInTransaction(store,{...reviewArgs,now:now-299999});
      if(scenario==='revision-mismatch')revision=latest.id;
    }
    if(scenario==='audience')db.prepare('UPDATE contacts SET name=? WHERE tenant=? AND id=?').run('Pessoa alterada','tenant',contact);
    if(scenario==='suppression'){
      const revisionState=db.prepare('SELECT invalidated_at FROM campaign_revisions WHERE id=?').get(revision);
      assert.equal(revisionState.invalidated_at,null);
      db.prepare('INSERT INTO suppressions(tenant,email,created) VALUES(?,?,?)').run('tenant',email,created);
    }
    const payload={action:'approve',revision},operationId=randomUUID();
    const request={session:scenario==='tenant'?'foreign-owner':'fixture-session',campaign,operationId,payload};
    const identity=describeCampaignRevisionReceiptRequest({installationId:operationalV2AuthorityFixtureIdentity.installationId,
      storeId:'main',tenant:'tenant',actor:'actor',campaign,operationId,payload});
    const pin={ownerEmail:'owner@example.invalid',actor:'actor',campaign,operationId,requestDigest:identity.requestDigest,action:'approve',revision};
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(`posta_fixture_e2_approval_seed:${operationId}`,JSON.stringify(pin));
    seededApproval={request,pin,seed:{operationId,...identity,revision},otherRevision:initialRevision};
  };
  const serviceSourceFd=process.env.POSTA_TEST_SERVICE_0018_SOURCE_FD;
  let f,oldPin,sourcePin,source,confirmedDonorHead,keepServiceOriginals=false;
  if(serviceSourceFd!==undefined){
    const native=process.env.POSTA_NATIVE_F1A_TEST==='1'&&sameGenerationScenario?.startsWith('native-f1a-');
    if(!native&&!fd7)assert.equal(sameGenerationScenario,'closed-projection');
    if(fd7)assert.equal(fd7.readOnlyLease,true);
    assert.deepEqual([process.getuid(),process.geteuid(),process.getgid(),process.getegid()],[23101,23101,23101,23101]);
    process.env.NODE_ENV='test';
    process.env.POSTA_TEST_SLICE='1';
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    const sourceFd=Number(serviceSourceFd),configFd=Number(process.env.POSTA_TEST_SERVICE_0018_CONFIG_FD);
    assert(Number.isSafeInteger(sourceFd)&&sourceFd>2&&Number.isSafeInteger(configFd)&&configFd>2&&sourceFd!==configFd);
    const input=JSON.parse(readFileSync(configFd,'ascii'));
    const donorStamp=()=>{
      const info=fstatSync(sourceFd,{bigint:true});
      assert(info.isFile());
      const fields=['dev','ino','uid','gid','mode','size','nlink','mtimeNs','ctimeNs'];
      return Object.fromEntries(fields.map(name=>[name,String(info[name])]));
    };
    const expectedStamp=Object.fromEntries(Object.keys(donorStamp()).map(name=>[name,input.donor[name]]));
    assert.deepEqual(donorStamp(),expectedStamp);
    const fdInfo=readFileSync(`/proc/self/fdinfo/${sourceFd}`,'ascii');
    const flags=/^flags:\s*([0-7]+)$/m.exec(fdInfo);
    assert(flags);
    assert.equal(parseInt(flags[1],8)&3,0);
    const size=Number(input.donor.size);
    assert(Number.isSafeInteger(size)&&size>=512&&size<=64*1024*1024);
    const bytes=Buffer.alloc(size);
    for(let offset=0;offset<bytes.length;){
      const count=readSync(sourceFd,bytes,offset,bytes.length-offset,offset);
      assert(count>0);
      offset+=count;
    }
    assert.deepEqual(donorStamp(),expectedStamp);
    closeSync(configFd);
    closeSync(sourceFd);
    assert.equal(hash(bytes),input.donor.sha256,'independent sealed 0018 donor hash mismatch');
    const root=mkdtempSync(native&&sameGenerationScenario!=='native-f1a-systemd'?
      '/tmp/posta-main-v3-':'/run/posta-closed-e2-service-originals/posta-main-v3-');
    t.after(()=>{if(!keepServiceOriginals)rmSync(root,{recursive:true,force:true});});
    const sourcePath=join(root,'selected-source.sqlite');
    writeFileSync(sourcePath,bytes,{flag:'wx',mode:0o444});
    sourcePin=inspectReceiptMigrationSealedFile(sourcePath);
    assert.equal(sourcePin.sha256,input.donor.sha256);
    assert.notDeepEqual([sourcePin.dev,sourcePin.ino],[input.donor.dev,input.donor.ino]);
    source={...input.source,integrityKey:Buffer.from(input.source.integrityKey,'hex')};
    confirmedDonorHead=input.oldHead;
    f={root,calls:[]};
  }else{
  f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,revisionIdentity:true,
    beforeSeal(db){
      seedMigrationLedger(db,history);
      db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('posta_fixture_c3a_review_seed',JSON.stringify(seededReview));
      const tenant=db.prepare('INSERT INTO tenants VALUES(?,?,?,?)');
      tenant.run('foreign','Foreign',0,'{}');
      tenant.run('demo-review','Demo',1,'{}');
      const user=db.prepare('INSERT INTO users VALUES(?,?,?,?,?)'),session=db.prepare('INSERT INTO sessions VALUES(?,?,?)');
      for(const [id,workspace,email] of [
        ['alternate-owner','tenant','alternate@example.invalid'],['foreign-owner','foreign','OWNER@example.invalid'],
        ['demo-owner','demo-review','Owner@example.invalid'],
      ]){
        user.run(id,workspace,email,id,'synthetic');
        session.run(id,id,9999999999999);
      }
      session.run('expired-owner','actor',1);
      session.run('short-owner','actor',shortOwnerExpiry);
      if(planned||process.env.POSTA_TEST_ROOT_0018_FD!==undefined&&process.env.POSTA_TEST_SELECTED_INSPECTION==='1'){
        user.run('case-peer','tenant','oWNER@example.invalid','Case Peer','synthetic');
        session.run('a'.repeat(64),'actor',shortOwnerExpiry);
        session.run('b'.repeat(64),'foreign-owner',shortOwnerExpiry);
        session.run('c'.repeat(64),'case-peer',shortOwnerExpiry);
        session.run('d'.repeat(64),'actor',1);
        session.run('e'.repeat(64),'actor',shortOwnerExpiry);
      }
      if(approvalScenario)seedApprovals(db);
    }});
  t.after(()=>f.close());
  oldPin=await sealedSnapshot(f.mainPath,join(f.root,'old-unconfirmed-for-handover.sqlite'));
  const runtime=await f.load(),session=createMainV3Supervisor(runtime);
  try{
    const committed=await executeOperationalMainOperation(runtime,session,'consent-grant',{contact:'c',purpose:'marketing',actor:'actor',evidence:'synthetic fixture'});
    assert.equal(committed.confirmed,true);
    assert.equal(runtime.status().headPosition,'1');
    assert.equal(f.confirmedOperationCounts().total,1);
  }finally{
    closeOperationalSupervisorSession(session);
    runtime.close();
  }
  sourcePin=await sealedSnapshot(f.mainPath,join(f.root,'selected-source.sqlite'),true);
  const anchor=parseMainCheckpointAnchor(readFileSync(join(f.credentialDirectory,'posta-intake-main-anchor')));
  const fields=['installationId','tenantId','storeId','generationId','epochId','policyVersion','maxRows','maxBytes','maxJournalEntries','genesis'];
  source={...Object.fromEntries(fields.map(name=>[name,anchor[name]])),
    integrityKey:readFileSync(join(f.credentialDirectory,'posta-intake-main-integrity-key'))};
  }
  const targetKey=Buffer.alloc(32,51);
  t.after(()=>{source.integrityKey.fill(0);targetKey.fill(0);});
  const target={installationId:source.installationId,tenantId:source.tenantId,storeId:source.storeId,generationId:'receipt-generation',
    epochId:'receipt-epoch',policyVersion:source.policyVersion,maxRows:source.maxRows,maxBytes:source.maxBytes,integrityKey:targetKey};
  const plan=describeMainReceiptMigrationPlan({sourceSchemaVersion:'0018',targetSchemaVersion:'0019'});
  const oldDb=new DatabaseSync(`file:${sourcePin.path}?mode=ro&immutable=1`,{readOnly:true});
  let oldHead,evidence,inspectionRevision;
  try{
    oldHead={...oldDb.prepare(headQuery).get()};
    if(sameGenerationScenario==='native-f1a-systemd'&&process.env.POSTA_TEST_SELECTED_INSPECTION==='1'){
      const rows=oldDb.prepare("SELECT id FROM campaign_revisions WHERE tenant='tenant' AND campaign='campaign'").all();
      assert.equal(rows.length,1);
      inspectionRevision=rows[0].id;
    }
    if(confirmedDonorHead)assert.deepEqual(oldHead,confirmedDonorHead,'independently confirmed 0018 head mismatch');
    evidence=await proveMainReceiptMigrationCandidate({source:{...source,db:oldDb,assertFence:()=>true},target,expectedHead:oldHead,plan});
  }finally{oldDb.close();}
  if(serviceSourceFd===undefined){
    const authorityHead=await f.client.observeHead({
      expectedVersion:oldHead.version,previousPosition:oldHead.position,previousCommitment:oldHead.commitment,
    });
    assert.equal(authorityHead.transport,'RESPONSE_RECEIVED');
    assert.equal(authorityHead.remoteState,'CONFIRMED');
    if(process.env.POSTA_TEST_ROOT_0018_FD!==undefined){
      assert.equal(sameGenerationScenario,'closed-projection');
      assert.equal(process.geteuid(),0);
      publishFixtureAndWait(Number(process.env.POSTA_TEST_ROOT_0018_FD),{donor:sourcePin,oldHead,
        source:{...source,integrityKey:source.integrityKey.toString('hex')}});
      assert.deepEqual(inspectReceiptMigrationSealedFile(sourcePin.path),sourcePin);
      return;
    }
  }
  async function signFixtureHandover(snapshot,handoverTarget=target){
    process.env.NODE_ENV='production';
    process.env.AWS_LAMBDA_FUNCTION_NAME='receipt-candidate-authority-fixture';
    try{
      return await createOperationalV2AuthorityFixture({genesisIntegrityKey:handoverTarget.integrityKey,handoverOverrides:{
        oldGenerationId:source.generationId,oldEpochId:source.epochId,newGenerationId:handoverTarget.generationId,newEpochId:handoverTarget.epochId,
        oldHead,newGenesis:{position:'0',version:String(BigInt(oldHead.version)+1n),snapshot,commitment:'0'.repeat(64)},
      }});
    }finally{
      process.env.NODE_ENV='test';
      delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    }
  }
  const signed=await signFixtureHandover(evidence.target.projectedRoot);
  const outputDirectory=join(f.root,'candidate'),input={source,target,sourcePin,outputDirectory,plan,evidence,
    verifiedHandover:signed.verifiedHandover,assertFence:()=>true};

  let materialized;
  const candidate=async()=>materialized??=await materializeMainReceiptMigrationCandidate(input);

  function expectedProjection(built,evidence,handoverSha256){
    const externalPin={protocol:'POSTA_MAIN_RECEIPT_CANDIDATE_EXTERNAL_PIN_V1',version:1,
      completeSha256:built.materialDigests.find(({name})=>name===marker).sha256,
      anchorSha256:built.materialDigests.find(({name})=>name===anchorName).sha256};
    const image=(side,file,head)=>({identity:side.identity,file,head,schemaHash:side.schemaHash,
      indexCatalogHash:side.indexCatalogHash});
    return {
      protocol:'POSTA_MAIN_RECEIPT_CLOSED_PROJECTION_V1',version:1,mode:'CLOSED',
      sourceSchemaVersion:'0018',targetSchemaVersion:'0019',planSha256:plan.planSha256,
      source:image(evidence.source,sourcePin,oldHead),target:image(evidence.target,built.targetFile,built.genesis),
      handoverSha256,externalPin,
      materialDigests:built.materialDigests,e2MaterialsSha256:built.e2MaterialsSha256,
      authorityCurrent:false,selectionActive:false,scopeAvailable:false,activationPermitted:false,
    };
  }

  if(sameGenerationScenario==='closed-projection'){
    const calls=[...f.calls];
    const built=await candidate();
    const expected=expectedProjection(built,evidence,signed.verifiedHandover.digest);
    const {externalPin}=expected;
    const encode=value=>JSON.stringify(value)+'\n';
    const digest=value=>hash(encode(value));
    const selectionPin=value=>({protocol:'POSTA_MAIN_RECEIPT_CLOSED_PROJECTION_PIN_V1',version:1,
      projectionSha256:digest(value)});
    let count=0;
    const pin=(value,mode=0o444)=>{
      const path=join(f.root,`fixture-closed-pin-${++count}`);
      writeFileSync(path,encode(value),{mode,flag:'wx'});
      return {path,fd:openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW)};
    };
    const readImage=file=>{
      const db=new DatabaseSync(`file:${file.path}?mode=ro&immutable=1`,{readOnly:true});
      try {
        return {seal:inspectReceiptMigrationSealedFile(file.path),head:{...db.prepare(headQuery).get()},
          journal:db.prepare('SELECT * FROM posta_freshness_log ORDER BY length(position),position').all(),
          jobs:db.prepare('SELECT count(*) AS count FROM jobs').get().count};
      }finally{db.close();}
    };
    const before=[sourcePin,built.targetFile].map(readImage);
    const parentPin=pin(externalPin);
    const substitutedHandover={...input.verifiedHandover,digest:'e'.repeat(64)};
    let duringFence=()=>{loaderInput.verifiedHandover=substitutedHandover;};
    const loaderInput={...input,assertFence(){
      duringFence();
      return true;
    }};
    const original=await loadMainReceiptCandidateContextFixture(loaderInput,parentPin.fd);
    assert.equal(loaderInput.verifiedHandover,substitutedHandover);
    duringFence=()=>{};
    t.after(()=>closeMainReceiptCandidateContextFixture(original));
    const rejects=(value=selectionPin(expected),mode=0o444,context=original)=>{
      const {fd}=pin(value,mode);
      assert.throws(()=>openClosedMainReceiptProjectionFixture(context,fd));
      assert.throws(()=>fstatSync(fd),{code:'EBADF'});
    };
    const forkFile=(side,key,value)=>({...expected,[side]:{...expected[side],file:{...expected[side].file,[key]:value}}});
    const forkHead=(side,key,value)=>({...expected,[side]:{...expected[side],head:{...expected[side].head,[key]:value}}});
    rejects(selectionPin(forkFile('source','ino',built.targetFile.ino)));
    rejects(selectionPin(forkFile('target','ino',sourcePin.ino)));
    for(const side of ['source','target']){
      for(const key of ['position','version','commitment','snapshot']){
        rejects(selectionPin(forkHead(side,key,key==='position'||key==='version'?'99':'f'.repeat(64))));
      }
    }
    rejects(selectionPin({...expected,planSha256:'f'.repeat(64)}));
    rejects(selectionPin({...expected,handoverSha256:substitutedHandover.digest}));
    rejects(selectionPin({...expected,materialDigests:expected.materialDigests.slice(1)}));
    rejects(externalPin);
    rejects(selectionPin(expected),0o600);
    rejects(selectionPin(expected),0o444,{...original});
    assert.throws(()=>openClosedMainReceiptProjectionFixture(original,parentPin.fd));
    assert.throws(()=>openClosedMainReceiptProjectionFixture({...original},parentPin.fd));
    assert.equal(inspectMainReceiptCandidateContextFixture(original).profile.mainIno,built.targetFile.ino);
    const firstPin=pin(selectionPin(expected)),projection=openClosedMainReceiptProjectionFixture(original,firstPin.fd);
    try {
      assert.throws(()=>openClosedMainReceiptProjectionFixture(original,firstPin.fd));
      await assert.rejects(loadMainReceiptCandidateContextFixture(input,firstPin.fd));
      const proof=inspectClosedMainReceiptProjectionFixture(projection);
      assert.equal(proof.projectionSha256,digest(expected));
      assert.deepEqual(JSON.parse(encode(proof.observation)),expected);
      assert.equal(proof.observation.materialDigests.length,7);
      if(process.env.POSTA_TEST_SERVICE_CLOSED_E2_FD!==undefined){
        const fd=Number(process.env.POSTA_TEST_SERVICE_CLOSED_E2_FD);
        assert(Number.isSafeInteger(fd)&&fd>2);
        assert.deepEqual([process.getuid(),process.geteuid(),process.getgid(),process.getegid()],[23101,23101,23101,23101]);
        publishFixtureAndWait(fd,{projection:encode(proof.observation),projectionSha256:proof.projectionSha256,
          projectionPin:encode({protocol:'POSTA_MAIN_RECEIPT_CLOSED_PROJECTION_PIN_V1',version:1,
            projectionSha256:proof.projectionSha256})});
        assert.deepEqual([sourcePin,built.targetFile].map(readImage),before);
        assert.deepEqual(f.calls,calls);
        keepServiceOriginals=true;
        return;
      }
      if(process.env.POSTA_TEST_PROVE_NATIVE_CLOSED_E2==='1'){
        const native=spawnSync('/usr/bin/python3',['-I','-B','/workspace/tests/linux/probe-operational-closed-e2-preopen.py'],{
          input:JSON.stringify({projection:encode(proof.observation),projectionSha256:proof.projectionSha256,
            projectionPin:encode({protocol:'POSTA_MAIN_RECEIPT_CLOSED_PROJECTION_PIN_V1',version:1,
              projectionSha256:proof.projectionSha256})}),encoding:'utf8',timeout:30000,
        });
        assert.equal(native.status,0,native.stderr||String(native.error));
        assert.deepEqual([sourcePin,built.targetFile].map(readImage).map(({seal,...data})=>({sha256:seal.sha256,...data})),
          before.map(({seal,...data})=>({sha256:seal.sha256,...data})));
        assert.deepEqual(f.calls,calls);
        t.diagnostic(`POSTA_NATIVE_CLOSED_E2 ${JSON.stringify(JSON.parse(native.stdout))}`);
        return;
      }
      if(process.env.POSTA_TEST_EXPORT_CLOSED_PROJECTION_PIN==='1'){
        t.diagnostic(`POSTA_CLOSED_E2_PIN ${JSON.stringify({protocol:'POSTA_MAIN_RECEIPT_CLOSED_PROJECTION_PIN_V1',
          version:1,projectionSha256:proof.projectionSha256})}`);
      }
      assert.throws(()=>inspectClosedMainReceiptProjectionFixture({...projection}));
      duringFence=()=>{
        duringFence=()=>{};
        chmodSync(firstPin.path,0o600);
        writeFileSync(firstPin.path,encode({...selectionPin(expected),projectionSha256:'f'.repeat(64)}));
        chmodSync(firstPin.path,0o444);
      };
      assert.throws(()=>inspectClosedMainReceiptProjectionFixture(projection));
      assert.throws(()=>fstatSync(firstPin.fd),{code:'EBADF'});
      assert.equal(inspectMainReceiptCandidateContextFixture(original).profile.mainIno,built.targetFile.ino);
    }finally{closeClosedMainReceiptProjectionFixture(projection);}
    assert.deepEqual([sourcePin,built.targetFile].map(readImage),before);
    assert.deepEqual(f.calls,calls);

    const replacement=pin(selectionPin(expected)),late=openClosedMainReceiptProjectionFixture(original,replacement.fd);
    const moved=join(f.root,'original-frozen-candidate.sqlite');
    renameSync(built.targetFile.path,moved);
    try {
      copyFileSync(moved,built.targetFile.path);
      chmodSync(built.targetFile.path,0o444);
      assert.equal(hash(readFileSync(built.targetFile.path)),built.targetFile.sha256);
      assert.throws(()=>inspectClosedMainReceiptProjectionFixture(late));
      assert.throws(()=>fstatSync(replacement.fd),{code:'EBADF'});
      assert.throws(()=>inspectMainReceiptCandidateContextFixture(original));
    }finally{
      unlinkSync(built.targetFile.path);
      renameSync(moved,built.targetFile.path);
      closeClosedMainReceiptProjectionFixture(late);
    }
    assert.deepEqual([sourcePin,built.targetFile].map(readImage).map(({seal,...data})=>({sha256:seal.sha256,...data})),
      before.map(({seal,...data})=>({sha256:seal.sha256,...data})));
    assert.deepEqual(f.calls,calls);
    return;
  }

  if(!approvalScenario&&!sameGenerationScenario)await t.test('opens only the externally pinned E2 candidate inode for read-only inspection',async()=>{
    const authorityCalls=[...f.calls];
    const built=await candidate();
    const canonicalPin={
      protocol:'POSTA_MAIN_RECEIPT_CANDIDATE_EXTERNAL_PIN_V1',version:1,
      completeSha256:hash(readFileSync(join(outputDirectory,marker))),
      anchorSha256:hash(readFileSync(join(outputDirectory,anchorName))),
    };
    let pinIndex=0;
    const pinFd=(override={},mode=0o444)=>{
      const path=join(f.root,`fixture-f0-pin-${++pinIndex}`);
      writeFileSync(path,JSON.stringify({...canonicalPin,...override})+'\n',{mode,flag:'wx'});
      return openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    };
    const assertClosed=fd=>assert.throws(()=>fstatSync(fd),{code:'EBADF'});
    const rejects=async(override={},pin=pinFd())=>{
      await assert.rejects(loadMainReceiptCandidateContextFixture({...input,...override},pin));
      assertClosed(pin);
    };
    const pin=pinFd(),context=await loadMainReceiptCandidateContextFixture(input,pin);
    try{
      const status=inspectMainReceiptCandidateContextFixture(context);
      assert.deepEqual(status.head,signed.verifiedHandover.payload.newGenesis);
      assert.equal(status.schemaHash,evidence.target.schemaHash);
      assert.equal(status.indexCatalogHash,evidence.target.indexCatalogHash);
      assert.deepEqual(status.profile,{
        kind:'MAIN',schemaVersion:'0019',businessCatalogueSha256:plan.targetBusinessCatalogue,
        ...evidence.target.identity,mainDev:built.targetFile.dev,mainIno:built.targetFile.ino,e2MaterialsSha256:built.e2MaterialsSha256,
      });
      assert.equal(status.scopeAvailable,false);
      assert.equal(status.activationPermitted,false);
      assert.equal(status.authorityCurrent,false);
      assert.throws(()=>inspectMainReceiptCandidateContextFixture({...context}));
      assert.deepEqual(inspectReceiptMigrationSealedFile(built.targetFile.path),built.targetFile);

      const link=join(outputDirectory,'candidate-link.json'),originalLink=readFileSync(link);
      chmodSync(link,0o600);
      writeFileSync(link,Buffer.concat([originalLink.subarray(0,-1),Buffer.from(' ')]));
      chmodSync(link,0o400);
      try{
        assert.throws(()=>inspectMainReceiptCandidateContextFixture(context));
        assertClosed(pin);
      }finally{
        chmodSync(link,0o600);writeFileSync(link,originalLink);chmodSync(link,0o400);
      }
    }finally{closeMainReceiptCandidateContextFixture(context);}

    await rejects({},pinFd({anchorSha256:'8'.repeat(64)}));
    await rejects({},pinFd({completeSha256:'8'.repeat(64)}));
    await rejects({},pinFd({version:2}));
    await rejects({},pinFd({},0o600));
    await rejects({sourcePin:oldPin});
    await rejects({target:{...target,epochId:'foreign-fixture-epoch'}});
    const conflicting=await signFixtureHandover('9'.repeat(64));
    await rejects({verifiedHandover:conflicting.verifiedHandover});

    const savedMarker=join(f.root,'f0-saved-marker');
    renameSync(join(outputDirectory,marker),savedMarker);
    try{await rejects();}finally{renameSync(savedMarker,join(outputDirectory,marker));}

    const sidecar=sourcePin.path+'-wal';
    writeFileSync(sidecar,'residual fixture WAL',{flag:'wx',mode:0o600});
    try{await rejects();}finally{unlinkSync(sidecar);}

    const copied=join(f.root,'f0-copied-bundle');
    cpSync(outputDirectory,copied,{recursive:true});
    chmodSync(copied,0o700);
    const copiedPin=inspectReceiptMigrationSealedFile(join(copied,'candidate-main.sqlite'));
    assert.equal(copiedPin.sha256,built.targetFile.sha256);
    assert.notDeepEqual([copiedPin.dev,copiedPin.ino],[built.targetFile.dev,built.targetFile.ino]);
    await rejects({outputDirectory:copied});
    assert.deepEqual(inspectReceiptMigrationSealedFile(built.targetFile.path),built.targetFile);
    assert.deepEqual(f.calls,authorityCalls);
  });

  let pinIndex=0;
  async function setup(label,base=input){
    const outputDirectory=join(f.root,label);
    const selected={...base,outputDirectory};
    const built=await materializeMainReceiptMigrationCandidate(selected);
    const directory=activationDir(outputDirectory),leasePath=join(directory,'lease');
    mkdirSync(directory,{mode:0o700});
    writeFileSync(leasePath,'',{mode:0o600,flag:'wx'});
    const backupPath=join(f.root,`${label}-backup.sqlite`);
    copyFileSync(built.targetFile.path,backupPath);
    chmodSync(backupPath,0o444);
    const backupPin=inspectReceiptMigrationSealedFile(backupPath);
    const pin={
      protocol:'POSTA_MAIN_RECEIPT_CANDIDATE_EXTERNAL_PIN_V1',version:1,
      completeSha256:hash(readFileSync(join(outputDirectory,marker))),
      anchorSha256:hash(readFileSync(join(outputDirectory,anchorName))),
    };
    const openF0=async()=>{
      const path=join(f.root,`f1a-pin-${++pinIndex}`);
      writeFileSync(path,JSON.stringify(pin)+'\n',{mode:0o444,flag:'wx'});
      return loadMainReceiptCandidateContextFixture(selected,openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW));
    };
    const leaseFd=(mode=constants.O_RDWR)=>{
      const fd=openSync(leasePath,mode|constants.O_NOFOLLOW);
      const acquired=spawnSync('python3',['-c',flockHelper],{stdio:['ignore','ignore','pipe',fd]});
      assert.equal(acquired.status,0,String(acquired.stderr));
      return fd;
    };
    return {selected,built,directory,leasePath,backupPin,openF0,leaseFd};
  }
  const assertClosed=fd=>assert.throws(()=>fstatSync(fd),{code:'EBADF'});

  async function verifyCompoundReviewSession(fixtureTest,helloFirst,write=false,effect=null){
    const approval=effect===approvalScenario?seededApproval:undefined;
    const sameGeneration=Boolean(sameGenerationScenario);
    const rawFacet=sameGenerationScenario==='raw-c2'||sameGenerationScenario==='grant-raw-c2';
    // Both lease-loss vectors also run with read-only custody in this process.
    // Each fixture needs its own generation, keeping the one-launch guard intact.
    const leaseVariant=readOnlyLease&&['lease-loss','write-lease-loss'].includes(sameGenerationScenario)?'ro-':'';
    const label=sameGeneration?`e2-review-approve-${leaseVariant}${sameGenerationScenario}`:
      approval?`e2-approve-${effect}`:effect?`c3c2c2-${effect}`:write?'c3c2c1-write':helloFirst?'c3c2b-hello':'c3c2b-review';
    const compoundTarget={...target,generationId:label,epochId:label,integrityKey:Buffer.alloc(32,approval?70+approvalModes.indexOf(effect):write?58:helloFirst?57:56)};
    fixtureTest.after(()=>compoundTarget.integrityKey.fill(0));
    const compoundSource=new DatabaseSync(`file:${sourcePin.path}?mode=ro&immutable=1`,{readOnly:true});
    let compoundEvidence;
    try{
      compoundEvidence=await proveMainReceiptMigrationCandidate({
        source:{...source,db:compoundSource,assertFence:()=>true},target:compoundTarget,expectedHead:oldHead,plan,
      });
    }finally{compoundSource.close();}
    const {verifiedHandover,artifacts}=await signFixtureHandover(compoundEvidence.target.projectedRoot,compoundTarget);
    const bundle=await setup(custody?'candidate':label,{
      ...input,target:compoundTarget,evidence:compoundEvidence,verifiedHandover,
    });
    const f0=await bundle.openF0();
    let projection,native;
    if(custody){
      const expected=expectedProjection(bundle.built,compoundEvidence,verifiedHandover.digest);
      const projectionSha256=hash(JSON.stringify(expected)+'\n');
      const pin=join(f.root,'activation-projection-pin');
      writeFileSync(pin,JSON.stringify({protocol:'POSTA_MAIN_RECEIPT_CLOSED_PROJECTION_PIN_V1',
        version:1,projectionSha256})+'\n',{flag:'wx',mode:0o444});
      const closed=openClosedMainReceiptProjectionFixture(f0,openSync(pin,constants.O_RDONLY|constants.O_NOFOLLOW));
      try{
        const verified=inspectClosedMainReceiptProjectionFixture(closed);
        projection={projection:JSON.stringify(verified.observation)+'\n',sha256:verified.projectionSha256};
      }finally{closeClosedMainReceiptProjectionFixture(closed);}
      // Each protocol must reject the other's descriptor before consuming F0.
      for(const [prepare,mode] of [[prepareCompoundReceiptActivationFixture,constants.O_RDONLY],
        [prepareReadOnlyLeaseCompoundReceiptActivationFixture,constants.O_RDWR]]){
        const mismatched=bundle.leaseFd(mode);
        assert.throws(()=>prepare({candidate:bundle.selected,context:f0,leaseFd:mismatched,backupPin:bundle.backupPin}));
        assertClosed(mismatched);
        assert.equal(permissions(bundle.built.targetFile.path),0o444);
        assert.equal(existsSync(join(bundle.directory,intentName)),false);
      }
    }
    const leaseFd=bundle.leaseFd(custody?constants.O_RDONLY:constants.O_RDWR);
    const path=bundle.built.targetFile.path;
    const intentPath=join(bundle.directory,intentName),terminalPath=join(bundle.directory,terminalName);
    const authorityCalls=[...f.calls];
    let preview,peer,activated,possession,coordinator,supervisorSession;
    try{
      const prepare=custody?prepareReadOnlyLeaseCompoundReceiptActivationFixture:prepareCompoundReceiptActivationFixture;
      preview=prepare({candidate:bundle.selected,context:f0,leaseFd,backupPin:bundle.backupPin});
      assert.throws(()=>inspectMainReceiptCandidateContextFixture(f0));
      assert.throws(()=>inspectCompoundReceiptActivationFixture({...preview}));
      assert.equal(permissions(path),0o444);
      assert.equal(existsSync(intentPath)||existsSync(terminalPath),false);
      const {instance,scope,binding,profileSha256,predecessor,intentSha256}=inspectCompoundReceiptActivationFixture(preview);
      if(custody){
        const stdio=Array(25).fill('ignore'),owned=[];
        try{
          stdio.fill('pipe',0,3);
          stdio[24]=leaseFd;
          for(const [slot,file] of [[4,path],[5,bundle.backupPin.path],[9,sourcePin.path]]){
            stdio[slot]=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);
            owned.push(stdio[slot]);
          }
          const probe=spawnSync('python3',['-I','-B','tests/linux/probe-receipt-activation-v3.py'],{
            stdio,encoding:'utf8',timeout:30000,input:JSON.stringify({...projection,backup:bundle.backupPin,instance}),
          });
          assert.equal(probe.status,0,probe.stderr);
          native=JSON.parse(probe.stdout);
          assert.equal(native.profileSha256,profileSha256);
          assert.equal(hash(native.intent),intentSha256);
          assert.equal(hash(native.terminal),binding.bindingSha256);
          assert.equal(native.lostReplySpent,true);
          assert.equal(existsSync(intentPath)||existsSync(terminalPath),false);
        }finally{for(const fd of owned)closeSync(fd);}
      }
      const stat=readFileSync('/proc/self/stat','ascii');
      const launcher={pid:process.pid,startTime:stat.slice(stat.lastIndexOf(')')+2).split(' ')[19],
        bootId:readFileSync('/proc/sys/kernel/random/boot_id','ascii').trim()};
      const seed=approval?.seed??{action:'review',operationId:seededRequest.operationId,authorityId:seededAuthorityId,requestDigest};
      const operation={instance,scope,binding,profileSha256,predecessor,seed};
      if(sameGenerationScenario==='native-f1a-systemd'){
        assert.ok(confirmedDonorHead&&custody&&process.getuid()===23101);
        const {maxRows,maxBytes,maxJournalEntries}=source;
        const fd=Number(process.env.POSTA_ACTIVATED_PAIR_FD);
        assert.ok(Number.isSafeInteger(fd)&&fd>2);
        closeCompoundReceiptActivationFixture(preview);
        assertClosed(leaseFd);
        assert.equal(existsSync(intentPath)||existsSync(terminalPath),false);
        publishFixtureAndWait(fd,{...projection,operation,intentSha256,backup:bundle.backupPin,inspectionRevision,
          publicKey:artifacts.administrativePublicKeyPem,limits:{maxRows,maxBytes,maxJournalEntries}});
        keepServiceOriginals=true;
        return;
      }
      if(sameGenerationScenario?.startsWith('native-f1a-')){
        const mode=sameGenerationScenario.slice('native-f1a-'.length);
        const stdio=Array(25).fill('ignore'),owned=[];
        let child;
        try{
          stdio[0]='pipe';stdio[1]='pipe';stdio[2]='inherit';stdio[24]=leaseFd;
          for(const [slot,file] of [[4,path],[5,bundle.backupPin.path],[9,sourcePin.path]]){
            stdio[slot]=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);
            owned.push(stdio[slot]);
          }
          child=spawn('python3',['-I','-B','tests/linux/run-native-receipt-activation.py'],{stdio,timeout:45000});
          const exit=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})));
          const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
          const {maxRows,maxBytes,maxJournalEntries}=source;
          child.stdin.write(JSON.stringify({...projection,mode,operation,intentSha256,backup:bundle.backupPin,
            publicKey:artifacts.administrativePublicKeyPem,limits:{maxRows,maxBytes,maxJournalEntries}})+'\n');
          const observed=[];
          let proof;
          for await(const line of lines){
            const request=JSON.parse(line);
            if(request.outcome){assert.equal(proof,undefined);proof=request;continue;}
            assert.equal(request.op,['observeHead','observeFinalization'][observed.length]);
            assert.match(request.challenge,/^[a-f0-9]{32}$/);
            assert.equal(request.instance,instance);
            assert.equal(request.handoverSha256,verifiedHandover.digest);
            assert.deepEqual(inspectCompoundReceiptActivationFixture(preview).predecessor,predecessor);
            assert.ok(readFileSync(intentPath).equals(Buffer.from(native.intent)));
            assert.equal(existsSync(terminalPath),false);
            observed.push(request.op);
            child.stdin.write(JSON.stringify({...request,head:verifiedHandover.payload.newGenesis,
              remoteState:mode==='denied'?'UNKNOWN':'CONFIRMED'})+'\n');
          }
          assert.deepEqual(await exit,{code:0,signal:null});
          assert.equal(proof.outcome,mode);
          assert.equal(proof.pid,child.pid);
          assert.deepEqual(observed,mode==='denied'?['observeHead']:['observeHead','observeFinalization']);
          assert.ok(readFileSync(intentPath).equals(Buffer.from(native.intent)));
          assert.equal(permissions(path),mode==='denied'?0o444:0o600);
          if(mode==='live'){
            assert.ok(readFileSync(terminalPath).equals(Buffer.from(native.terminal)));
            assert.deepEqual(proof,{pid:child.pid,outcome:mode,hello:true,scopeAvailable:false,
              readOnlyMain:true,leaseHeld:true,grant:false});
          }else if(mode==='authority-exit'){
            assert.ok(readFileSync(terminalPath).equals(Buffer.from(native.terminal)));
            assert.deepEqual(proof,{outcome:mode,pid:child.pid,authorityExited:true,hello:false});
          }else{
            assert.equal(existsSync(terminalPath),false);
            assert.equal(proof.retryRejected,true);
          }
          assert.equal(hash(readFileSync(path)),bundle.built.targetFile.sha256);
          for(const suffix of ['-wal','-shm','-journal'])assert.equal(existsSync(path+suffix),false);
          return;
        }finally{
          if(child?.exitCode===null)child.kill();
          for(const fd of owned)closeSync(fd);
        }
      }
      const approvalIntent=sameGeneration?{action:'approve',tenant:'tenant',actor:'actor',campaign:seededRequest.campaign,
        operationId:fd7?.approveId??randomUUID(),parentReviewOperationId:seededRequest.operationId}:undefined;
      const bootstrapProtocol=sameGeneration?'POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_APPROVAL_BOOTSTRAP_V4':
        approval?'POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_WRITE_BOOTSTRAP_V3':
        write?'POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_WRITE_BOOTSTRAP_V2':'POSTA_MAIN_RECEIPT_FIXTURE_OPERATION_BOOTSTRAP_V1';
      const boot={protocol:bootstrapProtocol,launcher,...operation,...(sameGeneration?{approvalIntent}:{})};
      const canonical=value=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'?
        Object.fromEntries(Object.entries(item).sort(([a],[b])=>a<b?-1:a>b?1:0)):item)+'\n';
      const bootPath=join(f.root,`${label}-bootstrap`);
      writeFileSync(bootPath,canonical(boot),{mode:0o400,flag:'wx'});
      const bootstrapFd=openSync(bootPath,constants.O_RDONLY|constants.O_NOFOLLOW);
      const launch=sameGeneration?launchCompoundReceiptReviewApprovalActivationFixture:
        approval?launchCompoundReceiptApprovalActivationFixture:
        write?launchCompoundReceiptWriteActivationFixture:launchCompoundReceiptActivationFixture;
      let rawSessionId;
      let readReady;
      if(rawFacet){
        const emit=Socket.prototype.emit;
        readReady=fixtureTest.mock.method(Socket.prototype,'emit',function(event,...args){
          const [chunk]=args;
          if(event==='data'&&Buffer.isBuffer(chunk)&&chunk.includes('"compoundSessionId"')){
            rawSessionId=chunk.toString('ascii').match(/"compoundSessionId":"([a-f0-9]{32})"/)?.[1];
          }
          return emit.call(this,event,...args);
        });
      }
      try{
        if(fd7?.recover){
          assert.ok(custody&&fd7.dropApprovalAck&&sameGeneration);
          try{peer=await launchWitnessedReceiptReviewApprovalFixture(preview,bootstrapFd,10);}
          finally{closeSync(10);}
        }else peer=await launch(preview,bootstrapFd);
      }
      finally{readReady?.mock.restore();closeSync(bootstrapFd);}
      const identity=inspectMainReceiptBindingPeerFixture(peer);
      assert.equal(identity.instance,instance);
      assert.equal(identity.compoundActivation,true);
      assert.equal(identity.compoundReviewWrite,write&&!approval?true:undefined);
      assert.equal(identity.compoundApprovalWrite,approval?true:undefined);
      assert.equal(identity.compoundReviewApproval,sameGeneration?true:undefined);
      assert.equal(identity.operationEnabled,undefined);
      const election={protocol:'POSTA_MAIN_RECEIPT_FIXTURE_BINDING_ELECTION_V1',op:'electBinding',
        challenge:randomUUID().replaceAll('-',''),scope,binding};
      const electedBeforeDisk=await exchangeMainReceiptBindingPeerFixture(peer,election);
      assert.equal(electedBeforeDisk.state,'ELECTED');
      assert.deepEqual(electedBeforeDisk.winner,binding);
      assert.equal(existsSync(intentPath)||existsSync(terminalPath),false);
      const authority=createReceiptActivationAuthorityFixture(verifiedHandover,async request=>({
        ...request,transport:'RESPONSE_RECEIVED',remoteState:'CONFIRMED',head:predecessor,
      }),peer);
      activated=await activateCompoundReceiptFixture(preview,authority);
      await assert.rejects(activateCompoundReceiptFixture(preview,authority));
      assert.equal(permissions(path),0o600);
      assert.equal(hash(readFileSync(intentPath)),intentSha256);
      assert.equal(hash(readFileSync(terminalPath)),binding.bindingSha256);
      const intent=JSON.parse(readFileSync(intentPath)),terminal=JSON.parse(readFileSync(terminalPath));
      const version=custody?'V3':'V2';
      assert.equal(intent.protocol,'POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_INTENT_'+version);
      assert.equal(terminal.protocol,'POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_TERMINAL_'+version);
      assert.equal(terminal.intentSha256,intentSha256);
      assert.equal(intent.lease.leaseProfile,custody?'POSTA_CLOSED_E2_CUSTODY_RO_V1':undefined);
      if(custody){
        assert.ok(readFileSync(intentPath).equals(Buffer.from(native.intent)));
        assert.ok(readFileSync(terminalPath).equals(Buffer.from(native.terminal)));
        assert.equal(fstatSync(leaseFd,{bigint:true}).ino.toString(),intent.lease.ino);
        assert.equal(spawnSync('python3',['-c',competingWriter,bundle.leasePath]).status,73);
      }
      const reviewPinPath=join(f.root,`${label}-valid-c3a-pin`);
      const tenantId=inspectMainReceiptActivationFixture(activated).profile.tenantId;
      writeFileSync(reviewPinPath,JSON.stringify({
        protocol:approval?'POSTA_MAIN_RECEIPT_SEEDED_APPROVAL_PIN_V1':'POSTA_MAIN_RECEIPT_SEEDED_REVIEW_PIN_V1',
        installationId:scope.installationId,tenantId,storeId:scope.storeId,
        generationId:scope.generationId,epochId:scope.epochId,...(approval?.pin??seededReview),
        bindingSha256:binding.bindingSha256,e2MaterialsSha256:binding.e2MaterialsSha256,bindingInstance:instance,
      })+'\n',{flag:'wx',mode:0o400});
      const reviewPinFd=openSync(reviewPinPath,constants.O_RDONLY|constants.O_NOFOLLOW);
      let writePort;
      try{
        assert.throws(()=>{writePort=issueSeededMainReceiptReviewFixture(activated,reviewPinFd);},
          {message:'Ativação 0019 da fixture indisponível.'});
        assert.equal(hash(readFileSync(path)),bundle.built.targetFile.sha256);
      }finally{
        if(writePort)closeSeededMainReceiptReviewFixture(writePort);
        else closeSync(reviewPinFd);
      }
      const proof=await electMainReceiptActivationBindingFixture(activated);
      assert.deepEqual(inspectMainReceiptBindingElectionFixture(proof).binding,binding);
      possession=await transferMainReceiptBindingElectionFixture(proof);
      coordinator=await openMainReceiptCoordinatorFixture(possession);
      assert.throws(()=>takeMainReceiptSupervisorSessionChannelFixture(peer,Object.freeze({})));
      if(!rawFacet)supervisorSession=createMainReceiptSupervisorSessionFixture(peer);
      assert.throws(()=>assertOperationalMainCoordinatorContext(coordinator));
      assert.throws(()=>assertOperationalSupervisorSession(supervisorSession,coordinator));
      const operationProtocol=sameGeneration?'POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_APPROVAL_AUTHORITY_V4':
        'POSTA_MAIN_RECEIPT_FIXTURE_OPERATION_AUTHORITY_V1';
      const callOperation=(op,fields={})=>exchangeMainReceiptBindingPeerFixture(peer,{
        protocol:operationProtocol,op,challenge:randomUUID().replaceAll('-',''),...operation,...fields,
      });
      const reserveOp=sameGeneration?'reserveReview':'reserveOperation';
      const reserved=await callOperation(reserveOp);
      assert.deepEqual(reserved,{
        protocol:operationProtocol,op:reserveOp,challenge:reserved.challenge,...operation,
        transport:'RESPONSE_RECEIVED',state:'PREPARED',successor:null,simulatorOnly:true,sqliteCommitVerified:false,
      });
      if(rawFacet){
        assert.equal(typeof rawSessionId,'string');
        const raw=takeMainReceiptSupervisorChannelFixture(peer);
        const isGrant=sameGenerationScenario==='grant-raw-c2';
        const op=isGrant?'beginPreparedApprovalInspection':'prepareApproval';
        let forwarded=false;
        const write=Socket.prototype.write;
        const wire=fixtureTest.mock.method(Socket.prototype,'write',function(data,...args){
          if(Buffer.isBuffer(data)&&data.includes(`"op":"${op}"`))forwarded=true;
          return write.call(this,data,...args);
        });
        try{
          const header={scope,sessionId:rawSessionId,challenge:'3'.repeat(32)};
          const fields=isGrant?{protocol:receiptSupervisorApprovalInspectionFixtureProtocol,parentGrantId:'2'.repeat(64),
            predecessor,parentProofDigest:'4'.repeat(64)}:{protocol:receiptSupervisorReviewApprovalFixtureProtocol,
            grantId:'2'.repeat(64),successor:predecessor,proofDigest:'4'.repeat(64)};
          await assert.rejects(raw.exchange({op,...header,...fields}));
          assert.equal(forwarded,false);
          assert.throws(()=>inspectMainReceiptBindingPeerFixture(peer));
          assert.equal(hash(readFileSync(path)),bundle.built.targetFile.sha256);
        }finally{wire.mock.restore();raw.close();}
        return;
      }
      if(sameGeneration){
        if(fd7){
          const channel=loadOperationalDomainSocketFixture('coordinator');
          const ownedPin=openSync(reviewPinPath,constants.O_RDONLY|constants.O_NOFOLLOW);
          const writeCookies=new Set();
          const prepare=DatabaseSync.prototype.prepare;
          const observe=fixtureTest.mock.method(DatabaseSync.prototype,'prepare',function(sql){
            const statement=prepare.call(this,sql);
            if(sql===SESSION_USER_SQL&&this.location('main')===path&&prepare.call(this,'PRAGMA query_only').get().query_only===0){
              return {get(...args){writeCookies.add(args[0]);return statement.get(...args);}};
            }
            return statement;
          });
          let dropped=false,expiredGrant=false;
          const emit=Socket.prototype.emit;
          const loss=fd7.dropApprovalAck?fixtureTest.mock.method(Socket.prototype,'emit',function(event,...args){
            const [chunk]=args;
            if(fd7.expire&&event==='data'&&Buffer.isBuffer(chunk)&&chunk.includes('"op":"beginPreparedApprovalWrite"')){
              const reply=JSON.parse(chunk);
              reply.wallUnixNs=String(BigInt(reply.wallUnixNs)+900_000_000_000n);
              args[0]=Buffer.from(canonical(reply));
              expiredGrant=true;
            }
            if(event==='data'&&Buffer.isBuffer(chunk)&&chunk.includes('"op":"confirmCommittedApproval"')&&
               chunk.includes('"state":"CONFIRMED"')){
              dropped=true;
              this.destroy();
              return true;
            }
            return emit.call(this,event,...args);
          }):null;
          const loop=runMainReceiptCampaignIngressFixture(channel,supervisorSession,coordinator,ownedPin);
          const recovery=fd7?.recover?{
            authorityPid:identity.authorityPid,instance,scope,binding,profileSha256,
            publicKey:artifacts.administrativePublicKeyPem,sourcePin,
            source:{...source,integrityKey:undefined},target:{...compoundTarget,integrityKey:undefined},
          }:undefined;
          process.stdout.write(`FD7-V4-READY ${JSON.stringify({path,activation:version,recovery})}\n`);
          // The FD7 fixture stream closes with an error on peer EOF.
          try{await assert.rejects(loop,/operational domain channel unavailable/);}
          finally{loss?.mock.restore();observe.mock.restore();}
          assert.deepEqual([...writeCookies],['a'.repeat(64),'e'.repeat(64)]);
          if(loss){
            assert.equal(dropped,!fd7.dropWitnessAck);
            assert.equal(expiredGrant,fd7.expire===true);
            const db=new DatabaseSync(path,{readOnly:true});
            try{
              assert.equal(db.prepare(headQuery).get().position,'2');
              assert.deepEqual(db.prepare('SELECT action,status FROM campaign_revision_receipts ORDER BY action DESC')
                .all().map(row=>({...row})),[{action:'review',status:201},{action:'approve',status:fd7.expire?409:200}]);
              assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,2);
              assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,0);
            }finally{db.close();}
            // Simulate a coordinator crash before graceful teardown can remove
            // the files. The outer harness owns the isolated temporary tree.
            if(fd7.recover)process.kill(process.pid,'SIGKILL');
            process.stdout.write('FD7-V4-ACK-LOSS head2 persisted, lane closed\n');
          }
          assert.deepEqual(f.calls,authorityCalls);
          return;
        }
        await verifySameGenerationPreparation({fixtureTest,scenario:sameGenerationScenario,coordinator,supervisorSession,
          reviewPinPath,path,seededRequest,approvalIntent,scope,peer,identity,leaseFd,canonical,binding});
        assert.deepEqual(f.calls,authorityCalls);
        return;
      }
      assert.equal((await callOperation('observeOperation')).state,'PREPARED');
      if(approval){
        await verifySeededApproval({fixtureTest,effect,approval,coordinator,supervisorSession,reviewPinPath,path});
        assert.deepEqual(f.calls,authorityCalls);
        return;
      }
      if(write){
        await assert.rejects(requestMainReceiptSupervisorReviewGrantFixture(supervisorSession,coordinator));
        const writeGrant=await requestMainReceiptSupervisorReviewWriteGrantFixture(supervisorSession,coordinator);
        assert.deepEqual(writeGrant,{});
        await assert.rejects(inspectMainReceiptSupervisorReviewGrantFixture(writeGrant));
        await assert.rejects(inspectMainReceiptSupervisorReviewWriteGrantFixture({...writeGrant}));
        await assert.rejects(requestMainReceiptSupervisorReviewWriteGrantFixture(supervisorSession,coordinator));
        const {grantId,...status}=await inspectMainReceiptSupervisorReviewWriteGrantFixture(writeGrant);
        assert.match(grantId,/^[a-f0-9]{64}$/);
        assert.deepEqual({...status,seed:{...status.seed}},{
          kind:'campaign-revision',queryOnly:true,inspectionOnly:false,fixtureWriteOnly:true,scopeAvailable:false,
          scope,binding,head:predecessor,seed:operation.seed,
        });
        assert.throws(()=>assertOperationalSupervisorSession(writeGrant,coordinator));
        if(effect){
          const commitPinFd=openSync(reviewPinPath,constants.O_RDONLY|constants.O_NOFOLLOW);
          const oracle=()=>{
            const db=new DatabaseSync(path,{readOnly:true});
            try{
              return {head:{...db.prepare(headQuery).get()},
                receipts:db.prepare('SELECT authority_id,request_digest,action,operation_id FROM campaign_revision_receipts').all().map(row=>({...row})),
                journal:db.prepare('SELECT count(*) AS n FROM posta_freshness_log').get().n,
                jobs:db.prepare('SELECT count(*) AS n FROM jobs').get().n};
            }finally{db.close();}
          };
          const before=oracle();
          try{
            await assert.rejects(executeMainReceiptSupervisorReviewWriteFixture({...writeGrant},coordinator,commitPinFd,seededRequest));
            await assert.rejects(executeMainReceiptSupervisorReviewWriteFixture(writeGrant,{},commitPinFd,seededRequest));
            if(effect==='lost-response'){
              await assert.rejects(async()=>{
                await executeMainReceiptSupervisorReviewWriteFixture(writeGrant,coordinator,commitPinFd,seededRequest);
                throw new Error('discarded application response');
              },/discarded application response/);
              const after=oracle(),committedSha=hash(readFileSync(path));
              assert.notEqual(committedSha,bundle.built.targetFile.sha256);
              assert.equal(after.journal,before.journal+1);
              assert.equal(after.jobs,before.jobs);
              assert.deepEqual(after.receipts,[{
                authority_id:seededAuthorityId,request_digest:requestDigest,action:'review',operation_id:seededRequest.operationId,
              }]);
              await assert.rejects(executeMainReceiptSupervisorReviewWriteFixture(writeGrant,coordinator,commitPinFd,seededRequest));
              await assert.rejects(inspectMainReceiptSupervisorReviewWriteGrantFixture(writeGrant));
              await assert.rejects(replayMainReceiptSupervisorCommittedReviewFixture(writeGrant,{
                ...seededRequest,payload:{...seededRequest.payload,purpose:'Outro propósito'},
              }));
              const replay=await replayMainReceiptSupervisorCommittedReviewFixture(writeGrant,seededRequest);
              assert.deepEqual(replay.head,after.head);
              assert.equal(replay.result.status,201);
              assert.equal(replay.replay,true);
              assert.equal(replay.authorityConfirmed,true);
              assert.equal(replay.sqliteCommitVerified,false);
              assert.equal(replay.send,false);
              assert.deepEqual(oracle(),after);
              assert.equal(hash(readFileSync(path)),committedSha);
            }else if(['authority-loss','confirmation-aba','commit-uncertain'].includes(effect)){
              let sampled=false;
              let fault;
              if(effect==='commit-uncertain'){
                const exec=DatabaseSync.prototype.exec;
                fault=fixtureTest.mock.method(DatabaseSync.prototype,'exec',function(sql,...args){
                  const result=exec.call(this,sql,...args);
                  if(sql==='COMMIT'&&this.location('main')===path){
                    sampled=true;
                    throw new Error('commit reply lost after SQLite committed');
                  }
                  return result;
                });
              }else{
                const write=Socket.prototype.write;
                fault=fixtureTest.mock.method(Socket.prototype,'write',function(data,...args){
                  if(Buffer.isBuffer(data)&&data.includes('"op":"confirmCommittedReview"')){
                    sampled=true;
                    if(effect==='authority-loss')process.kill(identity.authorityPid,'SIGKILL');
                    else{
                      const external=new DatabaseSync(path);
                      try{
                        const original=external.prepare('PRAGMA user_version').get().user_version;
                        external.exec(`PRAGMA user_version=${original+1}`);
                        external.exec(`PRAGMA user_version=${original}`);
                      }finally{external.close();}
                    }
                  }
                  return write.call(this,data,...args);
                });
              }
              try{
                await assert.rejects(executeMainReceiptSupervisorReviewWriteFixture(writeGrant,coordinator,commitPinFd,seededRequest),
                  {status:503,indeterminate:true});
              }finally{fault.mock.restore();}
              assert.equal(sampled,true);
              const after=oracle();
              assert.equal(after.journal,before.journal+1);
              assert.equal(after.receipts.length,1);
              assert.equal(after.jobs,before.jobs);
              await assert.rejects(executeMainReceiptSupervisorReviewWriteFixture(writeGrant,coordinator,commitPinFd,seededRequest));
              await assert.rejects(replayMainReceiptSupervisorCommittedReviewFixture(writeGrant,seededRequest));
              assert.deepEqual(oracle(),after);
            }else{
              const request=effect==='seed-mismatch'?{...seededRequest,payload:{...seededRequest.payload,purpose:'Outro propósito'}}:seededRequest;
              let reachedWriteTransaction=false;
              let tick,begin;
              if(effect==='ttl-in-transaction'){
                const now=performance.now.bind(performance),exec=DatabaseSync.prototype.exec;
                tick=fixtureTest.mock.method(performance,'now',()=>now()+(reachedWriteTransaction?5000:0));
                begin=fixtureTest.mock.method(DatabaseSync.prototype,'exec',function(sql,...args){
                  const result=exec.call(this,sql,...args);
                  if(sql==='PRAGMA query_only=OFF; BEGIN IMMEDIATE'&&this.location('main')===path){
                    assert.equal(this.isTransaction,true);
                    reachedWriteTransaction=true;
                  }
                  return result;
                });
              }
              try{await assert.rejects(executeMainReceiptSupervisorReviewWriteFixture(writeGrant,coordinator,commitPinFd,request));}
              finally{begin?.mock.restore();tick?.mock.restore();}
              if(effect==='ttl-in-transaction')assert.equal(reachedWriteTransaction,true);
              await assert.rejects(executeMainReceiptSupervisorReviewWriteFixture(writeGrant,coordinator,commitPinFd,seededRequest));
              await assert.rejects(replayMainReceiptSupervisorCommittedReviewFixture(writeGrant,seededRequest));
              assert.deepEqual(oracle(),before);
              assert.equal(hash(readFileSync(path)),bundle.built.targetFile.sha256);
            }
          }finally{
            try{closeSync(commitPinFd);}catch(error){assert.equal(error.code,'EBADF');}
          }
          assert.deepEqual(f.calls,authorityCalls);
          return;
        }
        await assert.rejects(callOperation('confirmOperation',{successor:{
          position:'1',version:String(BigInt(predecessor.version)+2n),commitment:'a'.repeat(64),snapshot:'b'.repeat(64),
        }}),{message:'Processo autoritativo da fixture 0019 indisponível.'});
        await assert.rejects(inspectMainReceiptSupervisorReviewWriteGrantFixture(writeGrant));
        await assert.rejects(inspectMainReceiptCoordinatorFixture(coordinator));
        assertClosed(leaseFd);
        assert.equal(hash(readFileSync(path)),bundle.built.targetFile.sha256);
        assert.deepEqual(f.calls,authorityCalls);
        return;
      }
      await assert.rejects(requestMainReceiptSupervisorReviewWriteGrantFixture(supervisorSession,coordinator));
      if(helloFirst){
        const snapshot=await handshakeMainReceiptSupervisorFixture(supervisorSession,coordinator);
        const readOnly={schemaVersion:'0019',possibleKind:'campaign-revision',queryOnly:true,snapshotOnly:true,
          scopeAvailable:false,leaseObserved:true,scope,binding,head:predecessor};
        assert.deepEqual(await inspectMainReceiptSupervisorProofFixture(snapshot),readOnly);
        await assert.rejects(requestMainReceiptSupervisorReviewGrantFixture(supervisorSession,coordinator),
          {message:'Handshake FD6 da fixture 0019 indisponível.'});
        assert.deepEqual(await inspectMainReceiptSupervisorProofFixture(snapshot),readOnly);
        assert.equal((await callOperation('observeOperation')).state,'PREPARED');
        assert.equal(hash(readFileSync(path)),bundle.built.targetFile.sha256);
        assert.deepEqual(f.calls,authorityCalls);
        return;
      }
      await assert.rejects(requestMainReceiptSupervisorReviewGrantFixture({...supervisorSession},coordinator));
      await assert.rejects(requestMainReceiptSupervisorReviewGrantFixture(supervisorSession,coordinator,{ttlMs:60000}));
      const grant=await requestMainReceiptSupervisorReviewGrantFixture(supervisorSession,coordinator);
      assert.deepEqual(grant,{});
      await assert.rejects(inspectMainReceiptSupervisorReviewWriteGrantFixture(grant));
      await assert.rejects(inspectMainReceiptSupervisorReviewGrantFixture({...grant}));
      await assert.rejects(requestMainReceiptSupervisorReviewGrantFixture(supervisorSession,coordinator));
      await assert.rejects(handshakeMainReceiptSupervisorFixture(supervisorSession,coordinator));
      const {grantId,...grantStatus}=await inspectMainReceiptSupervisorReviewGrantFixture(grant);
      assert.match(grantId,/^[a-f0-9]{64}$/);
      assert.deepEqual({...grantStatus,seed:{...grantStatus.seed}},{
        kind:'campaign-revision',queryOnly:true,inspectionOnly:true,scopeAvailable:false,
        scope,binding,head:predecessor,seed:operation.seed,
      });
      assert.throws(()=>assertOperationalSupervisorSession(grant,coordinator));

      // Advance the local monotonic reading without touching the supervisor clock.
      const originalNow=performance.now.bind(performance);
      let clockReads=0;
      const expired=fixtureTest.mock.method(performance,'now',()=>originalNow()+(++clockReads===1?0:5000));
      try{await assert.rejects(inspectMainReceiptSupervisorReviewGrantFixture(grant));}
      finally{expired.mock.restore();}
      assert.equal(clockReads,2);
      await assert.rejects(inspectMainReceiptSupervisorReviewGrantFixture(grant));
      await assert.rejects(inspectMainReceiptCoordinatorFixture(coordinator));
      assertClosed(leaseFd);
      assert.equal(hash(readFileSync(path)),bundle.built.targetFile.sha256);
      assert.deepEqual(f.calls,authorityCalls);

      // A standalone C3b launcher can pin this exact instance and binding.
      // Even with a scope matching its signed handover, it cannot mint F1a authority.
      const standaloneTarget={...compoundTarget,generationId:'receipt-standalone-c3c1',epochId:'receipt-standalone-c3c1'};
      const standaloneHandover=(await signFixtureHandover(predecessor.snapshot,standaloneTarget)).verifiedHandover;
      const standaloneScope={...scope,generationId:standaloneTarget.generationId,epochId:standaloneTarget.epochId};
      const standalonePath=join(f.root,'c3c1-standalone-bootstrap');
      writeFileSync(standalonePath,canonical({
        ...boot,scope:standaloneScope,predecessor:standaloneHandover.payload.newGenesis,
      }),{mode:0o400,flag:'wx'});
      const standaloneFd=openSync(standalonePath,constants.O_RDONLY|constants.O_NOFOLLOW);
      let standalonePeer;
      try{
        standalonePeer=await startMainReceiptOperationAuthorityFixture(standaloneScope,standaloneFd);
        const standalone=inspectMainReceiptBindingPeerFixture(standalonePeer);
        assert.equal(standalone.operationEnabled,true);
        assert.equal(standalone.instance,instance);
        assert.deepEqual({...standalone.scope},standaloneScope);
        const standaloneVote=await exchangeMainReceiptBindingPeerFixture(standalonePeer,{
          ...election,scope:standaloneScope,challenge:randomUUID().replaceAll('-',''),
        });
        assert.deepEqual(standaloneVote.winner,binding);
        assert.throws(()=>createReceiptActivationAuthorityFixture(standaloneHandover,async()=>{},standalonePeer),
          {message:'Ativação 0019 da fixture indisponível.'});
      }finally{
        closeMainReceiptBindingPeerFixture(standalonePeer);
        closeSync(standaloneFd);
      }
    }finally{
      closeMainReceiptSupervisorSessionFixture(supervisorSession);
      closeMainReceiptCoordinatorFixture(coordinator);
      closeMainReceiptPossessionFixture(possession);
      closeMainReceiptActivationFixture(activated);
      closeCompoundReceiptActivationFixture(preview);
      closeMainReceiptCandidateContextFixture(f0);
      closeMainReceiptBindingPeerFixture(peer);
    }
  }

  if(approvalScenario||sameGenerationScenario){
    await verifyCompoundReviewSession(t,false,true,approvalScenario);
    return;
  }

  await t.test('issues an inspectable review grant for the prepared E2 fixture',
    fixtureTest=>verifyCompoundReviewSession(fixtureTest,false));
  await t.test('prepared compound hello spends the same FD6 session slot as review',
    fixtureTest=>verifyCompoundReviewSession(fixtureTest,true));
  await t.test('separates the write-mode grant from read-only review and leaves the E2 image unchanged',
    fixtureTest=>verifyCompoundReviewSession(fixtureTest,false,true));
  await t.test('commits E2 review once and recovers a discarded response by read-only replay',
    fixtureTest=>verifyCompoundReviewSession(fixtureTest,false,true,'lost-response'));
  await t.test('burns a write grant on a changed review digest without recording any effect',
    fixtureTest=>verifyCompoundReviewSession(fixtureTest,false,true,'seed-mismatch'));
  await t.test('does not repeat a committed review after losing the authority at confirmation',
    fixtureTest=>verifyCompoundReviewSession(fixtureTest,false,true,'authority-loss'));
  await t.test('does not report confirmation after an external SQLite ABA during confirmation',
    fixtureTest=>verifyCompoundReviewSession(fixtureTest,false,true,'confirmation-aba'));
  await t.test('does not repeat a review after an indeterminate SQLite COMMIT reply',
    fixtureTest=>verifyCompoundReviewSession(fixtureTest,false,true,'commit-uncertain'));
  await t.test('rolls back when the write grant expires inside BEGIN IMMEDIATE',
    fixtureTest=>verifyCompoundReviewSession(fixtureTest,false,true,'ttl-in-transaction'));

  await t.test('authenticates the dedicated supervisor snapshot on a real MAIN possession',async fixtureTest=>{
    const supervisorTarget={...target,generationId:'receipt-supervisor-generation',
      epochId:'receipt-supervisor-epoch',integrityKey:Buffer.alloc(32,54)};
    fixtureTest.after(()=>supervisorTarget.integrityKey.fill(0));
    const sourceDb=new DatabaseSync(`file:${sourcePin.path}?mode=ro&immutable=1`,{readOnly:true});
    let supervisorEvidence;
    try{
      supervisorEvidence=await proveMainReceiptMigrationCandidate({
        source:{...source,db:sourceDb,assertFence:()=>true},target:supervisorTarget,expectedHead:oldHead,plan,
      });
    }finally{sourceDb.close();}
    const {verifiedHandover}=await signFixtureHandover(supervisorEvidence.target.projectedRoot,supervisorTarget);
    const handover=verifiedHandover.payload;
    const authorityCalls=[...f.calls];
    const bundle=await setup('f1b3c1-supervisor',{
      ...input,target:supervisorTarget,evidence:supervisorEvidence,verifiedHandover,
    });
    const path=bundle.built.targetFile.path;
    assert.equal(permissions(path),0o444);
    const scope={installationId:handover.installationId,storeId:handover.storeId,
      generationId:handover.newGenerationId,epochId:handover.newEpochId};
    const f0=await bundle.openF0(),leaseFd=bundle.leaseFd();
    const directoryFd=openSync(bundle.directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    const profileSha256=hash(JSON.stringify(inspectMainReceiptCandidateContextFixture(f0).profile)+'\n');
    let peer,activated,possession,coordinator,supervisorSession,activationEntered=false;
    try{
      try{
        peer=await startMainReceiptBindingPeerFixture(scope,{
          activationDirectoryFd:directoryFd,leaseFd,profileSha256,
        });
      }finally{closeSync(directoryFd);}
      const syntheticAuthority=createReceiptActivationAuthorityFixture(verifiedHandover,async request=>({
        ...request,transport:'RESPONSE_RECEIVED',remoteState:'CONFIRMED',head:handover.newGenesis,
      }),peer);
      activationEntered=true;
      activated=await activateMainReceiptCandidateFixture({
        candidate:bundle.selected,context:f0,leaseFd,backupPin:bundle.backupPin,authority:syntheticAuthority,
      });
      assert.equal(permissions(path),0o600);
      const elected=await electMainReceiptActivationBindingFixture(activated);
      const binding={
        bindingSha256:hash(readFileSync(join(bundle.directory,terminalName))),
        e2MaterialsSha256:bundle.built.e2MaterialsSha256,
        mainDev:bundle.built.targetFile.dev,mainIno:bundle.built.targetFile.ino,
        handoverSha256:verifiedHandover.digest,
      };
      assert.deepEqual(inspectMainReceiptBindingElectionFixture(elected).binding,binding);
      possession=await transferMainReceiptBindingElectionFixture(elected);
      coordinator=await openMainReceiptCoordinatorFixture(possession);
      supervisorSession=createMainReceiptSupervisorSessionFixture(peer);
      assert.throws(()=>createMainReceiptSupervisorSessionFixture(peer));
      await assert.rejects(handshakeMainReceiptSupervisorFixture({...supervisorSession},coordinator));
      const supervisorProof=await handshakeMainReceiptSupervisorFixture(supervisorSession,coordinator);
      await assert.rejects(requestMainReceiptSupervisorReviewGrantFixture(supervisorSession,coordinator));
      await assert.rejects(handshakeMainReceiptSupervisorFixture(supervisorSession,coordinator));
      await assert.rejects(inspectMainReceiptSupervisorProofFixture({...supervisorProof}));
      assert.throws(()=>assertOperationalMainCoordinatorContext(coordinator));
      assert.throws(()=>assertOperationalSupervisorSession(supervisorSession,coordinator));
      await assert.rejects(executeOperationalMainOperation(coordinator,supervisorSession,'campaign-revision',{}));
      assert.deepEqual(await inspectMainReceiptSupervisorProofFixture(supervisorProof),{
        schemaVersion:'0019',possibleKind:'campaign-revision',queryOnly:true,snapshotOnly:true,scopeAvailable:false,leaseObserved:true,
        scope,binding,head:handover.newGenesis,
      });
      process.kill(inspectMainReceiptBindingPeerFixture(peer).authorityPid,'SIGKILL');
      const until=Date.now()+5000;
      while(Date.now()<until){
        try{inspectMainReceiptBindingPeerFixture(peer);}
        catch{break;}
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.throws(()=>inspectMainReceiptBindingPeerFixture(peer));
      await assert.rejects(inspectMainReceiptSupervisorProofFixture(supervisorProof));
      await assert.rejects(inspectMainReceiptCoordinatorFixture(coordinator));
      assertClosed(leaseFd);
      assert.equal(hash(readFileSync(path)),bundle.built.targetFile.sha256);
      assert.deepEqual(f.calls,authorityCalls);
    }finally{
      closeMainReceiptSupervisorSessionFixture(supervisorSession);
      closeMainReceiptCoordinatorFixture(coordinator);
      closeMainReceiptPossessionFixture(possession);
      closeMainReceiptActivationFixture(activated);
      closeMainReceiptCandidateContextFixture(f0);
      closeMainReceiptBindingPeerFixture(peer);
      if(!activationEntered)closeSync(leaseFd);
    }
  });

  await t.test('commits only one preseeded local review through the synchronous disposable E2 port',async fixtureTest=>{
    const reviewTarget={...target,generationId:'receipt-review-c3a',epochId:'receipt-review-c3a',integrityKey:Buffer.alloc(32,55)};
    fixtureTest.after(()=>reviewTarget.integrityKey.fill(0));
    const sourceDb=new DatabaseSync(`file:${sourcePin.path}?mode=ro&immutable=1`,{readOnly:true});
    let reviewEvidence;
    try{
      reviewEvidence=await proveMainReceiptMigrationCandidate({
        source:{...source,db:sourceDb,assertFence:()=>true},target:reviewTarget,expectedHead:oldHead,plan,
      });
    }finally{sourceDb.close();}
    const {verifiedHandover}=await signFixtureHandover(reviewEvidence.target.projectedRoot,reviewTarget);
    const handover=verifiedHandover.payload;
    const scope={installationId:handover.installationId,storeId:handover.storeId,
      generationId:handover.newGenerationId,epochId:handover.newEpochId};
    const peer=await startMainReceiptBindingPeerFixture(scope);
    fixtureTest.after(()=>closeMainReceiptBindingPeerFixture(peer));
    const bundle=await setup('f1b3c3a', {...input,target:reviewTarget,evidence:reviewEvidence,verifiedHandover});
    const path=bundle.built.targetFile.path;
    const authority=createReceiptActivationAuthorityFixture(verifiedHandover,async request=>({
      ...request,transport:'RESPONSE_RECEIVED',remoteState:'CONFIRMED',head:handover.newGenesis,
    }),peer);
    const context=await bundle.openF0(),firstLease=bundle.leaseFd();
    let first;
    try{
      first=await activateMainReceiptCandidateFixture({
        candidate:bundle.selected,context,leaseFd:firstLease,backupPin:bundle.backupPin,authority,
      });
    }finally{closeMainReceiptCandidateContextFixture(context);}
    const active=inspectMainReceiptActivationFixture(first),authorityCalls=[...f.calls];
    const {instance:bindingInstance}=inspectMainReceiptBindingPeerFixture(peer);
    const binding={bindingSha256:active.profile.bindingSha256,e2MaterialsSha256:active.profile.e2MaterialsSha256,bindingInstance};
    const profile={...scope,tenantId:active.profile.tenantId};
    const encoded=data=>JSON.stringify(data)+'\n';
    let pinCount=0;

    function readState(){
      const db=new DatabaseSync(path,{readOnly:true});
      try{
        return {
          head:{...db.prepare(headQuery).get()},
          journal:db.prepare('SELECT * FROM posta_freshness_log').all().map(row=>({...row})),
          receipts:db.prepare('SELECT * FROM campaign_revision_receipts').all().map(row=>({...row})),
          revisions:db.prepare('SELECT count(*) AS n FROM campaign_revisions').get().n,
          jobs:db.prepare('SELECT count(*) AS n FROM jobs').get().n,
        };
      }finally{db.close();}
    }
    const before=readState(),imageSha=hash(readFileSync(path));
    const unchanged=()=>{
      assert.deepEqual(readState(),before);
      assert.equal(hash(readFileSync(path)),imageSha);
      assert.equal(existsSync(path+'-journal'),false);
    };
    const writePin=(override={})=>{
      const body=encoded({protocol:'POSTA_MAIN_RECEIPT_SEEDED_REVIEW_PIN_V1',...profile,...seededReview,...binding,...override});
      const pinPath=join(f.root,`c3a-pin-${++pinCount}`);
      writeFileSync(pinPath,body,{flag:'wx',mode:0o400});
      return {pinPath,body,fd:openSync(pinPath,constants.O_RDONLY|constants.O_NOFOLLOW)};
    };
    let initial=first;
    async function withActivation(run){
      const leaseFd=initial?firstLease:bundle.leaseFd();
      const opened=initial??await reopenMainReceiptActivationFixture({candidate:bundle.selected,leaseFd,authority});
      initial=null;
      try{await run(opened,leaseFd);}
      finally{closeMainReceiptActivationFixture(opened);}
    }
    async function rejectedInput(request,status){
      await withActivation(async (opened,leaseFd)=>{
        const {fd}=writePin(),port=issueSeededMainReceiptReviewFixture(opened,fd);
        try{
          assert.throws(()=>executeSeededMainReceiptReviewFixture(port,request),status?{status}:undefined);
          assert.throws(()=>executeSeededMainReceiptReviewFixture(port,seededRequest));
          assertClosed(leaseFd);
          assertClosed(fd);
          unchanged();
        }finally{closeSeededMainReceiptReviewFixture(port);}
      });
    }

    for(const override of [{ownerEmail:'alternate@example.invalid'},{tenantId:'foreign'}]){
      await withActivation(async (opened,leaseFd)=>{
        const {fd}=writePin(override);
        assert.throws(()=>issueSeededMainReceiptReviewFixture(opened,fd));
        assertClosed(fd);
        assertClosed(leaseFd);
        unchanged();
      });
    }
    await withActivation(async (opened,leaseFd)=>{
      const {fd,pinPath}=writePin();
      closeSync(fd);
      chmodSync(pinPath,0o600);
      const writablePin=openSync(pinPath,constants.O_RDWR|constants.O_NOFOLLOW);
      chmodSync(pinPath,0o400);
      assert.throws(()=>issueSeededMainReceiptReviewFixture(opened,writablePin));
      assertClosed(writablePin);
      assertClosed(leaseFd);
      unchanged();
    });
    for(const [session,status] of [['alternate-owner',403],['foreign-owner',403],['demo-owner',403],['expired-owner',401]]){
      await rejectedInput({...seededRequest,session},status);
    }
    await rejectedInput({...seededRequest,operationId:randomUUID()});
    await rejectedInput({...seededRequest,payload:{...seededRequest.payload,purpose:'Outra finalidade'}});
    await rejectedInput({...seededRequest,actor:'actor'},400);

    await withActivation(async (opened,leaseFd)=>{
      const {fd}=writePin(),realNow=Date.now;
      let reached=false;
      const port=issueSeededMainReceiptReviewFixture(opened,fd,phase=>{
        assert.equal(phase,'before-effects');
        reached=true;
        Date.now=()=>shortOwnerExpiry;
        return true;
      });
      try{
        assert.throws(()=>executeSeededMainReceiptReviewFixture(port,{...seededRequest,session:'short-owner'}),{status:401});
        assert.equal(reached,true);
        assertClosed(fd);
        assertClosed(leaseFd);
        unchanged();
      }finally{Date.now=realNow;closeSeededMainReceiptReviewFixture(port);}
    });

    for(const kind of ['regular','symlink']){
      await withActivation(async (opened,leaseFd)=>{
        const {fd,pinPath}=writePin();
        let reached=false;
        const port=issueSeededMainReceiptReviewFixture(opened,fd,()=>{reached=true;return true;});
        const journal=path+'-journal';
        try{
          if(kind==='symlink')symlinkSync(pinPath,journal);
          else writeFileSync(journal,'fixture foreign journal',{flag:'wx',mode:0o600});
          assert.throws(()=>executeSeededMainReceiptReviewFixture(port,seededRequest));
          assert.equal(reached,false);
          assert.equal(lstatSync(journal).isSymbolicLink(),kind==='symlink');
          assertClosed(fd);
          assertClosed(leaseFd);
        }finally{
          if(existsSync(journal))unlinkSync(journal);
          closeSeededMainReceiptReviewFixture(port);
        }
        unchanged();
      });
    }

    for(const mode of ['replace-pin','promise','reentry','pre-commit-drift']){
      await withActivation(async (opened,leaseFd)=>{
        const {pinPath,body,fd}=writePin();
        let reached,port;
        const checkpoint=phase=>{
          reached=phase;
          if(mode==='promise')return Promise.resolve(true);
          if(mode==='reentry')assert.throws(()=>executeSeededMainReceiptReviewFixture(port,seededRequest));
          if(mode==='pre-commit-drift'&&phase==='before-commit'){
            chmodSync(pinPath,0o600);
            writeFileSync(pinPath,body+' ');
            chmodSync(pinPath,0o400);
          }
          return true;
        };
        port=issueSeededMainReceiptReviewFixture(opened,fd,checkpoint);
        try{
          if(mode==='replace-pin'){
            renameSync(pinPath,pinPath+'.old');
            writeFileSync(pinPath,body,{flag:'wx',mode:0o400});
          }
          const message=mode==='promise'?'Revisão local indisponível.':'Ativação 0019 da fixture indisponível.';
          assert.throws(()=>executeSeededMainReceiptReviewFixture(port,seededRequest),{message});
          assert.equal(reached,mode==='replace-pin'?undefined:mode==='pre-commit-drift'?'before-commit':'before-effects',mode);
          assertClosed(fd);
          assertClosed(leaseFd);
          unchanged();
        }finally{closeSeededMainReceiptReviewFixture(port);}
      });
    }

    await withActivation(async (opened,leaseFd)=>{
      const {fd}=writePin(),port=issueSeededMainReceiptReviewFixture(opened,fd);
      try{
        assert.throws(()=>inspectMainReceiptActivationFixture(opened));
        assert.throws(()=>executeSeededMainReceiptReviewFixture({...port},seededRequest));
        const result=executeSeededMainReceiptReviewFixture(port,seededRequest);
        assert.equal(result.locallyCommitted,true);
        assert.equal(result.authorityConfirmed,false);
        assert.equal(result.scopeAvailable,false);
        assert.equal(result.ack,false);
        assert.equal(result.send,false);
        assert.equal(result.result.status,201);
        assert.throws(()=>executeSeededMainReceiptReviewFixture(port,seededRequest));
        assertClosed(fd);
        assertClosed(leaseFd);
        const after=readState();
        assert.equal(after.revisions,before.revisions+1);
        assert.equal(after.jobs,before.jobs);
        assert.equal(after.receipts.length,before.receipts.length+1);
        assert.equal(after.receipts.at(-1).authority_id,seededAuthorityId);
        assert.equal(after.receipts.at(-1).request_digest,seededReview.requestDigest);
        assert.equal(after.receipts.at(-1).revision_id,result.result.body.id);
        assert.equal(after.journal.length,before.journal.length+1);
        assert.equal(after.journal.at(-1).operation_id,seededAuthorityId);
        assert.equal(after.journal.at(-1).operation_type,'campaign-revision');
        assert.deepEqual(after.head,result.head);
        assert.equal(after.head.commitment,after.journal.at(-1).commitment);
        const db=new DatabaseSync(path,{readOnly:true});
        try{
          const config={...Object.fromEntries(['installationId','storeId','generationId','epochId','policyVersion',
            'maxRows','maxBytes','integrityKey'].map(field=>[field,reviewTarget[field]])),
            db,genesis:handover.newGenesis,maxJournalEntries:source.maxJournalEntries,
            assertFence:()=>true,resourceKind:'main',orderedSpool:false};
          const verifier=createMainCheckpointV2JournalHeadVerifier(config);
          let gateway;
          try{
            db.exec('BEGIN');
            const verified=authenticateMainCheckpointV2JournalHead(verifier);
            for(const field of Object.keys(result.head))assert.equal(verified[field],result.head[field]);
            gateway=openMainCheckpointV2Gateway({...config,expectedRoot:verified.snapshot});
          }finally{
            if(gateway)closeMainCheckpointV2Gateway(gateway);
            closeFreshnessJournalVerifier(verifier);
            if(db.isTransaction)db.exec('ROLLBACK');
          }
        }finally{db.close();}
      }finally{closeSeededMainReceiptReviewFixture(port);}
    });
    assert.deepEqual(f.calls,authorityCalls);
  });

  await t.test('activates once under an exclusive fixture lease and reopens authenticated current state',async activationTest=>{
    const handover=signed.verifiedHandover.payload;
    const scope={installationId:handover.installationId,storeId:handover.storeId,
      generationId:handover.newGenerationId,epochId:handover.newEpochId};
    const startup=await Promise.allSettled([
      startMainReceiptBindingPeerFixture(scope),startMainReceiptBindingPeerFixture({...scope}),
    ]);
    for(const result of startup)if(result.status==='fulfilled'){
      activationTest.after(()=>closeMainReceiptBindingPeerFixture(result.value));
    }
    assert.deepEqual(startup.map(result=>result.status),['fulfilled','rejected']);
    const peer=startup[0].value;
    const makeAuthority=(statement,exchange,hook)=>createReceiptActivationAuthorityFixture(statement,exchange,peer,hook);
    const originalCalls=[...f.calls];
    const live=await setup('f1a-live');
    let remoteHead=signed.verifiedHandover.payload.newGenesis;
    const observations=[],bindingCalls=[];
    let bindingTransport=(_request,reply)=>reply;
    const observeHead=async request=>({...request,transport:'RESPONSE_RECEIVED',remoteState:'CONFIRMED',head:remoteHead});
    const confirmedAuthority=makeAuthority(signed.verifiedHandover,async request=>{
      observations.push(request.op);
      return observeHead(request);
    },(request,reply)=>{
      bindingCalls.push({request,reply});
      return bindingTransport(request,reply);
    });
    const activate=async(bundle,authority=confirmedAuthority,override={},lease=bundle.leaseFd())=>{
      const context=await bundle.openF0();
      try{return await activateMainReceiptCandidateFixture({
        candidate:{...bundle.selected,...override},context,leaseFd:lease,backupPin:bundle.backupPin,authority,
      });}finally{closeMainReceiptCandidateContextFixture(context);}
    };
    const reopen=(bundle,authority=confirmedAuthority,leaseFd=bundle.leaseFd())=>reopenMainReceiptActivationFixture({
      candidate:bundle.selected,authority,leaseFd,
    });
    const rejectedReopen=async(bundle,authority=confirmedAuthority)=>{
      const fd=bundle.leaseFd();
      await assert.rejects(reopen(bundle,authority,fd));
      assertClosed(fd);
    };
    const terminalPath=bundle=>join(bundle.directory,terminalName);
    const intentPath=bundle=>join(bundle.directory,intentName);
    const changedArtifact=path=>{
      const original=readFileSync(path);
      const write=bytes=>{
        chmodSync(path,0o600);
        writeFileSync(path,bytes);
        chmodSync(path,0o400);
      };
      return {
        change:()=>write(Buffer.concat([original.subarray(0,-1),Buffer.from(' ')])),
        restore:()=>write(original),
      };
    };
    const authorityWithDrift=artifact=>{
      const calls=[];
      const authority=makeAuthority(signed.verifiedHandover,async request=>{
        calls.push(request.op);
        if(request.op==='observeFinalization'){
          await new Promise(resolve=>setImmediate(resolve));
          artifact.change();
        }
        return {...request,transport:'RESPONSE_RECEIVED',remoteState:'CONFIRMED',head:remoteHead};
      });
      return {authority,calls};
    };

    const other=await setup('f1a-other');
    const wrongScopePeer=await startMainReceiptBindingPeerFixture({...scope,epochId:'unrelated-epoch'});
    try{
      assert.throws(()=>createReceiptActivationAuthorityFixture(signed.verifiedHandover,observeHead,wrongScopePeer));
      const fd=live.leaseFd();
      await assert.rejects(activate(live,Object.freeze({}),{},fd));
      assertClosed(fd);
      assert.equal(permissions(live.built.targetFile.path),0o444);
      assert.equal(existsSync(intentPath(live)),false);
      assert.equal(existsSync(terminalPath(live)),false);
    }finally{closeMainReceiptBindingPeerFixture(wrongScopePeer);}
    const context=await activate(live),activePath=live.built.targetFile.path;
    let installed,election;
    try{
      installed=inspectMainReceiptActivationFixture(context);
      assert.equal(installed.queryOnly,true);
      assert.equal(installed.scopeAvailable,false);
      assert.equal(installed.send,false);
      assert.equal(installed.admission,false);
      assert.deepEqual(installed.head,remoteHead);
      assert.equal(installed.profile.e2MaterialsSha256,live.built.e2MaterialsSha256);
      assert.equal(installed.profile.mainIno,live.built.targetFile.ino);
      assert.equal(permissions(activePath),0o600);
      assert.equal(hash(readFileSync(activePath)),live.built.targetFile.sha256);

      const intent=readFileSync(intentPath(live)),terminal=readFileSync(terminalPath(live));
      assert.equal(installed.profile.bindingSha256,hash(terminal));
      for(const operation of ['activate','reopen']){
        const contender=spawnSync('python3',['-c',competingWriter,live.leasePath,operation],{encoding:'utf8'});
        assert.equal(contender.status,73,contender.stderr);
      }
      assert.deepEqual(readFileSync(intentPath(live)),intent);
      assert.deepEqual(readFileSync(terminalPath(live)),terminal);
      assert.throws(()=>inspectMainReceiptActivationFixture({...context}));

      const competingCalls=[];
      const otherAuthority=makeAuthority(signed.verifiedHandover,observeHead,(request,reply)=>{
        const forgedReply={...reply,state:'ELECTED',winner:request.binding};
        competingCalls.push({request,reply,forgedReply});
        return forgedReply;
      });
      const otherContext=await activate(other,otherAuthority);
      try{
        const competing=inspectMainReceiptActivationFixture(otherContext);
        for(const key of ['installationId','storeId','generationId','epochId']){
          assert.equal(competing.profile[key],installed.profile[key]);
        }
        assert.notEqual(competing.profile.mainIno,installed.profile.mainIno);
        assert.notEqual(competing.profile.bindingSha256,installed.profile.bindingSha256);

        const casWritten=Promise.withResolvers(),releaseReply=Promise.withResolvers();
        bindingTransport=async(request,reply)=>{
          casWritten.resolve({request,reply});
          await releaseReply.promise;
          throw new Error('synthetic election response lost');
        };
        const lostReply=assert.rejects(electMainReceiptActivationBindingFixture(context),/synthetic election response lost/);
        try{
          const {request,reply}=await Promise.race([casWritten.promise,lostReply]);
          assert.equal(request.op,'electBinding');
          assert.equal(reply.state,'ELECTED');
          await assert.rejects(electMainReceiptActivationBindingFixture(otherContext),{
            message:'Ativação 0019 da fixture indisponível.',
          });
          assert.equal(competingCalls.length,1);
          const contested=competingCalls[0];
          assert.equal(contested.request.op,'electBinding');
          assert.deepEqual(contested.request.scope,request.scope);
          assert.equal(contested.request.binding.bindingSha256,competing.profile.bindingSha256);
          assert.equal(contested.request.binding.mainIno,competing.profile.mainIno);
          assert.equal(contested.reply.state,'CONFLICT');
          assert.deepEqual(contested.reply.winner,request.binding);
          assert.equal(contested.forgedReply.state,'ELECTED');
          assert.deepEqual(contested.forgedReply.winner,contested.request.binding);
        }finally{
          releaseReply.resolve();
          await lostReply;
        }
        assert.deepEqual(bindingCalls.map(({request})=>request.op),['electBinding']);

        bindingTransport=(_request,reply)=>reply;
        election=await electMainReceiptActivationBindingFixture(context);
        const proof=inspectMainReceiptBindingElectionFixture(election);
        assert.deepEqual(proof.binding,{
          bindingSha256:installed.profile.bindingSha256,e2MaterialsSha256:installed.profile.e2MaterialsSha256,
          mainDev:installed.profile.mainDev,mainIno:installed.profile.mainIno,handoverSha256:signed.verifiedHandover.digest,
        });
        assert.deepEqual(proof.head,installed.head);
        assert.equal(proof.queryOnly,true);
        assert.equal(proof.scopeAvailable,false);
        assert.equal(proof.admission,false);
        assert.equal(proof.send,false);
        assert.throws(()=>inspectMainReceiptBindingElectionFixture({...election}));
        assert.deepEqual(bindingCalls.map(({request})=>request.op),['electBinding','electBinding','observeBinding']);
        const {request,reply:oldObservation}=bindingCalls.at(-1);
        assert.equal(new Set(bindingCalls.map(call=>call.request.challenge)).size,3);
        assert.deepEqual(Object.keys(request),['protocol','op','challenge','scope']);
        assert.deepEqual(request.scope,proof.scope);
        assert.deepEqual(oldObservation.winner,proof.binding);

        bindingTransport=(next,reply)=>next.op==='observeBinding'?oldObservation:reply;
        await assert.rejects(electMainReceiptActivationBindingFixture(context));
        bindingTransport=(next,reply)=>next.op==='observeBinding'?{...reply,winner:{...reply.winner,mainIno:competing.profile.mainIno}}:reply;
        await assert.rejects(electMainReceiptActivationBindingFixture(context));
        bindingTransport=(_request,reply)=>reply;
        assert.deepEqual(inspectMainReceiptBindingElectionFixture(await electMainReceiptActivationBindingFixture(context)),proof);
      }finally{closeMainReceiptActivationFixture(otherContext);}
    }finally{closeMainReceiptActivationFixture(context);}
    assert.throws(()=>inspectMainReceiptBindingElectionFixture(election));
    assert.deepEqual(observations,['observeHead','observeFinalization']);

    await assert.rejects(live.openF0());
    const markerDrift=changedArtifact(join(live.selected.outputDirectory,marker)),reopenDrift=authorityWithDrift(markerDrift);
    const originalTerminal=readFileSync(terminalPath(live));
    try{
      await rejectedReopen(live,reopenDrift.authority);
      assert.deepEqual(reopenDrift.calls,['observeHead','observeFinalization']);
      assert.deepEqual(readFileSync(terminalPath(live)),originalTerminal);
    }finally{markerDrift.restore();}
    const inspectLease=live.leaseFd(),again=await reopen(live,confirmedAuthority,inspectLease);
    try{
      assert.deepEqual(inspectMainReceiptActivationFixture(again),installed);
      const proof=await electMainReceiptActivationBindingFixture(again);
      bindingTransport=async(request,reply)=>{
        await new Promise(resolve=>setImmediate(resolve));
        if(request.op==='observeBinding')markerDrift.change();
        return reply;
      };
      await assert.rejects(electMainReceiptActivationBindingFixture(again));
      assert.throws(()=>inspectMainReceiptBindingElectionFixture(proof));
      assertClosed(inspectLease);
    }finally{
      bindingTransport=(_request,reply)=>reply;
      markerDrift.restore();
      closeMainReceiptActivationFixture(again);
    }

    const holding=Promise.withResolvers(),resume=Promise.withResolvers();
    let holdHead=false;
    const transferOps=[];
    const transferAuthority=makeAuthority(signed.verifiedHandover,async request=>{
      transferOps.push(request.op);
      if(holdHead&&request.op==='observeHead'){
        holding.resolve();
        await resume.promise;
      }
      return observeHead(request);
    },(request,reply)=>{
      transferOps.push(request.op);
      return reply;
    });
    const transferLease=live.leaseFd(),handoff=await reopen(live,transferAuthority,transferLease);
    const handoffProof=await electMainReceiptActivationBindingFixture(handoff);
    const anotherProof=await electMainReceiptActivationBindingFixture(handoff);
    await assert.rejects(transferMainReceiptBindingElectionFixture({...handoffProof}));
    transferOps.length=0;
    holdHead=true;
    const pending=transferMainReceiptBindingElectionFixture(handoffProof);
    let possession,mainReceiptContext;
    try{
      await Promise.race([holding.promise,pending]);
      assert.deepEqual(transferOps,['observeHead']);
      await assert.rejects(transferMainReceiptBindingElectionFixture(anotherProof));
      fstatSync(transferLease);
      resume.resolve();
      possession=await pending;
      assert.deepEqual(transferOps,['observeHead','observeFinalization','observeBinding']);
      assert.throws(()=>inspectMainReceiptActivationFixture(handoff));
      assert.throws(()=>inspectMainReceiptBindingElectionFixture(handoffProof));
      assert.throws(()=>inspectMainReceiptBindingElectionFixture(anotherProof));
      await assert.rejects(transferMainReceiptBindingElectionFixture(handoffProof));
      assert.throws(()=>inspectMainReceiptPossessionFixture({...possession}));
      const status=inspectMainReceiptPossessionFixture(possession);
      assert.deepEqual(status.head,installed.head);
      assert.equal(status.binding.bindingSha256,installed.profile.bindingSha256);
      assert.equal(status.queryOnly,true);
      assert.equal(status.scopeAvailable,false);
      assert.deepEqual(Object.keys(status).sort(),['admission','binding','fixtureOnly','head','queryOnly','scope','scopeAvailable','send']);
      closeMainReceiptActivationFixture(handoff);
      fstatSync(transferLease);

      assert.throws(()=>handoffMainReceiptPossessionFixture(possession,Object.freeze({})));
      await assert.rejects(openMainReceiptCoordinatorFixture({...possession}));
      const attempts=await Promise.allSettled([
        openMainReceiptCoordinatorFixture(possession),openMainReceiptCoordinatorFixture(possession),
      ]);
      assert.deepEqual(attempts.map(attempt=>attempt.status).sort(),['fulfilled','rejected']);
      mainReceiptContext=attempts.find(attempt=>attempt.status==='fulfilled').value;
      assert.throws(()=>inspectMainReceiptPossessionFixture(possession));
      closeMainReceiptPossessionFixture(possession);
      fstatSync(transferLease);
      await assert.rejects(inspectMainReceiptCoordinatorFixture({...mainReceiptContext}));
      assert.throws(()=>assertOperationalMainCoordinatorContext(mainReceiptContext));
      for(const kind of ['consent-grant','campaign-revision','schedule-operation','queue-operation']){
        await assert.rejects(executeOperationalMainOperation(mainReceiptContext,null,kind,{}),/coordinator context unavailable/);
      }
      const imageStamp=lstatSync(activePath,{bigint:true});
      const past=new Date('2022-01-01T00:00:00Z');
      utimesSync(activePath,past,past);
      assert.notEqual(lstatSync(activePath,{bigint:true}).mtimeNs,imageStamp.mtimeNs);
      assert.deepEqual(await inspectMainReceiptCoordinatorFixture(mainReceiptContext),status);
      closeMainReceiptCoordinatorFixture(mainReceiptContext);
      assertClosed(transferLease);
      await assert.rejects(inspectMainReceiptCoordinatorFixture(mainReceiptContext));
    }finally{
      resume.resolve();
      closeMainReceiptCoordinatorFixture(mainReceiptContext);
      closeMainReceiptPossessionFixture(possession??await pending.catch(()=>undefined));
      closeMainReceiptActivationFixture(handoff);
    }

    let loseAuthority=false;
    const disconnected=makeAuthority(signed.verifiedHandover,async request=>{
      if(loseAuthority&&request.op==='observeFinalization')throw new Error('synthetic transfer authority lost');
      return observeHead(request);
    });
    const lostLease=live.leaseFd(),lostContext=await reopen(live,disconnected,lostLease);
    try{
      const proof=await electMainReceiptActivationBindingFixture(lostContext);
      loseAuthority=true;
      await assert.rejects(transferMainReceiptBindingElectionFixture(proof),/synthetic transfer authority lost/);
      assert.throws(()=>inspectMainReceiptBindingElectionFixture(proof));
      assertClosed(lostLease);
    }finally{closeMainReceiptActivationFixture(lostContext);}

    let forgeTransferBinding=false;
    const forgeOps=[];
    let forgedObservation;
    const forgedAuthority=makeAuthority(signed.verifiedHandover,async request=>{
      if(forgeTransferBinding)forgeOps.push(request.op);
      return observeHead(request);
    },(request,reply)=>{
      if(!forgeTransferBinding)return reply;
      forgeOps.push(request.op);
      forgedObservation={...reply,winner:{...reply.winner,bindingSha256:hash(Buffer.from('forged terminal'))}};
      return forgedObservation;
    });
    const forgedLease=live.leaseFd(),forgedContext=await reopen(live,forgedAuthority,forgedLease);
    try{
      const proof=await electMainReceiptActivationBindingFixture(forgedContext);
      forgeTransferBinding=true;
      await assert.rejects(transferMainReceiptBindingElectionFixture(proof),{
        message:'Ativação 0019 da fixture indisponível.',
      });
      assert.deepEqual(forgeOps,['observeHead','observeFinalization','observeBinding']);
      assert.equal(forgedObservation.state,'ELECTED');
      assert.notEqual(forgedObservation.winner.bindingSha256,installed.profile.bindingSha256);
      assert.throws(()=>inspectMainReceiptBindingElectionFixture(proof));
      assertClosed(forgedLease);
    }finally{closeMainReceiptActivationFixture(forgedContext);}

    const driftLease=live.leaseFd(),driftContext=await reopen(live,confirmedAuthority,driftLease);
    let drifted,driftedCoordinator;
    try{
      drifted=await transferMainReceiptBindingElectionFixture(await electMainReceiptActivationBindingFixture(driftContext));
      driftedCoordinator=await openMainReceiptCoordinatorFixture(drifted);
      markerDrift.change();
      await assert.rejects(inspectMainReceiptCoordinatorFixture(driftedCoordinator));
      assertClosed(driftLease);
    }finally{
      markerDrift.restore();
      closeMainReceiptCoordinatorFixture(driftedCoordinator);
      closeMainReceiptPossessionFixture(drifted);
      closeMainReceiptActivationFixture(driftContext);
    }

    let writeAba=false,abaObserved=false;
    const abaAuthority=makeAuthority(signed.verifiedHandover,observeHead,async(request,reply)=>{
      if(writeAba&&request.op==='observeBinding'){
        await new Promise(resolve=>setImmediate(resolve));
        // Deliberately violate the cooperative lease from a second SQLite
        // connection. Both changes commit, but the tested value returns to A.
        const externalWriter=new DatabaseSync(activePath);
        try{
          const original=externalWriter.prepare('PRAGMA user_version').get().user_version;
          externalWriter.exec(`BEGIN IMMEDIATE; PRAGMA user_version=${original+1}; COMMIT;`);
          externalWriter.exec(`BEGIN IMMEDIATE; PRAGMA user_version=${original}; COMMIT;`);
          abaObserved=externalWriter.prepare('PRAGMA user_version').get().user_version===original;
        }finally{externalWriter.close();}
      }
      return reply;
    });
    const abaLease=live.leaseFd(),abaContext=await reopen(live,abaAuthority,abaLease);
    let abaPossession,abaCoordinator;
    try{
      abaPossession=await transferMainReceiptBindingElectionFixture(await electMainReceiptActivationBindingFixture(abaContext));
      abaCoordinator=await openMainReceiptCoordinatorFixture(abaPossession);
      writeAba=true;
      await assert.rejects(inspectMainReceiptCoordinatorFixture(abaCoordinator),{
        message:'Contexto MAIN da fixture 0019 indisponível.',
      });
      assert.equal(abaObserved,true);
      assertClosed(abaLease);
    }finally{
      closeMainReceiptCoordinatorFixture(abaCoordinator);
      closeMainReceiptPossessionFixture(abaPossession);
      closeMainReceiptActivationFixture(abaContext);
    }

    // This test-only write driver stands in for a future authorized executor.
    // It operates under a separate inherited lease and produces a valid V2
    // head. It is deliberately not part of the F1a capability.
    const writerLease=live.leaseFd(),writer=new DatabaseSync(activePath);
    let journal,gateway,updated;
    try{
      const config={...target,db:writer,assertFence:()=>true,genesis:live.built.genesis,
        maxJournalEntries:source.maxJournalEntries,resourceKind:'main',orderedSpool:false};
      const {tenantId:_tenant,...journalConfig}=config;
      journal=createMainCheckpointV2JournalHeadVerifier(journalConfig);
      writer.exec('BEGIN IMMEDIATE');
      gateway=openMainCheckpointV2Gateway({...config,expectedRoot:live.built.genesis.snapshot});
      beginMainCheckpointV2Mutation(gateway,live.built.genesis.snapshot);
      writer.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('f1a-fixture-current-head','synthetic authenticated mutation');
      const snapshot=finishMainCheckpointV2Mutation(gateway).commitment;
      const entry={position:'1',version:String(BigInt(live.built.genesis.version)+2n),operationId:'d'.repeat(64),
        operationType:'consent-grant',previousCommitment:live.built.genesis.commitment,snapshot};
      const commitment=deriveFreshnessJournalEntryCommitment(journal,entry);
      writer.prepare('INSERT INTO posta_freshness_log VALUES(?,?,?,?,?,?,?)')
        .run(entry.position,entry.version,entry.operationId,entry.operationType,entry.previousCommitment,snapshot,commitment);
      writer.prepare('UPDATE posta_freshness_head SET position=?,version=?,commitment=?,snapshot=?')
        .run(entry.position,entry.version,commitment,snapshot);
      writer.exec('COMMIT');
      updated={position:entry.position,version:entry.version,commitment,snapshot};
    }finally{
      if(gateway)closeMainCheckpointV2Gateway(gateway);
      if(journal)closeFreshnessJournalVerifier(journal);
      writer.close();closeSync(writerLease);
    }

    assert.notEqual(hash(readFileSync(activePath)),live.built.targetFile.sha256);
    await rejectedReopen(live);
    remoteHead=updated;
    const advancedLease=live.leaseFd(),advanced=await reopen(live,confirmedAuthority,advancedLease);
    let advancedPossession,advancedCoordinator;
    try{
      const status=inspectMainReceiptActivationFixture(advanced);
      assert.deepEqual(status.head,updated);
      assert.deepEqual(status.profile,installed.profile);
      advancedPossession=await transferMainReceiptBindingElectionFixture(await electMainReceiptActivationBindingFixture(advanced));
      assert.deepEqual(inspectMainReceiptPossessionFixture(advancedPossession).head,updated);
      advancedCoordinator=await openMainReceiptCoordinatorFixture(advancedPossession);
      assert.deepEqual((await inspectMainReceiptCoordinatorFixture(advancedCoordinator)).head,updated);
      remoteHead=signed.verifiedHandover.payload.newGenesis;
      await assert.rejects(inspectMainReceiptCoordinatorFixture(advancedCoordinator));
      await assert.rejects(inspectMainReceiptCoordinatorFixture(advancedCoordinator));
      assertClosed(advancedLease);
    }finally{
      remoteHead=updated;
      closeMainReceiptCoordinatorFixture(advancedCoordinator);
      closeMainReceiptPossessionFixture(advancedPossession);
      closeMainReceiptActivationFixture(advanced);
    }

    // The valid old genesis remains stale when the independent fixture
    // authority is already at the new head.
    const currentImage=readFileSync(activePath),genesisImage=readFileSync(live.backupPin.path);
    writeFileSync(activePath,genesisImage);
    try{await rejectedReopen(live);}finally{writeFileSync(activePath,currentImage);}

    const sidecar=activePath+'-wal';
    writeFileSync(sidecar,'fixture residual WAL',{flag:'wx',mode:0o600});
    try{await rejectedReopen(live);}finally{unlinkSync(sidecar);}

    const terminalFile=terminalPath(live),terminalImage=readFileSync(terminalFile);
    unlinkSync(terminalFile);
    try{await rejectedReopen(live);}finally{writeFileSync(terminalFile,terminalImage,{flag:'wx',mode:0o400});}
    chmodSync(terminalFile,0o600);
    writeFileSync(terminalFile,Buffer.concat([terminalImage.subarray(0,-1),Buffer.from(' ')]));
    chmodSync(terminalFile,0o400);
    try{await rejectedReopen(live);}
    finally{chmodSync(terminalFile,0o600);writeFileSync(terminalFile,terminalImage);chmodSync(terminalFile,0o400);}

    const displaced=join(f.root,'f1a-displaced-main.sqlite');
    renameSync(activePath,displaced);
    try{
      copyFileSync(displaced,activePath);chmodSync(activePath,0o600);
      await rejectedReopen(live);
    }finally{renameSync(displaced,activePath);}

    remoteHead=signed.verifiedHandover.payload.newGenesis;
    const otherTerminal=terminalPath(other),otherBytes=readFileSync(otherTerminal);
    chmodSync(otherTerminal,0o600);writeFileSync(otherTerminal,terminalImage);chmodSync(otherTerminal,0o400);
    try{await rejectedReopen(other);}
    finally{chmodSync(otherTerminal,0o600);writeFileSync(otherTerminal,otherBytes);chmodSync(otherTerminal,0o400);}

    const materialRace=await setup('f1a-authority-e2-drift');
    const linkDrift=changedArtifact(join(materialRace.selected.outputDirectory,'candidate-link.json'));
    const activationDrift=authorityWithDrift(linkDrift),raceFd=materialRace.leaseFd();
    try{
      await assert.rejects(activate(materialRace,activationDrift.authority,{},raceFd));
      assertClosed(raceFd);
      assert.deepEqual(activationDrift.calls,['observeHead','observeFinalization']);
      assert.equal(permissions(materialRace.built.targetFile.path),0o444);
      assert.equal(existsSync(terminalPath(materialRace)),false);
    }finally{linkDrift.restore();}
    assert.equal(existsSync(intentPath(materialRace)),true);
    await rejectedReopen(materialRace);
    await assert.rejects(activate(materialRace));
    assert.equal(existsSync(terminalPath(materialRace)),false);

    for(const drift of ['intent','early-terminal']){
      const bundle=await setup(`f1a-authority-${drift}`),path=bundle.built.targetFile.path,fd=bundle.leaseFd();
      const before=lstatSync(path,{bigint:true}),terminalFile=terminalPath(bundle);
      let changedIntent;
      const change=()=>{
        if(drift==='intent'){
          changedIntent=changedArtifact(intentPath(bundle));
          changedIntent.change();
        }else{
          writeFileSync(terminalFile,'premature terminal',{flag:'wx',mode:0o400});
        }
      };
      const proof=authorityWithDrift({change});
      try{
        await assert.rejects(activate(bundle,proof.authority,{},fd));
        assertClosed(fd);
        assert.deepEqual(proof.calls,['observeHead','observeFinalization']);
        assert.equal(permissions(path),0o444);
        assert.equal(lstatSync(path,{bigint:true}).ctimeNs,before.ctimeNs);
        assert.equal(existsSync(terminalFile),drift==='early-terminal');
        if(drift==='early-terminal')assert.equal(readFileSync(terminalFile,'utf8'),'premature terminal');
      }finally{changedIntent?.restore();}
      await rejectedReopen(bundle);
      await assert.rejects(activate(bundle));
    }

    const failures=[
      ['authority-diverged',0o444,makeAuthority(signed.verifiedHandover,async request=>({
        ...request,transport:'RESPONSE_RECEIVED',remoteState:'CONFIRMED',head:{...remoteHead,snapshot:'7'.repeat(64)},
      }))],
      ['authority-response-lost',0o444,makeAuthority(signed.verifiedHandover,async request=>({
        ...request,transport:'UNKNOWN',remoteState:'UNCERTAIN',head:null,
      }))],
      ['before-chmod',0o444,confirmedAuthority],['after-chmod',0o600,confirmedAuthority],
    ];
    for(const [name,mode,authority] of failures){
      const bundle=await setup(`f1a-${name}`),path=bundle.built.targetFile.path,fd=bundle.leaseFd();
      let fault=false;
      const assertFence=()=>{
        if(name.endsWith('-chmod')&&existsSync(intentPath(bundle))&&permissions(path)===mode){fault=true;return false;}
        return true;
      };
      await assert.rejects(activate(bundle,authority,{assertFence},fd));
      assertClosed(fd);
      if(name.endsWith('-chmod'))assert.equal(fault,true,name);
      const durableIntent=readFileSync(intentPath(bundle)),stat=lstatSync(path,{bigint:true});
      assert.equal(permissions(path),mode,name);
      assert.equal(existsSync(terminalPath(bundle)),false,name);
      assert.equal(hash(readFileSync(path)),bundle.built.targetFile.sha256,name);
      await rejectedReopen(bundle,authority);
      if(mode===0o444)await assert.rejects(activate(bundle));
      else await assert.rejects(bundle.openF0());
      assert.deepEqual(readFileSync(intentPath(bundle)),durableIntent,name);
      assert.equal(lstatSync(path,{bigint:true}).ctimeNs,stat.ctimeNs,name);
      assert.equal(existsSync(terminalPath(bundle)),false,name);
    }
    remoteHead=updated;
    const deathLease=live.leaseFd(),deathContext=await reopen(live,confirmedAuthority,deathLease);
    let deathPossession,deathCoordinator;
    try{
      const proof=await electMainReceiptActivationBindingFixture(deathContext);
      deathPossession=await transferMainReceiptBindingElectionFixture(proof);
      deathCoordinator=await openMainReceiptCoordinatorFixture(deathPossession);
      const {authorityPid}=inspectMainReceiptBindingPeerFixture(peer);
      const lateActivation=await setup('f1a-local-authority-death'),latePath=lateActivation.built.targetFile.path;
      const lateFd=lateActivation.leaseFd();
      const lateAuthority=makeAuthority(signed.verifiedHandover,async request=>({
        ...request,transport:'RESPONSE_RECEIVED',remoteState:'CONFIRMED',head:signed.verifiedHandover.payload.newGenesis,
      }));
      const pause=new Int32Array(new SharedArrayBuffer(4));
      let killedDuringLocalWork=false,deathObservedInFence=false;
      const assertFence=()=>{
        if(!killedDuringLocalWork&&permissions(latePath)===0o600){
          killedDuringLocalWork=true;
          process.kill(authorityPid,'SIGKILL');
          const until=Date.now()+5000;
          while(Date.now()<until){
            try{inspectMainReceiptBindingPeerFixture(peer);}
            catch(error){
              deathObservedInFence=error.message==='Processo autoritativo da fixture 0019 indisponível.';
              break;
            }
            Atomics.wait(pause,0,0,5);
          }
        }
        return true;
      };
      await assert.rejects(activate(lateActivation,lateAuthority,{assertFence},lateFd),{
        message:'Processo autoritativo da fixture 0019 indisponível.',
      });
      assert.equal(killedDuringLocalWork,true);
      assert.equal(deathObservedInFence,true);
      assert.equal(permissions(latePath),0o600);
      assert.equal(existsSync(intentPath(lateActivation)),true);
      assert.equal(existsSync(terminalPath(lateActivation)),false);
      assertClosed(lateFd);
      assert.throws(()=>inspectMainReceiptBindingPeerFixture(peer));
      await assert.rejects(inspectMainReceiptCoordinatorFixture(deathCoordinator));
      assertClosed(deathLease);
      await rejectedReopen(live);

      await assert.rejects(startMainReceiptBindingPeerFixture(scope));
    }finally{
      closeMainReceiptCoordinatorFixture(deathCoordinator);
      closeMainReceiptPossessionFixture(deathPossession);
      closeMainReceiptActivationFixture(deathContext);
    }
    assert.deepEqual(f.calls,originalCalls);
  });

  await t.test('refuses residual WAL and SHM on the same pinned source',async()=>{
    for(const suffix of ['-wal','-shm']){
      const sourcePath=sourcePin.path,sidecar=sourcePath+suffix;
      const outputDirectory=join(f.root,`pending${suffix}`);
      assert.deepEqual(inspectReceiptMigrationSealedFile(sourcePath),sourcePin);
      writeFileSync(sidecar,'residual SQLite fixture sidecar',{flag:'wx',mode:0o600});
      try{
        assert.throws(()=>inspectReceiptMigrationSealedFile(sourcePath),/Materialização candidata offline 0019 indisponível/);
        await assert.rejects(materializeMainReceiptMigrationCandidate({...input,sourcePin,outputDirectory}),/Materialização candidata offline 0019 indisponível/);
        assert.equal(existsSync(outputDirectory),false,suffix);
      }finally{unlinkSync(sidecar);}
      assert.deepEqual(inspectReceiptMigrationSealedFile(sourcePath),sourcePin);
    }
  });

  await t.test('seals the candidate and refuses stale sources, tampering and incomplete seals',async()=>{
    const built=await candidate();
    assert.equal(built.candidateOnly,true);
    assert.equal(built.authorityCurrent,false);
    assert.equal(built.activationPermitted,false);
    assert.notDeepEqual([sourcePin.dev,sourcePin.ino],[built.targetFile.dev,built.targetFile.ino]);
    assert.deepEqual(built.genesis,signed.verifiedHandover.payload.newGenesis);
    assert.deepEqual(verifyMainReceiptMigrationCandidate(input),built);
    assert.deepEqual(inspectReceiptMigrationSealedFile(sourcePin.path),sourcePin);

    const artifact=name=>readFileSync(join(outputDirectory,name));
    const manifest=JSON.parse(artifact('candidate-manifest.json'));
    assert.deepEqual(manifest.oldHead,oldHead);
    assert.deepEqual(manifest.newGenesis,built.genesis);
    assert.equal(manifest.target.sha256,built.targetFile.sha256);
    assert.equal(manifest.planSha256,evidence.planSha256);
    assert.equal(manifest.targetSchemaHash,evidence.target.schemaHash);
    assert.equal(manifest.targetIndexCatalogHash,evidence.target.indexCatalogHash);
    assert.throws(()=>parseMainCheckpointAnchor(artifact('candidate-anchor.json')));
    assert.throws(()=>parseMainCheckpointMigrationLink(artifact('candidate-link.json')));
    assert.throws(()=>parseMainCheckpointMigrationSeal(artifact('candidate-seal.json')));
    const db=new DatabaseSync(built.targetFile.path,{readOnly:true});
    try{
      assert.deepEqual({...db.prepare(headQuery).get()},built.genesis);
      for(const table of ['campaign_revision_receipts','posta_freshness_log'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0);
      assert.equal(db.prepare('SELECT count(*) n FROM schema_migrations').get().n,18);
      assert.equal(db.prepare('SELECT count(*) n FROM intake_consent_audit').get().n,1);
    }finally{db.close();}

    for(const [name,override] of [
      ['stale-source',{sourcePin:oldPin}],
      ['foreign-generation',{target:{...target,generationId:'foreign'}}],
      ['foreign-epoch',{target:{...target,epochId:'foreign'}}],
      ['wrong-key',{target:{...target,integrityKey:Buffer.alloc(32,52)}}],
      ['wrong-source-key',{source:{...source,integrityKey:Buffer.alloc(32,53)}}],
      ['reused-key',{target:{...target,integrityKey:source.integrityKey}}],
      ['mismatched-proof',{evidence:{...evidence,sourceMac:'7'.repeat(64)}}],
      ['legacy-plan',{plan:{...plan,protocol:'POSTA_MAIN_MIGRATION_PLAN_V2',version:2}}],
    ]){
      const rejectedDirectory=join(f.root,name);
      await assert.rejects(materializeMainReceiptMigrationCandidate({...input,...override,outputDirectory:rejectedDirectory}));
      assert.equal(existsSync(rejectedDirectory),false,name);
    }

    for(const name of ['candidate-link.json','candidate-seal.json','candidate-handover.json']){
      const path=join(outputDirectory,name),original=readFileSync(path);
      chmodSync(path,0o600);
      writeFileSync(path,Buffer.concat([original.subarray(0,-1),Buffer.from(' ')]));
      chmodSync(path,0o400);
      try{assert.throws(()=>verifyMainReceiptMigrationCandidate(input),undefined,name);}
      finally{chmodSync(path,0o600);writeFileSync(path,original);chmodSync(path,0o400);}
    }

    const movedTarget=join(f.root,'moved-target.sqlite');
    renameSync(built.targetFile.path,movedTarget);
    try{
      copyFileSync(movedTarget,built.targetFile.path);
      chmodSync(built.targetFile.path,0o444);
      assert.throws(()=>verifyMainReceiptMigrationCandidate(input));
    }finally{renameSync(movedTarget,built.targetFile.path);}

    const originalSource=join(f.root,'moved-source.sqlite');
    renameSync(sourcePin.path,originalSource);
    try{
      copyFileSync(originalSource,sourcePin.path);
      chmodSync(sourcePin.path,0o444);
      await assert.rejects(materializeMainReceiptMigrationCandidate({...input,outputDirectory:join(f.root,'replaced-source')}));
    }finally{renameSync(originalSource,sourcePin.path);}
    // The original inode's ctime legitimately changed during rename, so use
    // a separately pinned copy for the remaining fault-injection trials.
    const currentSourcePin=inspectReceiptMigrationSealedFile(sourcePin.path);


    for(const [phase,file] of [['before-seal','candidate-link.json'],['after-seal','candidate-seal.json']]){
      const outputDirectory=join(f.root,phase);
      let injected=false;
      const assertFence=()=>{
        if(existsSync(join(outputDirectory,file))){
          injected=true;
          assert.equal(existsSync(join(outputDirectory,marker)),false);
          return false;
        }
        return true;
      };
      await assert.rejects(materializeMainReceiptMigrationCandidate({...input,sourcePin:currentSourcePin,outputDirectory,assertFence}));
      assert.equal(injected,true,phase);
      assert.equal(existsSync(outputDirectory),false,phase);
    }
    assert.deepEqual(inspectReceiptMigrationSealedFile(sourcePin.path),currentSourcePin);
  });
}

test('offline 0018 V2 materialization seals a distinct inode without granting host selection',directoryFixtures,
  t=>verifyReceiptMigrationFixture(t));
test('projects the genuine offline 0018 to 0019 E2 as CLOSED with an independent protected pin',directoryFixtures,
  t=>verifyReceiptMigrationFixture(t,undefined,'closed-projection'));
for(const scenario of approvalModes){
  test(`isolated E2 approval: ${scenario}`,directoryFixtures,t=>verifyReceiptMigrationFixture(t,scenario));
}
for(const scenario of sameGenerationModes){
  test(`same-generation E2 preparation: ${scenario}`,directoryFixtures,t=>verifyReceiptMigrationFixture(t,undefined,scenario));
}
for(const scenario of ['lease-loss','write-lease-loss']){
  test(`read-only activation lease: ${scenario}`,directoryFixtures,t=>verifyReceiptMigrationFixture(t,undefined,scenario,true));
}
test('same-generation E2 review and approval over literal FD7',
  {skip:process.platform!=='linux'||!process.env.POSTA_FD7_V4_TEST},
  t=>verifyReceiptMigrationFixture(t,undefined,'fd7'));
test('stage native F1a systemd pair',
  {skip:process.platform!=='linux'||process.getuid()!==23101||!process.env.POSTA_ACTIVATED_PAIR_FD},
  t=>verifyReceiptMigrationFixture(t,undefined,'native-f1a-systemd',true));
for(const mode of ['live','denied','genesis-mismatch','authority-exit']){
  test('native F1a publication: '+mode,
    {skip:process.platform!=='linux'||process.getuid()!==23101||process.env.POSTA_NATIVE_F1A_TEST!=='1'},
    t=>verifyReceiptMigrationFixture(t,undefined,'native-f1a-'+mode,true));
}
