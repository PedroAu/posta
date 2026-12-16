// Linux only. Real SQLite journal and FD6 read fence, synthetic authority.
// A test writer prepares independent commits. No HTTP, AWS or admission.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {openOwnerSessionProfile,closeOwnerSessionProfile,ownerSessionContext} from '../server/intake/owner-session-profile.mjs';
import {prepareOwnerLogin,applyOwnerLogin,requireOwnerSession,applyOwnerLogout} from '../server/intake/owner-session-domain.mjs';
import {bindOwnerSessionRequest} from '../server/intake/owner-revision-operation.mjs';
import {verifyPinnedOwnerSessionLive,verifyPinnedOwnerRevisionLive} from '../server/intake/owner-revision-pinned.mjs';
import {operationalScheduleStore} from '../server/intake/operational-schedule-domain.mjs';
import {describeCampaignRevisionReceiptRequest,executeCampaignRevisionReceiptInTransaction} from '../server/campaign-revision-receipts.mjs';
import {authenticateMainCheckpointV2JournalHead,closeFreshnessJournalVerifier,
  createMainCheckpointV2JournalHeadVerifier,deriveFreshnessJournalEntryCommitment} from '../server/intake/freshness-journal-verifier.mjs';
import {beginMainCheckpointV2Mutation,closeMainCheckpointV2Gateway,finishMainCheckpointV2Mutation,
  openMainCheckpointV2Gateway} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {isolateOwnerRevision,setup} from './helpers/owner-revision-live.mjs';
import {journalConfig} from './helpers/owner-revision-history.mjs';

