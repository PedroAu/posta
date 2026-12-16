import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {chmodSync,copyFileSync,lstatSync,readFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {backup,DatabaseSync} from 'node:sqlite';
import {executeOperationalCampaignRevisionFixture as execute, executeOperationalMainOperation} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {runOperationalCoordinatorRecovery} from '../server/intake/operational-coordinator-recovery.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {deriveFreshnessJournalEntryCommitment,authenticateMainCheckpointV2JournalHead,createMainCheckpointV2JournalHeadVerifier,createMainCheckpointV2JournalVerifier,inspectFreshnessJournal,closeFreshnessJournalVerifier} from '../server/intake/freshness-journal-verifier.mjs';
import {openMainCheckpointV2Gateway,closeMainCheckpointV2Gateway,describeMainCheckpointV2Gateway} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {parseMainCheckpointAnchor} from '../server/intake/main-checkpoint-v2-anchor.mjs';
import {FIXTURE_REVISION_RECEIPT_SCHEMA_PIN} from '../server/intake/operational-campaign-revision-fixture.mjs';
import {checkpointBusinessCatalogueHashV2} from '../server/intake/stage-revision-identity-schema-v2.mjs';
import {executeCampaignRevisionReceiptInTransaction} from '../server/campaign-revision-receipts.mjs';
import {operationalScheduleStore} from '../server/intake/operational-schedule-domain.mjs';
import {operationalV2AuthorityFixtureIdentity} from './helpers/operational-v2-authority-fixture.mjs';
import {createMainV3Fixture, createMainV3Supervisor} from './helpers/operational-main-v3-fixture.mjs';

const linux = {skip: process.platform !== 'linux'};
const options = {staging: true, compact: true, runtimeStatus: true, reviewedBatchSchema: true, queueControls: true, revisionIdentity: true, revisionReceipts: true};
const session = 'a'.repeat(64);
const approvalRequest = revision => ({session, campaign: 'campaign', operationId: randomUUID(), payload: {action: 'approve', revision}});
function reviewRequest() {
  const now = Date.now();
  return {session, campaign: 'campaign', operationId: randomUUID(), payload: {
    action: 'review', purpose: 'Cursos', windowStart: new Date(now + 60000).toISOString(), windowEnd: new Date(now + 3600000).toISOString(),
  }};
}
async function fixture(t, overrides = {}) {
  const saved = Object.fromEntries(['NODE_ENV', 'POSTA_TEST_SLICE', 'AWS_LAMBDA_FUNCTION_NAME'].map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const main = await createMainV3Fixture({...options, ...overrides, beforeSeal(db) {
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(session, 'actor', Date.now() + 86400000);
    overrides.beforeSeal?.(db);
  }});
  t.after(() => main.close());
  return main;
}

function rows(main, query) {
  const db = new DatabaseSync(main.mainPath, {readOnly: true});
  try { return db.prepare(query).all().map(row => ({...row})); } finally { db.close(); }
}

async function open(t, main, mode, clockErrorNs) {
  const context = await main.load();
  const supervisor = createMainV3Supervisor(context, mode, false, false, clockErrorNs);
  t.after(() => { closeOperationalSupervisorSession(supervisor); context.close(); });
  return {context, supervisor};
}

test('MAIN fixture confirms revision and approval, then replays without a fresh mutation', linux, async t => {
  const main = await fixture(t);
  const {context, supervisor} = await open(t, main);
  const request = reviewRequest();
  const created = await execute(context, supervisor, request);
  assert.equal(created.status, 201);
  const approved = await execute(context, supervisor, approvalRequest(created.body.id));
  assert.equal(approved.status, 200);
  assert.equal(approved.body.idempotent, false);
  assert.deepEqual(await execute(context, supervisor, request), created);
  await assert.rejects(execute(context, supervisor, {...request, payload: {...request.payload, purpose: 'Outra'}}), {status: 409});

  const journal = rows(main, 'SELECT operation_id,operation_type FROM posta_freshness_log ORDER BY position');
  assert.equal(journal.length, 2);
  assert.ok(journal.every(row => row.operation_type === 'campaign-revision'));
  const receipts = rows(main, 'SELECT authority_id,status FROM campaign_revision_receipts ORDER BY finished_at');
  assert.deepEqual(receipts.map(row => row.authority_id), journal.map(row => row.operation_id));
  assert.deepEqual(receipts.map(row => row.status), [201, 200]);
  assert.equal(rows(main, 'SELECT id FROM jobs').length, 0);
  assert.equal(main.calls.filter(call => call === 'reserve').length, 2);
  assert.equal(context.status().headPosition, '2');
});

test('MAIN confirms a committed revision after lost confirmation and replays its receipt', linux, async t => {
  const main = await fixture(t, {holdConfirmation: true});
  const normal = await open(t, main);
  const request = reviewRequest();
  await assert.rejects(execute(normal.context, normal.supervisor, request), {status: 503});
  const receipt = rows(main, 'SELECT authority_id,revision_id,status FROM campaign_revision_receipts');
  assert.equal(receipt.length, 1);
  assert.equal(receipt[0].status, 201);
  assert.deepEqual(rows(main, 'SELECT operation_id,operation_type FROM posta_freshness_log'), [
    {operation_id: receipt[0].authority_id, operation_type: 'campaign-revision'},
  ]);
  assert.equal(rows(main, 'SELECT position FROM posta_freshness_head')[0].position, '1');

  main.releaseConfirm();
  const recovery = await open(t, main, 'recovery');
  const recovered = await runOperationalCoordinatorRecovery(recovery.context, recovery.supervisor);
  assert.equal(recovered.reconciled, true);
  const reopened = await open(t, main);
  const result = await execute(reopened.context, reopened.supervisor, request);
  assert.equal(result.status, 201);
  assert.equal(result.body.id, receipt[0].revision_id);
  assert.equal(main.calls.filter(call => call === 'reserve').length, 1);
  assert.deepEqual(rows(main, 'SELECT authority_id,revision_id,status FROM campaign_revision_receipts'), receipt);
});

test('MAIN fixture recovers uncommitted PREPARED and CANCELLING claims without effects', linux, async t => {
  for (const initialState of ['PREPARED', 'CANCELLING']) await t.test(initialState, async st => {
    let failBeforeCommit = true, challenge;
    const main = await fixture(st, {revisionRecoveryProbe(method, payload, reply) {
      if (failBeforeCommit && method === 'observe' && payload.operationType === 'campaign-revision') {
        failBeforeCommit = false;
        return {...reply, remoteState: 'UNCERTAIN'};
      }
      if (method === 'discoverPrepared' && challenge === 'identity') return {...reply, operation: {...reply.operation, operationId: 'b'.repeat(64)}};
      if (method === 'discoverPrepared' && challenge === 'type') return {...reply, operation: {...reply.operation, operationType: 'queue-operation'}};
      if (method === 'discoverPrepared' && challenge === 'predecessor') return {...reply, operation: {...reply.operation, previousCommitment: 'a'.repeat(64)}};
      if (method === 'discoverPrepared' && challenge === 'state') {
        const {operation: _operation, ...rest} = reply;
        return {...rest, remoteState: 'UNCERTAIN'};
      }
      return reply;
    }});
    const {context, supervisor} = await open(st, main);
    const request = reviewRequest();
    const original = rows(main, 'SELECT id,invalidated_at FROM campaign_revisions');
    await assert.rejects(execute(context, supervisor, request), {status: 503});
    assert.deepEqual(rows(main, 'SELECT id,invalidated_at FROM campaign_revisions'), original);
    assert.equal(rows(main, 'SELECT * FROM campaign_revision_receipts').length, 0);
    assert.equal(rows(main, 'SELECT * FROM posta_freshness_log').length, 0);

    if (initialState === 'CANCELLING') main.setRevisionRecoveryCancelling();
    for (const fault of ['identity', 'type', 'predecessor', 'state']) {
      challenge = fault;
      await assert.rejects(main.load(), /unavailable/);
    }
    challenge = undefined;
    const normal = await open(st, main);
    await assert.rejects(execute(normal.context, normal.supervisor, request), {status: 503});
    await assert.rejects(executeOperationalMainOperation(normal.context, normal.supervisor, 'reconcile-uncommitted', {}), /unavailable/);
    const recovery = await open(st, main, 'recovery');
    await assert.rejects(executeOperationalMainOperation(recovery.context, recovery.supervisor, 'reconcile-committed', {}), /unavailable/);
    const result = await executeOperationalMainOperation(recovery.context, recovery.supervisor, 'reconcile-uncommitted', {});
    assert.equal(result.reconciled, true);
    assert.deepEqual(rows(main, 'SELECT operation_type FROM posta_freshness_log'), [{operation_type: 'cancel-campaign-revision'}]);
    assert.deepEqual(rows(main, 'SELECT id,invalidated_at FROM campaign_revisions'), original);
    assert.equal(rows(main, 'SELECT * FROM campaign_revision_receipts').length, 0);
    const ready = await open(st, main);
    assert.deepEqual(await execute(ready.context, ready.supervisor, request), {
      status: 409, body: {error: 'Operação cancelada na recuperação.', reason: 'recovered_cancellation'},
    });
    assert.deepEqual(await execute(ready.context, ready.supervisor, {...request, payload: {...request.payload, purpose: 'Outro'}}), {
      status: 409, body: {error: 'Operação cancelada na recuperação.', reason: 'recovered_cancellation'},
    });
    assert.equal(main.calls.filter(call => call === 'reserve').length, 1);
    assert.equal(main.calls.filter(call => call === 'claimCancellation').length, Number(initialState === 'PREPARED'));
    assert.equal(main.calls.filter(call => call === 'finalizeCancellation').length, 1);
  });
});

test('MAIN rejects unauthenticated scope or uncertain expiry before reserve and records certain expiry', linux, async t => {
  const foreign = 'b'.repeat(64);
  const main = await fixture(t, {beforeSeal(db) {
    db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('foreign', 'Foreign', 0, '{}');
    db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('other', 'foreign', 'other@example.invalid', 'Other', 'fixture');
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(foreign, 'other', Date.now() + 86400000);
  }});
  const {context, supervisor} = await open(t, main, 'normal', 60000000000n);
  const request = reviewRequest();
  const before = main.calls.length;
  await assert.rejects(execute(context, supervisor, {...request, session: ''}), {status: 401});
  await assert.rejects(execute(context, supervisor, {...request, session: foreign}), {status: 403});
  assert.equal(main.calls.length, before);

  const end = Date.now();
  const expiring = {...request, payload: {...request.payload, windowStart: new Date(end - 120000).toISOString(),
    windowEnd: new Date(end).toISOString()}};
  await assert.rejects(execute(context, supervisor, expiring), {status: 503});
  assert.equal(main.calls.filter(call => call === 'reserve').length, 0);
  const expired = {...expiring, payload: {...expiring.payload, windowStart: new Date(end - 240000).toISOString(),
    windowEnd: new Date(end - 120000).toISOString()}};
  const rejected = await execute(context, supervisor, expired);
  assert.equal(rejected.status, 409);
  assert.equal(rows(main, 'SELECT reject_code FROM campaign_revision_receipts')[0].reject_code, 'review_window_expired');
  assert.deepEqual(await execute(context, supervisor, expired), rejected);
  assert.equal(main.calls.filter(call => call === 'reserve').length, 1);
});

const headFields=['position','version','commitment','snapshot'];
const shaFile=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
function pinFixtureImage(path,mode){
  assert.equal(realpathSync(path),path);
  const stat=lstatSync(path,{bigint:true});
  assert.ok(stat.isFile());
  assert.equal(stat.nlink,1n);
  assert.equal(stat.uid,BigInt(process.getuid()));
  assert.equal(stat.gid,BigInt(process.getgid()));
  assert.equal(stat.mode&0o7777n,mode);
  for(const suffix of ['-wal','-shm','-journal'])assert.throws(()=>lstatSync(path+suffix),{code:'ENOENT'});
  return {path,dev:stat.dev,ino:stat.ino,uid:stat.uid,gid:stat.gid,nlink:stat.nlink,mode:stat.mode};
}

function recoveryConfig(main,db){
  const anchor=parseMainCheckpointAnchor(readFileSync(join(main.credentialDirectory,'posta-intake-main-anchor')));
  const integrityKey=readFileSync(join(main.credentialDirectory,'posta-intake-main-integrity-key'));
  const settings=Object.fromEntries(['installationId','storeId','generationId','epochId','policyVersion','genesis','maxRows','maxBytes','maxJournalEntries'].map(key=>[key,anchor[key]]));
  return {anchor,config:{...settings,db,integrityKey,assertFence:()=>true,resourceKind:'main',orderedSpool:false}};
}

async function authenticateRecoveryImage(main,path){
  const db=new DatabaseSync(path,{readOnly:true});
  const {anchor,config}=recoveryConfig(main,db);
  const {integrityKey}=config;
  let headVerifier,gateway,journal;
  try{
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON');
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row=>row.integrity_check),['ok']);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.equal(checkpointBusinessCatalogueHashV2(db),FIXTURE_REVISION_RECEIPT_SCHEMA_PIN);
    assert.equal(createHash('sha256').update(integrityKey).digest('hex'),anchor.integrityKeySha256);
    headVerifier=createMainCheckpointV2JournalHeadVerifier(config);
    db.exec('BEGIN');
    const authenticated=authenticateMainCheckpointV2JournalHead(headVerifier);
    gateway=openMainCheckpointV2Gateway({...config,expectedRoot:authenticated.snapshot});
    const catalogue=describeMainCheckpointV2Gateway(gateway);
    assert.equal(catalogue.schemaHash,anchor.checkpoint.schemaHash);
    assert.equal(catalogue.indexCatalogHash,anchor.checkpoint.indexCatalogHash);
    db.exec('ROLLBACK');
    journal=createMainCheckpointV2JournalVerifier(config,gateway);
    db.exec('BEGIN');
    const verified=await inspectFreshnessJournal(journal);
    assert.equal(verified.journalVerified,true);
    assert.equal(verified.snapshotVerified,true);
    assert.equal(verified.authorityCurrent,false);
    return {
      head:Object.fromEntries(headFields.map(key=>[key,verified[key]])),
      journal:db.prepare('SELECT * FROM posta_freshness_log ORDER BY CAST(position AS INTEGER)').all().map(row=>({...row})),
      receipts:db.prepare('SELECT * FROM campaign_revision_receipts ORDER BY authority_id').all().map(row=>({...row})),
    };
  }finally{
    if(journal)closeFreshnessJournalVerifier(journal);
    if(gateway)closeMainCheckpointV2Gateway(gateway);
    if(headVerifier)closeFreshnessJournalVerifier(headVerifier);
    integrityKey.fill(0);
    db.close();
  }
}

