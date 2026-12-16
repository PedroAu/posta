import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {chmodSync,closeSync,copyFileSync,fstatSync,mkdtempSync,openSync,realpathSync,rmSync,readFileSync,statSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {hashPasswordCredential} from '../server/password-credential.mjs';
import {applyOperationalAuthRequest,captureOperationalAuthRequest,discardOperationalAuthPassword,
  inspectOperationalAuthRequest,newOperationalSessionMaterial,operationalAuthAuthorityId,
  readOperationalLoginCandidate,verifyOperationalLoginPassword} from '../server/intake/operational-auth-domain.mjs';
import {authenticateMainCheckpointV2JournalHead,closeFreshnessJournalVerifier,
  createMainCheckpointV2JournalHeadVerifier,deriveFreshnessJournalEntryCommitment} from '../server/intake/freshness-journal-verifier.mjs';
import {beginMainCheckpointV2Mutation,closeMainCheckpointV2Gateway,finishMainCheckpointV2Mutation,
  openMainCheckpointV2Gateway} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {verifyPinnedOwnerRevisionLive,verifyPinnedOwnerRevisionSession} from '../server/intake/owner-revision-pinned.mjs';
import {createOwnerRevisionOrigin,isolateOwnerRevision} from './helpers/owner-revision-origin.mjs';

const linux = {skip:process.platform !== 'linux' || process.getuid() === 0};
async function setup(t) {
  const password = randomUUID(), saved = hashPasswordCredential(password);
  let dispatch;
  const live = {
    seed(db) { db.prepare('UPDATE users SET password=?').run(saved); },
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
  const fixture = await createOwnerRevisionOrigin(t,{live});
  return {...fixture,password,dispatch};
}

// Keep the pre-login snapshot in another process to prevent a checkpoint on
// writer close. A reader using immutable=1 would miss the committed session.
async function holdReader(t,path) {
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
// No FD6 grant. Only the synthetic authority table sees a CAS.
async function login({pair,dispatch,password}, {change, mismatch = false} = {}) {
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

test('live WAL follows login through a pending confirmation, restart and checkpoint',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const fixture = await setup(t);
  const {session,client,pair,connect,calls} = fixture;
  const report = await verifyPinnedOwnerRevisionLive(session,client,pair);
  assert.equal(report.headVersion,'42');
  const {path} = pair.active, release = await holdReader(t,path);
  const original = readFileSync(path);
  const {cookie,commitment,confirm} = await login(fixture);
  assert.ok(statSync(path+'-wal').size > 0);
  assert.ok(original.equals(readFileSync(path)));
  await assert.rejects(verifyPinnedOwnerRevisionLive(session,client,pair),/indisponíveis/);
  assert.equal(calls.at(-1).method,'observeHead');
  assert.equal(calls.at(-1).request.payload.previousCommitment,commitment);
  await confirm();
  const current = await verifyPinnedOwnerRevisionLive(session,await connect(),pair);
  assert.deepEqual(current,{catalogueVerified:true,genesisOnly:false,authorityCurrent:false,
    grant:false,admission:false,ack:false,send:false,authorityHeadObserved:true,finalizationObserved:true,
    headVersion:'44',headPosition:'1',activeWalVerified:true,descriptorsVerified:true,migrationMaterialsVerified:true});
  for (const {request} of calls.slice(-2)) assert.deepEqual({...request.payload},{
    expectedVersion:'44',previousPosition:'1',previousCommitment:commitment,
  });
  const inspection = {operation:'auth.inspect',operationId:randomUUID(),session:cookie.token,payload:{}};
  const inspectedHead = await verifyPinnedOwnerRevisionSession(session,await connect(),pair,inspection);
  assert.deepEqual(inspectedHead,{...current,ownerSessionVerified:true});
  await assert.rejects(verifyPinnedOwnerRevisionSession(session,await connect(),pair,
    {...inspection,session:randomBytes(32).toString('hex')}));
  assert.ok(original.equals(readFileSync(path)));
  await release();
  const reopened = new DatabaseSync(path);
  try {
    const inspected = inspectOperationalAuthRequest(reopened,JSON.parse(pair.target.anchorBytes),
      captureOperationalAuthRequest({operation:'auth.inspect',operationId:randomUUID(),session:cookie.token,payload:{}}));
    assert.equal(inspected.user.id,pair.selection.archive.actor);
    assert.equal(reopened.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,0);
  } finally { reopened.close(); }
  assert.ok(!original.equals(readFileSync(path)));
  assert.deepEqual(await verifyPinnedOwnerRevisionSession(session,await connect(),pair,
    {...inspection,operationId:randomUUID()}),inspectedHead);

  // Restore a valid old WAL-mode image on the very same negotiated inode.
  // Its local genesis is authentic but the external authority has advanced.
  const cleanup = new DatabaseSync(path);
  cleanup.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  cleanup.close();
  writeFileSync(path,original);
  await assert.rejects(verifyPinnedOwnerRevisionLive(session,await connect(),pair),/indisponíveis/);
  assert.equal(calls.at(-1).request.payload.previousCommitment,pair.verifiedHandover.payload.newGenesis.commitment);
});

test('live audit rejects a wrong key, an unselected copy, a sidecar alias and loss of the archive',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const {session,client,pair,calls} = await setup(t);
  const reject = fields => assert.rejects(verifyPinnedOwnerRevisionLive(session,client,{...pair,...fields}),/indisponíveis/);
  await reject({authFingerprintKey:Buffer.alloc(32,34)});
  const path = pair.active.path+'.copy';
  copyFileSync(pair.active.path,path);
  const fd = openSync(path,'r');
  try { await reject({active:{fd,path}}); } finally { closeSync(fd); }
  symlinkSync(path,pair.active.path+'-wal');
  try { await reject({}); } finally { unlinkSync(pair.active.path+'-wal'); }
  let revoked = false;
  await assert.rejects(verifyPinnedOwnerRevisionLive(session,client,{...pair,assertFence() {
    if (!revoked && calls.length) {
      revoked = true;
      chmodSync(pair.provenance.seal.path,0o600);
    }
    return true;
  }}),/indisponíveis/);
  assert.equal(revoked,true);
  assert.deepEqual(calls.map(item => item.method),['observeHead']);
});

test('an authenticated login cannot change campaign data under the auth-session journal type',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const fixture = await setup(t);
  const {session,client,pair,calls} = fixture;
  const {confirm} = await login(fixture,{change:db => db.exec("UPDATE entities SET data='{} ' WHERE kind='campaigns'")});
  await confirm();
  await assert.rejects(verifyPinnedOwnerRevisionLive(session,client,pair),/indisponíveis/);
  assert.equal(calls.length,0);
});

test('an authenticated head cannot bind a login saved with a different UUID',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const fixture = await setup(t);
  const {session,client,pair,calls} = fixture;
  const {cookie,confirm} = await login(fixture,{mismatch:true});
  await confirm();
  const inspection = {operation:'auth.inspect',operationId:randomUUID(),session:cookie.token,payload:{}};
  await assert.rejects(verifyPinnedOwnerRevisionSession(session,client,pair,inspection),/indisponíveis/);
  assert.deepEqual(calls.map(item => item.method),['observeHead','observeFinalization']);
});