const linux = {skip:process.platform !== 'linux' || process.getuid() === 0};
async function scenario(t,changeSeed) {
  const sessionKeys = {issueKey:randomBytes(32),lookupKey:randomBytes(32)};
  const {pair,session,connect,calls,password,revision} = await setup(t,{revision:true,sessionKeys,changeSeed});
  const {authFingerprintKey,...input} = pair;
  assert.ok(authFingerprintKey);
  const {selection,target,active} = input;
  let profile;
  function reload() {
    if (profile) closeOwnerSessionProfile(profile);
    profile = openOwnerSessionProfile({anchorBytes:target.anchorBytes,selection,...sessionKeys});
  }
  reload();
  t.after(() => {
    closeOwnerSessionProfile(profile);
    sessionKeys.issueKey.fill(0);
    sessionKeys.lookupKey.fill(0);
  });
  const {anchor} = ownerSessionContext(profile);
  const {installationId,storeId,tenantId:tenant,actor,campaign} = selection.archive;
  let head = anchor.genesis;
  function connection(task) {
    const db = new DatabaseSync(active.path);
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON');
      return task(db);
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
    }
  }
  function commit(operationId,operationType,write) {
    return connection(db => {
      const config = journalConfig(pair,db);
      const verifier = createMainCheckpointV2JournalHeadVerifier(config);
      let gateway;
      try {
        db.exec('BEGIN IMMEDIATE');
        assert.equal(authenticateMainCheckpointV2JournalHead(verifier).commitment,head.commitment);
        gateway = openMainCheckpointV2Gateway({...config,expectedRoot:head.snapshot});
        beginMainCheckpointV2Mutation(gateway,head.snapshot);
        const result = write(db);
        if (result.replayed) return result;
        const snapshot = finishMainCheckpointV2Mutation(gateway).commitment;
        const position = String(BigInt(head.position)+1n), version = String(BigInt(head.version)+2n);
        const commitment = deriveFreshnessJournalEntryCommitment(verifier,{
          previousCommitment:head.commitment,operationId,operationType,position,version,snapshot,
        });
        db.prepare('INSERT INTO main.posta_freshness_log VALUES(?,?,?,?,?,?,?)')
          .run(position,version,operationId,operationType,head.commitment,snapshot,commitment);
        db.prepare('UPDATE main.posta_freshness_head SET position=?,version=?,commitment=?,snapshot=? WHERE singleton=1')
          .run(position,version,commitment,snapshot);
        db.exec('COMMIT');
        head = {position,version,commitment,snapshot};
        return result;
      } finally {
        if (gateway) closeMainCheckpointV2Gateway(gateway);
        closeFreshnessJournalVerifier(verifier);
      }
    });
  }
  const loginRequest = () => ({operation:'auth.login',operationId:randomUUID(),session:'',
    payload:{email:anchor.ownerEmail,password}});
  async function login(request) {
    const db = new DatabaseSync(active.path,{readOnly:true});
    let prepared;
    try { prepared = await prepareOwnerLogin(profile,db,request,Date.now,pair.assertFence); }
    finally { db.close(); }
    const pins = bindOwnerSessionRequest(profile,{...request,payload:{email:request.payload.email}});
    return commit(pins.operationId,pins.operationKind,
      tx => applyOwnerLogin(profile,tx,prepared,Date.now()));
  }
  const logoutRequest = token => ({operation:'auth.logout',operationId:randomUUID(),session:token,payload:{}});
  function logout(request) {
    const pins = bindOwnerSessionRequest(profile,request);
    return commit(pins.operationId,pins.operationKind,db => {
      const result = applyOwnerLogout(profile,db,request,Date.now());
      const row = db.prepare('SELECT request_fingerprint FROM logout_operations WHERE operation_id=?').get(pins.operationUuid);
      assert.equal(row.request_fingerprint,pins.requestDigest);
      return result;
    });
  }
  function write(token,payload,{bypass=false,change} = {}) {
    const request = {installationId,storeId,tenant,actor,campaign,operationId:randomUUID(),payload};
    return commit(describeCampaignRevisionReceiptRequest(request).authorityId,'campaign-revision',db => {
      const now = Date.now();
      if (!bypass) requireOwnerSession(profile,db,token,now);
      const result = executeCampaignRevisionReceiptInTransaction(operationalScheduleStore(db),request,now);
      change?.(db);
      return result;
    });
  }
  async function inspect(token,legacy = false) {
    const client = await connect({mutateRows(_method,rows) {
      const state = rows.find(row => row.Item?.sk.S === 'STATE').Item;
      state.position = {N:head.position};
      state.version = {N:head.version};
      state.commitment = {S:head.commitment};
    },mutateReply(_method,bytes) { delete process.env.POSTA_TEST_SLICE; return bytes; }});
    assert.equal(process.env.POSTA_TEST_SLICE,'1');
    delete process.env.POSTA_TEST_SLICE;
    try {
      if (legacy) return await verifyPinnedOwnerRevisionLive(session,client,pair);
      return await verifyPinnedOwnerSessionLive(session,client,input,profile,token);
    } finally { process.env.POSTA_TEST_SLICE = '1'; }
  }
  function validate(token) {
    return connection(db => requireOwnerSession(profile,db,token,Date.now()));
  }
  function checkExpiryDrift(token,out,revoked) {
    // Model inconsistent inputs on an isolated projection. The original
    // database and its change capture triggers are never modified.
    const db = new DatabaseSync(':memory:');
    try {
      db.prepare('ATTACH DATABASE ? AS original').run(active.path);
      for (const table of ['login_operations','logout_operations','logout_operation_keys','sessions','users','tenants']) {
        db.exec('CREATE TABLE main.'+table+' AS SELECT * FROM original.'+table);
      }
      db.exec('DETACH DATABASE original; BEGIN IMMEDIATE');
      db.exec('UPDATE login_operations SET expires=expires+1; UPDATE sessions SET expires=expires+1');
      if (!revoked) assert.throws(() => requireOwnerSession(profile,db,token,Date.now()),{status:409});
      assert.throws(() => applyOwnerLogout(profile,db,out,Date.now()),{status:409});
    } finally { db.close(); }
  }
  return {loginRequest,login,logoutRequest,logout,write,inspect,reload,calls,connection,validate,checkExpiryDrift,
    review:{action:'review',...revision.window}};
}