async function backupRecoveryImage(main,label,binding){
  assert.deepEqual(pinFixtureImage(main.mainPath,0o600n),binding);
  const path=join(main.root,`${label}.sqlite`),db=new DatabaseSync(main.mainPath,{readOnly:true});
  try{await backup(db,path);}finally{db.close();}
  chmodSync(path,0o400);
  const pin=pinFixtureImage(path,0o400n),sha=shaFile(path);
  assert.notDeepEqual([pin.dev,pin.ino],[binding.dev,binding.ino]);
  const image=await authenticateRecoveryImage(main,path);
  assert.deepEqual(pinFixtureImage(path,0o400n),pin);
  assert.equal(shaFile(path),sha);
  return {path,pin,sha,image};
}

async function restoreRecoveryImage(main,saved,binding){
  assert.deepEqual(pinFixtureImage(main.mainPath,0o600n),binding);
  assert.deepEqual(pinFixtureImage(saved.path,0o400n),saved.pin);
  assert.equal(shaFile(saved.path),saved.sha);
  const source=new DatabaseSync(saved.path,{readOnly:true});
  try{await backup(source,main.mainPath);}finally{source.close();}
  assert.deepEqual(pinFixtureImage(main.mainPath,0o600n),binding);
  assert.deepEqual(pinFixtureImage(saved.path,0o400n),saved.pin);
  assert.equal(shaFile(saved.path),saved.sha);
}

