// Linux socketpairs, genuine FD6 scopes and SQLite. Only the authority and
// witnesses are synthetic. No HTTP listener, network or admission.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {decodeCampaignRevisionWriteReply} from '../server/campaign-revision-write-contract.mjs';
import {openOwnerSessionProfile,closeOwnerSessionProfile,ownerSessionReference,ownerSessionMarker} from '../server/intake/owner-session-profile.mjs';
import {isolateOwnerRevision,setup} from './helpers/owner-revision-live.mjs';
import {run,wire} from './helpers/owner-revision-supervisor.mjs';

const linux = {skip:process.platform !== 'linux' || process.getuid() === 0};
const cycle = ['reserve','observe','confirm','observe'];

async function scenario(t,drop) {
  const restart = {}, sessionKeys = {issueKey:randomBytes(32),lookupKey:randomBytes(32)};
  const {pair,session,password,dispatch,revision} = await setup(t,{revision:true,restart,sessionKeys});
  const profile = openOwnerSessionProfile({selection:pair.selection,anchorBytes:pair.target.anchorBytes,...sessionKeys});
  t.after(() => {
    closeOwnerSessionProfile(profile);
    sessionKeys.issueKey.fill(0);
    sessionKeys.lookupKey.fill(0);
  });
  const fixture = wire(pair,session,password,dispatch,restart,drop,profile);
  const common = {...fixture.common,sessionKeys};
  async function send(request,refuse=false,past=false,options={}) {
    await restart.reboot();
    // The writer launcher provisions the first ledger. The revision launcher
    // reopens that same ledger for later normal grants, including logout.
    const login = request.operation === 'auth.login', logout = request.operation === 'auth.logout';
    const handlers = login ? fixture.handlers : logout ? fixture.logoutHandlers(request) : fixture.revisionHandlers(request);
    const data = {...common,request,refuse,past,...options};
    if (!login && !logout) data.backend = restart.backend;
    const result = await run(login ? 'writer' : 'revision',data,handlers);
    if (refuse) {
      assert.equal(result.refused,true);
      assert.equal(result.reply,undefined);
      return result;
    }
    return login || logout ? result.reply : decodeCampaignRevisionWriteReply(result.reply,request.payload.request);
  }
  function inspect(task) {
    const db = new DatabaseSync(common.path);
    try { return task(db); } finally { db.close(); }
  }
  async function recover(role,logout) {
    await restart.reboot();
    const terminal = role === 'terminal';
    const {channel,recovery} = logout ? fixture.logoutRecovery(logout,terminal) :
      {channel:terminal ? fixture.terminal : fixture.repair,recovery:fixture.recovery};
    const {reply} = await run(role,{...common,recovery},channel);
    assert.deepEqual(reply,{reconciled:true,operationId:recovery.operationId,ack:false,send:false,admission:false});
    const observed = ['observe','observeHead','observeFinalization'];
    assert.deepEqual(fixture.forwarded,terminal ? observed :
      ['discoverPrepared','observe','observeFinalizationPrepared','confirm',...observed]);
  }
  async function cancelLogout(request) {
    await restart.reboot();
    const {channel,recovery} = fixture.logoutRecovery(request,false,true);
    const launch = () => run('recovery',{...common,recovery},channel);
    const terminal = drop === 'logout-terminal-cancel';
    if (terminal) {
      await assert.rejects(launch(),/kill after remote cancellation/);
      await restart.reboot();
    }
    const {reply} = terminal ? await run('terminal',{...common,recovery},fixture.logoutRecovery(request,true,true).channel)
      : await launch();
    assert.deepEqual(reply,{reconciled:true,cancelled:true,operationId:recovery.operationId,ack:false,send:false,admission:false});
    assert.deepEqual(fixture.forwarded,['discoverPrepared','observe','claimCancellation','observe',
      'finalizeCancellation','observe','observeHead','observeFinalization']);
    return recovery.operationId;
  }
  // Dedicated HTTP login: the launcher pins the supervisor's charged pair and
  // the application child charges the private FD9 limiter before FD7.
  async function http(request,options={}) {
    await restart.reboot();
    return run('writer',{...common,request,http:true,...options},fixture.handlers);
  }
  function limiter(task) {
    const db = new DatabaseSync(fixture.handlers.limitFile());
    try { return task(db); } finally { db.close(); }
  }
  const limitHits = () => limiter(db => db.prepare('SELECT hits FROM attempts').all().map(row => row.hits));
  return {...fixture,profile,send,http,limiter,limitHits,inspect,recover,cancelLogout,revision};
}

