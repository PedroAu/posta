import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {chmodSync,closeSync,copyFileSync,fstatSync,mkdtempSync,openSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {hashPasswordCredential} from '../../server/password-credential.mjs';
import {applyOperationalAuthRequest,captureOperationalAuthRequest,discardOperationalAuthPassword,
  newOperationalSessionMaterial,operationalAuthAuthorityId,
  readOperationalLoginCandidate,verifyOperationalLoginPassword} from '../../server/intake/operational-auth-domain.mjs';
import {authenticateMainCheckpointV2JournalHead,closeFreshnessJournalVerifier,
  createMainCheckpointV2JournalHeadVerifier,deriveFreshnessJournalEntryCommitment} from '../../server/intake/freshness-journal-verifier.mjs';
import {beginMainCheckpointV2Mutation,closeMainCheckpointV2Gateway,finishMainCheckpointV2Mutation,
  openMainCheckpointV2Gateway} from '../../server/intake/main-checkpoint-v2-gateway.mjs';
import {campaignApprovalSql,createCampaignApprovalOperations} from '../../server/campaign-approvals-engine.mjs';
import {campaignRevisionInspectOperation,readCampaignRevisionInspection} from '../../server/campaign-approval-inspection-contract.mjs';
import {parseStoredCampaign} from '../../server/campaign-content-contract.mjs';
import {operationalScheduleStore} from '../../server/intake/operational-schedule-domain.mjs';
import {createOwnerRevisionOrigin} from './owner-revision-origin.mjs';

export {isolateOwnerRevision} from './owner-revision-origin.mjs';

export async function setup(t,{revision = false,restart,sessionKeys,changeSeed} = {}) {
  const password = randomUUID(), saved = hashPasswordCredential(password);
  const reviewer = revision && revisionSeed();
  let dispatch;
  const live = {
    sessionKeys,
    seed(db,next) {
      db.prepare('UPDATE users SET password=?').run(saved);
      if (reviewer) reviewer.populate(db,next);
      changeSeed?.(db,next);
    },
    open(t, pair) {
      const dir = mkdtempSync(join(realpathSync(tmpdir()), 'owner-active-')), path = join(dir, 'active.sqlite');
      t.after(() => rmSync(dir,{recursive:true,force:true}));
      copyFileSync(pair.target.path,path);
      chmodSync(path,0o600);
      const db = new DatabaseSync(path);
      db.exec('PRAGMA journal_mode=WAL');
      db.close();
      const fd = openSync(path,'r');
      t.after(() => closeSync(fd));
      const {dev,ino} = fstatSync(fd,{bigint:true});
      return {...pair,active:{fd,path},authFingerprintKey:Buffer.alloc(32,33),
        selection:{archive:pair.selection,activeMainDev:String(dev),activeMainIno:String(ino)}};
    },
    attach(writer) { dispatch = writer; },
  };
  const fixture = await createOwnerRevisionOrigin(t,{live,restart});
  return {...fixture,password,dispatch,revision:reviewer?.revision};
}

// Keep the pre-login snapshot in another process to prevent a checkpoint on
// writer close. A reader using immutable=1 would miss the committed session.
export async function holdReader(t,path) {
  const child = spawn('python3',['-I','-B','-c',`
import sqlite3, sys
db = sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True)
db.execute("BEGIN")
assert db.execute("SELECT count(*) FROM sessions").fetchone()[0] == 0
print("ready",flush=True)
sys.stdin.read()
db.close()
`,path],{stdio:['pipe','pipe','inherit']});
  t.after(() => child.kill());
  const done = once(child,'exit');
  const [bytes] = await Promise.race([once(child.stdout,'data'),done.then(([code,signal]) => {
    throw new Error(`WAL reader exited before readiness (${signal ?? code})`);
  })]);
  assert.equal(bytes.toString(),'ready\n');
  return async () => {
    child.stdin.end();
    assert.equal((await done)[0],0);
  };
}

// Test-only writer using the real password, session, V2 tree and journal code.
// Only the restart writer requests an FD6 grant. All authority tables are synthetic.
export async function login({pair,dispatch,password,begin}, {change, mismatch = false} = {}) {
  const anchor = JSON.parse(pair.target.anchorBytes), db = new DatabaseSync(pair.active.path);
  const fields = ['installationId','generationId','epochId','storeId','policyVersion','genesis','maxRows','maxBytes','maxJournalEntries'];
  const config = {...Object.fromEntries(fields.map(k => [k,anchor[k]])),db,integrityKey:pair.target.integrityKey,
    assertFence:pair.assertFence,resourceKind:'main',orderedSpool:false};
  let verifier,gateway;
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; PRAGMA wal_autocheckpoint=0');
    const raw = captureOperationalAuthRequest({operation:'auth.login',operationId:randomUUID(),session:'',
      payload:{email:anchor.ownerEmail,password}});
    const candidate = readOperationalLoginCandidate(db,anchor,raw);
    assert.ok(await verifyOperationalLoginPassword(raw,candidate));
    const request = discardOperationalAuthPassword(raw);
    if (begin) await begin(anchor,request);
    const operationId = operationalAuthAuthorityId(anchor,request), operationType = 'auth-session';
    const operation = {operationId,operationType,expectedVersion:anchor.genesis.version,
      previousPosition:anchor.genesis.position,previousCommitment:anchor.genesis.commitment};
    assert.equal((await dispatch('reserve',operation)).transport,'RESPONSE_RECEIVED');
    assert.equal((await dispatch('observe',operation)).remoteState,'PREPARED');
    verifier = createMainCheckpointV2JournalHeadVerifier(config);
    db.exec('BEGIN IMMEDIATE');
    const head = authenticateMainCheckpointV2JournalHead(verifier);
    assert.equal(head.commitment,operation.previousCommitment);
    gateway = openMainCheckpointV2Gateway({...config,expectedRoot:head.snapshot});
    beginMainCheckpointV2Mutation(gateway,head.snapshot);
    const persisted = mismatch ? {...request,operationId:randomUUID()} : request;
    const {cookie} = applyOperationalAuthRequest(db,anchor,persisted,candidate,newOperationalSessionMaterial());
    change?.(db);
    const snapshot = finishMainCheckpointV2Mutation(gateway).commitment;
    const position = '1', version = '44';
    const commitment = deriveFreshnessJournalEntryCommitment(verifier,{
      previousCommitment:head.commitment,operationId,operationType,position,version,snapshot,
    });
    db.prepare('INSERT INTO main.posta_freshness_log VALUES(?,?,?,?,?,?,?)')
      .run(position,version,operationId,operationType,head.commitment,snapshot,commitment);
    const update = db.prepare(`UPDATE main.posta_freshness_head SET position=?,version=?,commitment=?,snapshot=?
      WHERE singleton=1 AND position=? AND version=? AND commitment=? AND snapshot=?`)
      .run(position,version,commitment,snapshot,head.position,head.version,head.commitment,head.snapshot);
    assert.equal(update.changes,1);
    if (begin) pair.assertFence();
    db.exec('COMMIT');
    return {cookie,commitment,async confirm() {
      const payload = {...operation,position,nextCommitment:commitment};
      assert.equal((await dispatch('confirm',payload)).transport,'RESPONSE_RECEIVED');
      assert.equal((await dispatch('observe',payload)).remoteState,'CONFIRMED');
    }};
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    if (gateway) closeMainCheckpointV2Gateway(gateway);
    if (verifier) closeFreshnessJournalVerifier(verifier);
    db.close();
  }
}