function closeTestMain({context,supervisor}){
  closeOperationalSupervisorSession(supervisor);
  context.close();
}

test('0019 restores authenticated backups to the pinned fixture inode and recovers the same authority',linux,async t=>{
  let loseBeforeCommit=false;
  const main=await fixture(t,{revisionRecoveryProbe(method,payload,reply){
    if(loseBeforeCommit&&method==='observe'&&payload.operationType==='campaign-revision'){
      loseBeforeCommit=false;
      return {...reply,remoteState:'UNCERTAIN'};
    }
    return reply;
  }});
  assert.equal(lstatSync(main.root,{bigint:true}).mode&0o7777n,0o700n);
  const binding=pinFixtureImage(main.mainPath,0o600n);
  const materials=[join(main.credentialDirectory,'posta-intake-main-anchor'),join(main.root,'anchor.sha256'),
    ...['link.json','seal.json','rebuild-evidence.json','source-manifest.json','finalization-evidence.json'].map(name=>join(main.migration,name))];
  const seals=materials.map(shaFile),authority=main.client;
  const counts=()=>Object.fromEntries(['reserve','confirm','finalizeCancellation'].map(name=>[name,main.calls.filter(call=>call===name).length]));
  const genesis=await backupRecoveryImage(main,'restore-genesis',binding);
  assert.equal(genesis.image.head.position,'0');
  assert.deepEqual(genesis.image.receipts,[]);
  assert.deepEqual(genesis.image.journal,[]);

  const normal=await open(t,main),review=reviewRequest();
  const original=await execute(normal.context,normal.supervisor,review);
  assert.equal(original.status,201);
  const approval=approvalRequest(original.body.id);
  main.holdConfirm();
  await assert.rejects(execute(normal.context,normal.supervisor,approval),{status:503});
  closeTestMain(normal);
  const pending={
    head:rows(main,'SELECT position,version,commitment,snapshot FROM posta_freshness_head')[0],
    journal:rows(main,'SELECT * FROM posta_freshness_log ORDER BY CAST(position AS INTEGER)'),
    receipts:rows(main,'SELECT * FROM campaign_revision_receipts ORDER BY authority_id'),
  };
  assert.equal(pending.head.position,'2');
  assert.deepEqual(pending.receipts.map(row=>row.status).sort(),[200,201]);

  main.releaseConfirm();
  const recovery=await open(t,main,'recovery');
  assert.equal(recovery.context.status().recoveryRequired,true);
  assert.equal((await runOperationalCoordinatorRecovery(recovery.context,recovery.supervisor)).reconciled,true);
  closeTestMain(recovery);
  const confirmed=await backupRecoveryImage(main,'restore-confirmed',binding);
  assert.deepEqual(confirmed.image,pending);
  assert.deepEqual(confirmed.image.receipts.map(row=>row.authority_id).sort(),confirmed.image.journal.map(row=>row.operation_id).sort());
  const beforeRestore=counts();

  await restoreRecoveryImage(main,genesis,binding);
  assert.deepEqual(rows(main,'SELECT position,version,commitment,snapshot FROM posta_freshness_head'),[genesis.image.head]);
  const staleProbeStart=main.calls.length;
  await assert.rejects(main.probeRecoveryReopen(),/operational main coordinator context unavailable/);
  assert.deepEqual(main.calls.slice(staleProbeStart),['observeHead','discoverPrepared']);
  assert.deepEqual(counts(),beforeRestore);

  await restoreRecoveryImage(main,confirmed,binding);
  const restored=await open(t,main);
  assert.equal(restored.context.status().authorityHeadObserved,true);
  assert.equal(restored.context.status().headPosition,confirmed.image.head.position);
  assert.deepEqual(await execute(restored.context,restored.supervisor,review),original);
  const approved=await execute(restored.context,restored.supervisor,approval);
  const approvalReceipt=confirmed.image.receipts.find(row=>row.action==='approve');
  assert.deepEqual(approved,{status:200,body:{
    id:approvalReceipt.approval_id,revision:approvalReceipt.revision_id,actor:approvalReceipt.actor,
    approvedAt:approvalReceipt.finished_at,idempotent:false,
  }});
  assert.deepEqual(await execute(restored.context,restored.supervisor,approval),approved);
  assert.deepEqual(counts(),beforeRestore);
  assert.deepEqual(rows(main,'SELECT * FROM posta_freshness_log ORDER BY CAST(position AS INTEGER)'),confirmed.image.journal);
  assert.deepEqual(rows(main,'SELECT * FROM campaign_revision_receipts ORDER BY authority_id'),confirmed.image.receipts);

  const cancelled=reviewRequest();
  loseBeforeCommit=true;
  await assert.rejects(execute(restored.context,restored.supervisor,cancelled),{status:503});
  closeTestMain(restored);
  await restoreRecoveryImage(main,confirmed,binding);
  const cancelContext=await open(t,main,'recovery');
  assert.equal(cancelContext.context.status().recoveryRequired,true);
  await assert.rejects(runOperationalCoordinatorRecovery(cancelContext.context,cancelContext.supervisor),/unavailable/);
  const cancellation=await executeOperationalMainOperation(cancelContext.context,cancelContext.supervisor,'reconcile-uncommitted',{});
  assert.equal(cancellation.reconciled,true);
  closeTestMain(cancelContext);
  const cancelledImage=await backupRecoveryImage(main,'restore-cancelled',binding);
  assert.equal(cancelledImage.image.head.position,'3');
  assert.equal(cancelledImage.image.head.snapshot,confirmed.image.head.snapshot);
  assert.deepEqual(cancelledImage.image.receipts,confirmed.image.receipts);
  assert.deepEqual(cancelledImage.image.journal.slice(0,-1),confirmed.image.journal);
  assert.equal(cancelledImage.image.journal.at(-1).operation_type,'cancel-campaign-revision');
  assert.deepEqual(counts(),{...beforeRestore,reserve:beforeRestore.reserve+1,finalizeCancellation:beforeRestore.finalizeCancellation+1});

  await restoreRecoveryImage(main,cancelledImage,binding);
  const reopened=await open(t,main),afterCancellation=counts();
  assert.deepEqual(await execute(reopened.context,reopened.supervisor,cancelled),{
    status:409,body:{error:'Operação cancelada na recuperação.',reason:'recovered_cancellation'},
  });
  assert.deepEqual(await execute(reopened.context,reopened.supervisor,review),original);
  assert.deepEqual(await execute(reopened.context,reopened.supervisor,approval),approved);
  assert.deepEqual(counts(),afterCancellation);
  assert.deepEqual(rows(main,'SELECT * FROM posta_freshness_log ORDER BY CAST(position AS INTEGER)'),cancelledImage.image.journal);
  closeTestMain(reopened);
  assert.deepEqual(materials.map(shaFile),seals);
  assert.equal(main.client,authority);
  assert.deepEqual(pinFixtureImage(main.mainPath,0o600n),binding);
  assert.deepEqual(rows(main,'SELECT id FROM jobs'),[]);

  const driftCases=[
    ['catalogue',db=>db.exec('CREATE INDEX fixture_receipt_drift ON campaign_revision_receipts(action)')],
    ['receipt',db=>{
      const triggers=db.prepare("SELECT name,sql FROM sqlite_schema WHERE name IN ('campaign_revision_receipt_no_update','posta_v2_capture_update_campaign_revision_receipts')").all();
      assert.equal(triggers.length,2);
      for(const trigger of triggers)db.exec(`DROP TRIGGER "${trigger.name}"`);
      db.prepare('UPDATE campaign_revision_receipts SET request_digest=?').run('7'.repeat(64));
      for(const trigger of triggers)db.exec(trigger.sql);
    }],
    ['journal',db=>db.prepare('UPDATE posta_freshness_log SET commitment=? WHERE position=?').run('7'.repeat(64),'1')],
  ];
  for(const [name,mutate] of driftCases){
    const path=join(main.root,`restore-drift-${name}.sqlite`);
    copyFileSync(confirmed.path,path);
    chmodSync(path,0o600);
    const writer=new DatabaseSync(path);
    try{mutate(writer);}finally{writer.close();}
    chmodSync(path,0o400);
    pinFixtureImage(path,0o400n);
    await assert.rejects(authenticateRecoveryImage(main,path),undefined,name);
  }
});