test('V5 owner reopens two logins, review, reverse logouts and approval on the authenticated journal',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url,120000)) return;
  const s = await scenario(t);
  const first = s.loginRequest(), second = s.loginRequest();
  const a = await s.login(first);
  assert.equal(a.replayed,false);
  s.reload();
  assert.deepEqual(await s.login(first),{...a,replayed:true});
  await assert.rejects(s.login({...first,payload:{...first.payload,password:'wrong'}}));
  const b = await s.login(second);
  assert.notEqual(a.cookie.token,b.cookie.token);
  const created = s.write(b.cookie.token,s.review);
  assert.equal(created.status,201);
  const out = s.logoutRequest(b.cookie.token);
  assert.deepEqual(s.logout(out),{replayed:false});
  s.reload();
  assert.deepEqual(s.logout(out),{replayed:true});
  assert.throws(() => s.logout({...out,session:a.cookie.token}));
  assert.throws(() => s.write(b.cookie.token,s.review));
  await assert.rejects(s.login(second));
  const approved = s.write(a.cookie.token,{action:'approve',revision:created.body.id});
  assert.equal(approved.status,200);
  const row = s.connection(db => db.prepare("SELECT * FROM login_operations WHERE state='active'").get());
  for (const value of [row.session_token,row.session_token.slice(-64),row.request_fingerprint]) {
    assert.throws(() => s.logout(s.logoutRequest(value)));
    assert.throws(() => s.validate(value));
  }
  assert.equal(s.validate(a.cookie.token),true);
  assert.equal(s.logout(s.logoutRequest(a.cookie.token)).replayed,false);
  assert.throws(() => s.validate(a.cookie.token));
  s.reload();
  await assert.rejects(s.inspect(undefined,true));
  assert.equal(s.calls.length,0);
  const result = await s.inspect();
  assert.equal(result.headPosition,'6');
  assert.equal(result.ownerSessionVerified,false);
  assert.equal(result.send,false);
  assert.deepEqual(s.calls.map(c => c.method),['observeHead','observeFinalization']);
  await assert.rejects(s.inspect(a.cookie.token));
  const next = await s.login(s.loginRequest());
  assert.equal((await s.inspect(next.cookie.token)).ownerSessionVerified,true);
});

test('V5 replay rejects a committed revision after the final revocation even with matching journal MACs',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url,90000)) return;
  const s = await scenario(t);
  const {cookie} = await s.login(s.loginRequest());
  s.logout(s.logoutRequest(cookie.token));
  assert.equal(s.write(cookie.token,s.review,{bypass:true}).status,201);
  await assert.rejects(s.inspect(),/Cópias de revisão indisponíveis/);
  assert.equal(s.calls.length,0);
});

test('V5 rejects a temporary mutation reversed before the final authenticated root',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url,90000)) return;
  const s = await scenario(t);
  const {cookie} = await s.login(s.loginRequest());
  const change = value => db => db.prepare('UPDATE meta SET value=?').run(value);
  const original = s.connection(db => db.prepare('SELECT value FROM meta').get().value);
  s.write(cookie.token,s.review,{change:change(Buffer.from([123]))});
  s.write(cookie.token,s.review,{change:change(original)});
  s.logout(s.logoutRequest(cookie.token));
  await assert.rejects(s.inspect(),/Cópias de revisão indisponíveis/);
  assert.equal(s.calls.length,0);
});

test('V5 refuses a coordinated expiry extension in both session tables and in revocation receipts',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const s = await scenario(t);
  const login = s.loginRequest();
  const {cookie} = await s.login(login);
  const out = s.logoutRequest(cookie.token);
  s.checkExpiryDrift(cookie.token,out,false);
  assert.equal(s.logout(out).replayed,false);
  s.checkExpiryDrift(cookie.token,out,true);
  assert.equal(s.logout(out).replayed,true);
});

for (const [reason,changeSeed] of [
  ['a legacy credential',db => db.prepare('UPDATE users SET password=?').run('old-salt:'+ 'A'.repeat(128))],
  ['an existing session',db => db.prepare('INSERT INTO sessions VALUES(?,?,?)').run('a'.repeat(64),'user:1',1950000000000)],
]) {
  test('V5 refuses a sealed genesis with '+reason+' before authority observation',linux,async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const s = await scenario(t,changeSeed);
    await assert.rejects(s.inspect(),/Cópias de revisão indisponíveis/);
    assert.equal(s.calls.length,0);
  });
}