// Create the revision once with the real engine in 0018. Copy its exact
// persisted fields into 0019 and let both sets of triggers derive identity
// and members. Never regenerate a second UUID or create an approval.
function revisionSeed() {
  const now = Date.now(), created = new Date(now).toISOString();
  const address = 'private-member@example.invalid';
  const campaign = {name:'Curso de folha',status:'draft',subject:'Convite para o curso',senderName:'Empresa',
    senderEmail:'sender@example.invalid',replyTo:'sender@example.invalid',audienceMode:'fixed',
    audienceName:'Turma de teste',audienceEmails:[address],blocks:[{id:'a',type:'text',content:'Programação do curso'}]};
  const args = {tenant:'tenant',actor:'user:1',campaign:'campaign:1',purpose:'Cursos',
    windowStart:new Date(now-60000).toISOString(),windowEnd:new Date(now+3600000).toISOString(),now};
  let revision,row;
  return {
    get revision() { return revision; },
    populate(db,next) {
      db.prepare('UPDATE tenants SET settings=? WHERE id=?')
        .run(JSON.stringify({company:'Empresa',address:'Rua Exemplo, 123'}),args.tenant);
      db.prepare('UPDATE entities SET data=?,created=? WHERE id=?').run(JSON.stringify(campaign),created,args.campaign);
      db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)')
        .run('contact:1',args.tenant,address,'Participante privado','Cursos','subscribed',1,'fixture',created);
      db.prepare('INSERT INTO intake_subscription_epochs VALUES(?,?,?,?,1)').run(args.tenant,'contact:1','epoch-1','Cursos');
      if (!next) {
        const engine = createCampaignApprovalOperations(parseStoredCampaign);
        revision = engine.createCampaignRevisionInTransaction(operationalScheduleStore(db),args);
        row = db.prepare(campaignApprovalSql.revision).get(args.tenant,args.campaign,revision.id);
      } else {
        db.prepare(campaignApprovalSql.insertRevision).run(row.id,row.tenant,row.campaign,row.created_by,row.created_at,
          row.version_hash,row.audience_hash,row.payload,row.window_start,row.window_end);
        assert.deepEqual(db.prepare(campaignApprovalSql.revision).get(args.tenant,args.campaign,revision.id),row);
      }
    },
  };
}

export function inspectRequest(cookie,revision,overrides = {}) {
  return {operation:campaignRevisionInspectOperation,operationId:randomUUID(),session:cookie.token,
    payload:{campaign:'campaign:1',revision:revision.id,...overrides}};
}

export function assertRevisionInspection(result,revision) {
  const value = readCampaignRevisionInspection(result,revision.id);
  assert.equal(value.current,true);
  assert.equal(value.approval,null);
  assert.equal(value.invalidatedAt,null);
  assert.equal(value.invalidationReason,null);
  assert.equal(value.windowState,'active');
  assert.equal(value.versionHash,revision.versionHash);
  assert.equal(value.audienceHash,revision.audienceHash);
  assert.deepEqual({...value.window},revision.window);
  assert.deepEqual({...value.counts},{requested:1,eligible:1,excluded:0});
  assert.equal(value.content.subject,'Convite para o curso');
  assert.equal(value.content.blocks[0].content,'Programação do curso');
  assert.deepEqual(value.checks.map(check => ({...check})),revision.checks);
  assert.doesNotMatch(result.inspection,/private-member|Participante privado|contact:1|owner@example/);
}