// These copies deliberately carry a valid local chain and an unchanged physical
// checkpoint. A correct MAC alone cannot establish a receipt's causal origin.
test('0019 full recovery rejects valid journal MACs disconnected from the receipt set',linux,async t=>{
  const main=await fixture(t);
  const binding=pinFixtureImage(main.mainPath,0o600n);
  const empty=await backupRecoveryImage(main,'empty',binding);
  const normal=await open(t,main);
  const created=await execute(normal.context,normal.supervisor,reviewRequest());
  assert.equal(created.status,201);
  closeTestMain(normal);
  const reviewed=await backupRecoveryImage(main,'reviewed',binding);
  const id=reviewed.image.receipts[0].authority_id;

  // A physically checkpointed receipt whose authority ID matches the journal
  // but does not belong to its claimed actor/tenant/operation.
  const foreign=await fixture(t,{beforeSeal(db){
    db.prepare(`INSERT INTO campaign_revision_receipts VALUES(
      'tenant','actor','absent',?,?,1,'review',?,?,404,NULL,NULL,NULL,'campaign_not_found')`)
      .run(randomUUID(),id,'b'.repeat(64),new Date().toISOString());
  }});
  const foreignImage={path:foreign.mainPath,image:{head:rows(foreign,'SELECT snapshot FROM posta_freshness_head')[0]}};

  for(const [label,owner,source,entries] of [
    ['missing',main,empty,[['campaign-revision',id]]],
    ['orphan',main,reviewed,[['checkpoint',id]]],
    ['mismatched',main,reviewed,[['campaign-revision','e'.repeat(64)]]],
    ['cancelled',main,reviewed,[['checkpoint','e'.repeat(64)],['cancel-campaign-revision',id]]],
    ['foreign-scope',foreign,foreignImage,[['campaign-revision',id]]],
  ])await t.test(label,async()=>{
    const path=join(main.root,label+'.sqlite');
    copyFileSync(source.path,path);
    chmodSync(path,0o600);
    writeSyntheticChain(owner,path,source.image.head.snapshot,entries);
    await assert.rejects(authenticateRecoveryImage(owner,path),/external journal unavailable/);
  });
});