test('V5 FD6 writers replay login, review, approval and logout across new processes and reject revoked access',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url,300000)) return;
  const {profile,send,login,inspect,revision,common,writes,revisionCalls} = await scenario(t);
  const issued = await send(login);
  assert.equal(issued.replayed,false);
  const {token} = issued.cookie;
  const reference = ownerSessionReference(profile,token);
  inspect(db => {
    const stored = db.prepare('SELECT token FROM sessions').get();
    assert.equal(stored.token,ownerSessionMarker(reference));
    assert.ok(!stored.token.includes(token));
    assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,0);
  });
  assert.deepEqual(await send(login),{...issued,replayed:true});
  await send({...login,payload:{...login.payload,password:randomUUID()}},true);
  const write = request => ({operation:'campaign.revision.write',operationId:randomUUID(),session:token,
    payload:{campaign:common.selection.archive.campaign,request}});
  const review = write({action:'review',...revision.window});
  // An unknown cookie is a terminal 401 under the scope (QA E3); FD6 stays.
  assert.deepEqual((await send({...review,session:reference},401)).scopeFrames,['begin','end']);
  const created = await send(review);
  assert.equal(created.status,201);
  assert.notEqual(created.body.id,revision.id);
  assert.deepEqual(await send(review),created);
  const approve = write({action:'approve',revision:created.body.id});
  const approved = await send(approve);
  assert.equal(approved.status,200);
  assert.equal(approved.body.revision,created.body.id);
  assert.deepEqual(await send(approve),approved);
  const logout = {operation:'auth.logout',operationId:randomUUID(),session:token,payload:{}};
  assert.deepEqual(await send(logout),{replayed:false});
  assert.deepEqual(await send(logout),{replayed:true});
  await send(login,true);
  // A revoked cookie is refused before any scope (QA E3): no FD6 frame.
  assert.deepEqual((await send(approve,401)).scopeFrames,[]);
  const again = {...logout,operationId:randomUUID()};
  assert.deepEqual((await send(again,401)).scopeFrames,[]);
  assert.deepEqual(writes,[...cycle,...cycle]);
  assert.deepEqual(revisionCalls,[...cycle,...cycle]);
  inspect(db => {
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n,0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM login_operations WHERE state='revoked' AND session_token IS NULL").get().n,1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM logout_operations WHERE request_fingerprint=?').get(reference).n,1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_revision_receipts').get().n,2);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_approvals').get().n,1);
    assert.deepEqual(db.prepare('SELECT operation_type FROM posta_freshness_log ORDER BY position').all()
      .map(row => row.operation_type),['auth-session','campaign-revision','campaign-revision','auth-session']);
  });
});

test('V5 HTTP login needs a confirmed FD9 charge before FD6, counts a wrong password and refuses attempt 31',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url,300000)) return;
  const {login,http,limiter,limitHits,writes,inspect} = await scenario(t);
  const wrong = {...login,payload:{...login.payload,password:randomUUID()}};
  // Same supervisor pair, no FD9 charge: FD6 refuses the begin itself.
  const uncharged = await http(login,{uncharged:true});
  assert.equal(uncharged.refused,true);
  assert.deepEqual(uncharged.scopeFrames,['begin']);
  assert.deepEqual(limitHits(),[]);
  // A wrong password is charged before its scope opens and aborts.
  const denied = await http(wrong);
  assert.equal(denied.http.status,503);
  assert.deepEqual(denied.scopeFrames,['begin']);
  assert.deepEqual(limitHits(),[1]);
  assert.deepEqual(writes,[]);
  // Attempts 2 to 29 share the persistent window of this client address.
  limiter(db => assert.equal(db.prepare('UPDATE attempts SET hits=29').run().changes,1));
  const issued = await http(login);
  assert.equal(issued.http.status,200);
  assert.match(issued.http.cookie.token,/^[0-9a-f]{64}$/);
  assert.deepEqual(issued.scopeFrames,['begin','end']);
  assert.deepEqual(limitHits(),[30]);
  assert.deepEqual(writes,cycle);
  // Attempt 31 is refused before FD7, even with the right password and UUID.
  const limited = await http(login,{chargeRefused:true});
  assert.equal(limited.http.status,429);
  assert.ok(limited.http.retryAfter >= 1 && limited.http.retryAfter <= 900);
  assert.deepEqual(limited.scopeFrames,[]);
  assert.deepEqual(limitHits(),[31]);
  assert.deepEqual(writes,cycle);
  inspect(db => {
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n,1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM login_operations').get().n,1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n,1);
  });
});

test('V5 HTTP login on an ordinary FD6 writer is refused at begin, then succeeds on the charged pair',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url,180000)) return;
  const {login,http,limitHits,writes,inspect} = await scenario(t);
  // Misconfigured launcher: the FD9 charge is served, but this FD6 pair is an
  // ordinary writer. Its supervisor refuses the auth.login.v5 begin, so no
  // scope opens and no password is checked inside it.
  const ordinary = await http(login,{ordinary:true});
  assert.equal(ordinary.refused,true);
  assert.equal(ordinary.http.status,503);
  assert.deepEqual(ordinary.scopeFrames,['begin']);
  assert.deepEqual(limitHits(),[1]);
  assert.deepEqual(writes,[]);
  inspect(db => {
    for (const table of ['sessions','login_operations','posta_freshness_log']) {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM '+table).get().n,0);
    }
  });
  // The same request on the supervisor's charged pair still logs in.
  const issued = await http(login);
  assert.equal(issued.http.status,200);
  assert.match(issued.http.cookie.token,/^[0-9a-f]{64}$/);
  assert.deepEqual(issued.scopeFrames,['begin','end']);
  assert.deepEqual(limitHits(),[2]);
  assert.deepEqual(writes,cycle);
});