function writeSyntheticChain(owner,path,snapshot,entries){
  const db=new DatabaseSync(path);
  const {config}=recoveryConfig(owner,db);
  const head=createMainCheckpointV2JournalHeadVerifier(config);
  try{
    db.exec('BEGIN IMMEDIATE; DELETE FROM posta_freshness_log');
    let prior=config.genesis;
    for(const [operationType,operationId] of entries){
      const entry={previousCommitment:prior.commitment,operationId,operationType,
        position:String(BigInt(prior.position)+1n),version:String(BigInt(prior.version)+2n),
        snapshot:snapshot};
      const commitment=deriveFreshnessJournalEntryCommitment(head,entry);
      db.prepare('INSERT INTO posta_freshness_log VALUES(?,?,?,?,?,?,?)')
        .run(entry.position,entry.version,operationId,operationType,entry.previousCommitment,entry.snapshot,commitment);
      prior={...entry,commitment};
    }
    db.prepare('UPDATE posta_freshness_head SET position=?,version=?,commitment=?,snapshot=?')
      .run(prior.position,prior.version,prior.commitment,prior.snapshot);
    assert.equal(authenticateMainCheckpointV2JournalHead(head).snapshot,snapshot);
    db.exec('COMMIT');
  }finally{
    closeFreshnessJournalVerifier(head);
    config.integrityKey.fill(0);
    db.close();
  }
}

test('0019 inherited receipts require verified provenance and cannot be reused by any journal kind',linux,async t=>{
  const main=await fixture(t,{beforeSeal(db){
    const {id:revision}=db.prepare("SELECT id FROM campaign_revisions WHERE tenant='tenant' AND campaign='campaign'").get();
    const prior={installationId:operationalV2AuthorityFixtureIdentity.installationId,storeId:'main',
      actor:'actor',tenant:'tenant',campaign:'campaign',operationId:randomUUID(),payload:{action:'approve',revision}};
    assert.equal(executeCampaignRevisionReceiptInTransaction(operationalScheduleStore(db),prior,Date.now()).status,200);
  }});
  const [{authority_id:id}]=rows(main,'SELECT authority_id FROM campaign_revision_receipts');
  // An independent database handle without the authenticated source projection
  // must not infer historical ownership just because no operation is present.
  await assert.rejects(authenticateRecoveryImage(main,main.mainPath),/external journal unavailable/);
  const initial=await open(t,main);
  assert.equal((await execute(initial.context,initial.supervisor,reviewRequest())).status,201);
  closeTestMain(initial);
  const reopened=await open(t,main);
  closeTestMain(reopened);
  const [entry]=rows(main,'SELECT operation_id,snapshot FROM posta_freshness_log');
  const calls=main.calls.length;
  for(const kind of ['checkpoint','campaign-revision','cancel-campaign-revision']){
    writeSyntheticChain(main,main.mainPath,entry.snapshot,[['campaign-revision',entry.operation_id],[kind,id]]);
    await assert.rejects(main.load(),/external journal unavailable/);
    assert.equal(main.calls.length,calls);
  }
});