test('V5 FD6 login replay withholds a cookie that expires while the scope end is pending',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url,180000)) return;
  const {profile,send,login,writes,inspect} = await scenario(t);
  // The grant clock places expiry about 40 s after this commit, inside one lease.
  const issued = await send(login,false,false,{expiring:true});
  const {token,expiresAt} = issued.cookie;
  assert.equal(issued.replayed,false);
  assert.ok(expiresAt > Date.now() && expiresAt < Date.now()+45000);
  // Control: the same replay and clock jump during the FD6 end, stopping 5 s
  // before expiry, keeps its cookie. The lease and maxAge checks do not fail.
  const kept = await send(login,false,false,{expireAtEnd:expiresAt,endShiftMargin:-5000});
  assert.deepEqual(kept,{...issued,replayed:true});
  // The replay passes inspection and reaches endOwnerRevisionScope(expiresAt).
  // The worker then advances its clock past expiresAt during the FD6 end wait.
  const refused = await send(login,true,false,{expireAtEnd:expiresAt});
  assert.deepEqual(refused.scopeFrames,['begin','end']);
  assert.deepEqual(writes,cycle);
  inspect(db => {
    const marker = ownerSessionMarker(ownerSessionReference(profile,token));
    assert.deepEqual(db.prepare('SELECT token,expires FROM sessions').all().map(row => ({...row})),
      [{token:marker,expires:expiresAt}]);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM login_operations').get().n,1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM logout_operations').get().n,0);
    assert.deepEqual(db.prepare('SELECT operation_type FROM posta_freshness_log').all()
      .map(row => row.operation_type),['auth-session']);
  });
});

for (const [drop,role,reason] of [
  ['before-confirm','recovery',/kill before remote confirmation/],
  ['terminal-confirm','terminal',/kill after remote confirm/],
]) {
  test('V5 FD6 login at '+drop+' recovers without a cookie and requires a verified replay',linux,async t => {
    if (isolateOwnerRevision(t,import.meta.url,180000)) return;
    const {send,login,recover,writes,inspect} = await scenario(t,drop);
    await assert.rejects(send(login),reason);
    await recover(role);
    await send({...login,payload:{...login.payload,password:randomUUID()}},true);
    const replay = await send(login);
    assert.equal(replay.replayed,true);
    assert.match(replay.cookie.token,/^[0-9a-f]{64}$/);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    inspect(db => assert.equal(db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n,1));
  });

  test('V5 FD6 logout at '+drop+' recovers only the revocation and never issues a cookie',linux,async t => {
    if (isolateOwnerRevision(t,import.meta.url,180000)) return;
    const {send,login,recover,writes,inspect} = await scenario(t,'logout-'+drop);
    const {cookie} = await send(login);
    const logout = {operation:'auth.logout',operationId:randomUUID(),session:cookie.token,payload:{}};
    await assert.rejects(send(logout),reason);
    await recover(role,logout);
    assert.deepEqual(await send(logout),{replayed:true});
    await send(login,true);
    assert.deepEqual(writes,[...cycle,'reserve','observe','confirm']);
    inspect(db => {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n,0);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM logout_operations').get().n,1);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n,2);
    });
  });
}

for (const [expired,drop,situation] of [
  [false,'logout-reserve','with a current session'],
  [true,'logout-reserve','with an expired session'],
  [true,'logout-terminal-cancel','after expiry and loss of the final cancellation reply'],
]) {
  test('V5 FD6 cancels a lost logout reservation '+situation,linux,async t => {
    if (isolateOwnerRevision(t,import.meta.url,180000)) return;
    const {profile,send,login,cancelLogout,writes,inspect} = await scenario(t,drop);
    const issued = await send(login,false,expired);
    const {token,expiresAt} = issued.cookie;
    const logout = {operation:'auth.logout',operationId:randomUUID(),session:token,payload:{}};
    await send(logout,true,expired);
    assert.equal(expiresAt <= Date.now(),expired);
    assert.deepEqual(writes,[...cycle,'reserve']);
    const cancelled = await cancelLogout(logout);
    await send(logout,true);
    if (expired) await send(login,true);
    else assert.deepEqual(await send(login),{...issued,replayed:true});
    assert.deepEqual(writes,[...cycle,'reserve']);
    inspect(db => {
      const [row] = db.prepare('SELECT token,expires FROM sessions').all();
      assert.equal(row.token,ownerSessionMarker(ownerSessionReference(profile,token)));
      assert.equal(row.expires,expiresAt);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM logout_operations').get().n,0);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM logout_operation_keys').get().n,0);
      const log = db.prepare('SELECT * FROM posta_freshness_log ORDER BY position').all();
      assert.equal(log.length,2);
      assert.equal(log[1].operation_type,'cancel-auth-session');
      assert.equal(log[1].operation_id,cancelled);
      assert.equal(log[1].snapshot,log[0].snapshot);
    });
  });
}
