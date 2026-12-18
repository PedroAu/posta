// Linux socketpairs only. The synthetic authority can be rebuilt from its persisted rows.
// Credentials and the synthetic login cookie travel on private IPC, never argv.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {chmodSync,closeSync,copyFileSync,linkSync,mkdtempSync,readdirSync,readSync,rmSync,symlinkSync,writeFileSync,writeSync,fstatSync,readFileSync,statSync,unlinkSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {assertRevisionInspection,holdReader,inspectRequest,isolateOwnerRevision,setup} from './helpers/owner-revision-live.mjs';
import {run,wire} from './helpers/owner-revision-supervisor.mjs';
import {bindOwnerRevisionRequest} from '../server/intake/owner-revision-operation.mjs';
import {closeOwnerSessionProfile,openOwnerSessionProfile,ownerSessionMarker,ownerSessionReference} from '../server/intake/owner-session-profile.mjs';

test('closed restart with Python FD6 verifies the committed WAL login over HTTP and FD7 and stops on scope loss',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch,revision,calls} = await setup(t,{revision:true,restart});
    const {path} = pair.active;
    const release = await holdReader(t,path);
    const before = readFileSync(path);
    const {common,login,handlers,writes,confirmed} = wire(pair,session,password,dispatch,restart);
    const writer = await run('writer',{...common,login},handlers);
    assert.equal(writer.ok,true);
    assert.deepEqual(writes,['reserve','observe','confirm','observe']);
    assert.deepEqual(calls.splice(0).map(c => c.method),['observeHead','observeFinalization']);
    assert.ok(statSync(path+'-wal').size > 0 && before.equals(readFileSync(path)));

    // No live JS client, session, handle or verified handover can cross here.
    // The writer has exited and the application only receives the request.
    const observations = [];
    const reader = await run('coordinator',{
      ...common,
      request:inspectRequest(writer.cookie,revision),
    },{
      witness(request) {
        observations.push(request.kind);
        return restart.witness(request);
      },
      read:restart.read,
    });
    assert.equal(new Set([process.pid,writer.supervisor,writer.pid,reader.supervisor,reader.pid,reader.application]).size,6);
    assert.equal(new Set([fstatSync(6).ino,writer.scope,reader.scope]).size,3);
    assert.ok(observations.includes('main') && observations.includes('dlq'));
    assert.equal(reader.response.status,200);
    assertRevisionInspection(reader.response.result,revision);
    assert.equal(reader.revoked,true);
    // Startup, unrecognized cookie and valid inspection each audit the head.
    assert.deepEqual(calls.map(call => call.method),Array(3).fill(['observeHead','observeFinalization']).flat());
    for (const {request} of calls) assert.deepEqual({...request.payload},{
      expectedVersion:'44',previousPosition:'1',previousCommitment:confirmed(),
    });
    assert.ok(before.equals(readFileSync(path)));
    await release();
  });

test('lost login confirmation closes FD6 and a new verified writer recovers the same login without another reservation',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch,calls} = await setup(t,{revision:true,restart});
    const {common,login,handlers,writes,confirmed} = wire(pair,session,password,dispatch,restart,'confirm');
    // No external reader. The writer must protect the WAL during its own close.
    const before = readFileSync(common.path);
    const refused = await run('writer',{...common,login,refuse:true},handlers);
    assert.equal(refused.refused,true);
    assert.equal(refused.cookie,undefined);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    assert.ok(before.equals(readFileSync(common.path)));
    assert.ok(statSync(common.path+'-wal').size > 0);
    const again = await run('writer',{...common,login},handlers);
    assert.equal(again.ok,true);
    assert.match(again.cookie.token,/^[0-9a-f]{64}$/);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    assert.deepEqual(calls.map(c => c.method),['observeHead','observeFinalization','observeHead','observeFinalization']);
    assert.deepEqual({...calls.at(-1).request.payload},{
      expectedVersion:'44',previousPosition:'1',previousCommitment:confirmed(),
    });
    assert.ok(before.equals(readFileSync(common.path)));
  });

test('invalid password aborts the writer before reservation and leaves the sealed head intact',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,dispatch,calls} = await setup(t,{revision:true,restart});
    const {common,login,handlers,writes} = wire(pair,session,randomUUID(),dispatch,restart);
    const before = readFileSync(common.path);
    const refused = await run('writer',{...common,login,refuse:true},handlers);
    assert.equal(refused.refused,true);
    assert.equal(refused.cookie,undefined);
    assert.deepEqual(writes,[]);
    assert.deepEqual(calls.map(c => c.method),['observeHead','observeFinalization']);
    assert.ok(before.equals(readFileSync(common.path)));
  });

test('unobserved reservation stops before local login and a fresh client refuses the pending authority',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch,calls} = await setup(t,{revision:true,restart});
    const {common,login,handlers,writes,recovery,repair,repairs} = wire(pair,session,password,dispatch,restart,'reserve');
    const before = readFileSync(common.path);
    for (let i=0; i<2; i++) {
      const result = await run('writer',{...common,login,refuse:true},handlers);
      assert.equal(result.refused,true);
      assert.equal(result.cookie,undefined);
      assert.deepEqual(writes,['reserve']);
      assert.ok(before.equals(readFileSync(common.path)));
      const db = new DatabaseSync(common.path,{readOnly:true});
      try {
        for (const table of ['sessions','login_operations','posta_freshness_log']) {
          assert.equal(db.prepare('SELECT COUNT(*) n FROM '+table).get().n,0);
        }
      } finally { db.close(); }
    }
    assert.deepEqual(calls.map(c => c.method),['observeHead','observeFinalization','observeHead']);
    await restart.reboot();
    const denied = await run('recovery',{...common,recovery,refuse:true},repair);
    assert.equal(denied.refused,true);
    assert.deepEqual(repairs,[]);
  });

test('a committed login is reconciled after writer death and authority adapter restart without issuing a second login',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch,client} = await setup(t,{revision:true,restart});
    const {common,login,handlers,writes,confirmed,recovery,repair,repairs} =
      wire(pair,session,password,dispatch,restart,'before-confirm');
    await assert.rejects(run('writer',{...common,login},handlers),/kill before remote confirmation/);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    // The failed writer requested confirm, but the harness killed its process
    // group before the RPC could be forwarded. Only the PREPARED row survived.
    const before = [common.path,common.path+'-wal'].map(path => readFileSync(path));
    const next = await restart.reboot();
    assert.equal(client.status().closed,true);
    assert.notEqual(next,client);
    const result = await run('recovery',{...common,recovery},repair);
    assert.deepEqual(result.report,{reconciled:true,operationId:recovery.operationId,ack:false,send:false,admission:false});
    assert.deepEqual(repairs,['discoverPrepared','observe','observeFinalizationPrepared','confirm','observe',
      'observeHead','observeFinalization']);
    assert.ok(before[0].equals(readFileSync(common.path)) && before[1].equals(readFileSync(common.path+'-wal')));
    // The repaired result must survive another loss of all authority adapters.
    await restart.reboot();
    const repeated = await run('writer',{...common,login},handlers);
    assert.equal(repeated.ok,true);
    assert.match(repeated.cookie.token,/^[a-f0-9]{64}$/);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    const db = new DatabaseSync(common.path,{readOnly:true});
    try {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM login_operations').get().n,1);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n,1);
      assert.equal(db.prepare('SELECT token FROM sessions').get().token,repeated.cookie.token);
      assert.equal(db.prepare('SELECT commitment FROM posta_freshness_head').get().commitment,confirmed());
    } finally { db.close(); }
  });

test('recovery refuses a substituted login fingerprint and a missing dispatcher ledger before any remote call',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
    const {common,login,handlers,recovery,repair,repairs,forwarded,journal,cancel,cancelIntent} =
      wire(pair,session,password,dispatch,restart,'before-confirm');
    await assert.rejects(run('writer',{...common,login},handlers),/kill before remote confirmation/);
    await restart.reboot();
    const original = readFileSync(restart.recordsPath);
    const cancelled = await run('recovery',{...common,recovery:cancelIntent,refuse:true},cancel);
    assert.equal(cancelled.refused,true);
    assert.deepEqual(repairs,[]);
    const fake = {...recovery,requestDigest:'0'.repeat(64)};
    const refused = await run('recovery',{...common,recovery:fake,refuse:true},repair);
    assert.equal(refused.refused,true);
    assert.deepEqual(repairs,[]);
    unlinkSync(journal);
    await assert.rejects(run('recovery',{...common,recovery},repair),/ledger refused before dispatch/);
    assert.deepEqual(repairs,['discoverPrepared']);
    assert.deepEqual(forwarded,[]);
    assert.ok(original.equals(readFileSync(restart.recordsPath)));
  });

for (const [drop,scenario] of [
  ['reserve',''],
  ['cancel-before-local',' after death before the local marker'],
  ['cancel-before-finalize',' after death with the local marker'],
]) {
  test('cancel pending login without creating a session'+scenario,
    {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
      if (isolateOwnerRevision(t,import.meta.url)) return;
      const restart = {};
      const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
      const {common,login,handlers,writes,cancelIntent:recovery,cancel,forwarded} =
        wire(pair,session,password,dispatch,restart,drop);
      const refused = await run('writer',{...common,login,refuse:true},handlers);
      assert.equal(refused.refused,true);
      assert.deepEqual(writes,['reserve']);
      await restart.reboot();
      const initial = ['discoverPrepared','observe','claimCancellation','observe'];
      if (drop !== 'reserve') {
        const before = drop === 'cancel-before-local';
        await assert.rejects(run('recovery',{...common,recovery},cancel),
          before ? /kill before local cancellation/ : /kill after local cancellation/);
        const db = new DatabaseSync(common.path,{readOnly:true});
        try {
          assert.equal(db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n,before ? 0 : 1);
        } finally { db.close(); }
        assert.deepEqual(forwarded,initial);
        await restart.reboot();
        initial.push('discoverPrepared','observe');
      }
      const result = await run('recovery',{...common,recovery},cancel);
      assert.deepEqual(result.report,{reconciled:true,cancelled:true,operationId:recovery.operationId,
        admission:false,send:false,ack:false});
      assert.deepEqual(forwarded,[...initial,'finalizeCancellation','observe','observeHead','observeFinalization']);
      await restart.reboot();
      // Replaying this UUID must never establish a new session.
      const replay = await run('writer',{...common,login,refuse:true},handlers);
      assert.equal(replay.refused,true);
      assert.deepEqual(writes,['reserve']);
      const db = new DatabaseSync(common.path,{readOnly:true});
      try {
        for (const table of ['sessions','login_operations','logout_operations']) {
          assert.equal(db.prepare('SELECT COUNT(*) n FROM '+table).get().n,0);
        }
        const rows = db.prepare('SELECT * FROM posta_freshness_log').all();
        assert.equal(rows.length,1);
        const row = rows[0];
        assert.equal(row.operation_type,'cancel-auth-session');
        assert.equal(row.operation_id,recovery.operationId);
        assert.equal(row.position,'1');
        assert.equal(row.version,'44');
        assert.equal(row.snapshot,JSON.parse(pair.target.anchorBytes).genesis.snapshot);
      } finally { db.close(); }
    });
}

for (const cancelling of [false,true]) {
  const name = cancelling ? 'cancel' : 'confirm';
  test('terminal login observation after process death at '+name+' never repeats a mutation',
    {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
      if (isolateOwnerRevision(t,import.meta.url)) return;
      const restart = {};
      const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
      const fixture = wire(pair,session,password,dispatch,restart,'terminal-'+name);
      const {common,login,handlers,writes,forwarded,cancel,cancelIntent,repairs} = fixture;
      const recovery = cancelling ? cancelIntent : fixture.recovery;
      const terminal = cancelling ? fixture.cancelTerminal : fixture.terminal;
      if (cancelling) {
        const refused = await run('writer',{...common,login,refuse:true},handlers);
        assert.equal(refused.refused,true);
        await restart.reboot();
        await assert.rejects(run('recovery',{...common,recovery},cancel),/kill after remote cancellation/);
        assert.deepEqual(forwarded,['discoverPrepared','observe','claimCancellation','observe','finalizeCancellation']);
      } else {
        await assert.rejects(run('writer',{...common,login},handlers),/kill after remote confirm/);
      }
      const prior = [...forwarded];
      const paths = [common.path,common.path+'-wal',restart.recordsPath];
      const before = paths.map(path => readFileSync(path));
      await restart.reboot();
      // A grant for the opposite direction cannot relabel the local effect.
      const wrong = cancelling ? fixture.recovery : cancelIntent;
      const attempts = repairs.length;
      const denied = await run('terminal',{...common,recovery:wrong,refuse:true},terminal);
      assert.equal(denied.refused,true);
      assert.equal(repairs.length,attempts);
      const reads = ['observe','observeHead','observeFinalization'];
      for (let i=0; i<2; i++) {
        await restart.reboot();
        const result = await run('terminal',{...common,recovery},terminal);
        assert.deepEqual(result.report,{reconciled:true,operationId:recovery.operationId,
          ...(cancelling ? {cancelled:true} : {}),admission:false,send:false,ack:false});
        prior.push(...reads);
        assert.deepEqual(forwarded,prior);
        assert.deepEqual(writes,cancelling ? ['reserve'] : ['reserve','observe','confirm']);
        for (const [j,path] of paths.entries()) assert.ok(before[j].equals(readFileSync(path)));
      }
    });
}

test('terminal login observation refuses a local commit without dispatch of confirm',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
    const {common,login,handlers,recovery,terminal,forwarded} =
      wire(pair,session,password,dispatch,restart,'before-confirm');
    await assert.rejects(run('writer',{...common,login},handlers),/kill before remote confirmation/);
    await restart.reboot();
    await assert.rejects(run('terminal',{...common,recovery},terminal),/ledger refused before dispatch/);
    assert.deepEqual(forwarded,[]);
  });

test('pinned review and approval share one verified journal across supervisor restarts',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url,120000)) return;
    await approvalFlow(t,false);
  });

test('packaged owner runtime authenticates, inspects and approves once across restarts',
  {skip:process.argv[3] !== '--packaged-owner' || process.platform !== 'linux' || process.getuid() !== 1001},
  async t => {
    assert.equal(process.argv[2],'--local-fd6');
    await approvalFlow(t,true);
  });

const packagedOnly = {skip:process.argv[3] !== '--packaged-owner' || process.platform !== 'linux' || process.getuid() !== 1001};
const issueName = 'posta-owner-session-issue-key', lookupName = 'posta-owner-session-lookup-key';
// Credential keys the lab launcher reads. They are fresh per test, never a stored key.
function keyDirectory(t,issue,lookup,mode = 0o400) {
  const directory = mkdtempSync('/fixture/owner-keys-');
  t.after(() => rmSync(directory,{recursive:true,force:true}));
  if (issue) writeFileSync(join(directory,issueName),issue,{mode});
  if (lookup) writeFileSync(join(directory,lookupName),lookup,{mode});
  for (const name of [issueName,lookupName]) if (readdirSync(directory).includes(name)) chmodSync(join(directory,name),mode);
  return directory;
}

async function packagedV5(t,v4 = false) {
  assert.equal(process.argv[2],'--local-fd6');
  const restart = {}, sessionKeys = v4 ? undefined : {issueKey:randomBytes(32),lookupKey:randomBytes(32)};
  const {pair,session,password,dispatch} = await setup(t,{revision:true,restart,sessionKeys});
  const profile = sessionKeys && openOwnerSessionProfile({selection:pair.selection,anchorBytes:pair.target.anchorBytes,...sessionKeys});
  t.after(() => {
    if (profile) closeOwnerSessionProfile(profile);
    for (const key of Object.values(sessionKeys ?? {})) key.fill(0);
  });
  const fixture = wire(pair,session,password,dispatch,restart,undefined,profile);
  const {common,login,handlers,writes} = fixture;
  common.packaged = preparePackage(t,common.credentials);
  delete common.credentials;
  const launch = (directory,options = {}) => restart.reboot().then(() =>
    run('writer',{...common,login,http:true,v5:{directory,...options}},handlers));
  return {...fixture,pair,profile,sessionKeys,launch,writes,restart};
}

test('packaged owner runtime V5 login issues a session from credential keys and refuses every bad key',
  packagedOnly,async t => {
    const {profile,sessionKeys,launch,writes,common} = await packagedV5(t);
    const {issueKey,lookupKey} = sessionKeys;
    const good = () => keyDirectory(t,issueKey,lookupKey);
    const refused = async (directory,stage,options) => {
      const result = await launch(directory,{refuse:true,...options});
      assert.deepEqual([result.refused,result.stage],[true,stage]);
    };
    // Missing key, mode, ownership, link count, symlink, size and digest controls.
    await refused(keyDirectory(t,issueKey,undefined),'launcher');
    await refused(keyDirectory(t,issueKey,lookupKey,0o440),'launcher');
    await refused(keyDirectory(t,issueKey,lookupKey,0o644),'launcher');
    await refused('/run/credentials/posta-owner-session-root','launcher');
    const linked = good();
    linkSync(join(linked,lookupName),join(linked,'other-link'));
    await refused(linked,'launcher');
    const symbolic = keyDirectory(t,issueKey,undefined);
    writeFileSync(join(symbolic,'target'),lookupKey,{mode:0o400});
    symlinkSync(join(symbolic,'target'),join(symbolic,lookupName));
    await refused(symbolic,'launcher');
    await refused(keyDirectory(t,issueKey,lookupKey.subarray(0,31)),'launcher');
    await refused(keyDirectory(t,issueKey,Buffer.concat([lookupKey,Buffer.alloc(1)])),'launcher');
    await refused(keyDirectory(t,issueKey,randomBytes(32)),'launcher');
    // The runtime refuses on its own when the launcher check is skipped.
    await refused(keyDirectory(t,issueKey,randomBytes(32)),'runtime',{launcherDigest:false});
    await refused(keyDirectory(t,issueKey,issueKey),'launcher');
    await refused(keyDirectory(t,lookupKey,issueKey),'runtime',{launcherDigest:false});
    assert.deepEqual(writes,[]);

    const issued = await launch(good());
    assert.equal(issued.http.status,200);
    assert.match(issued.http.cookie.token,/^[0-9a-f]{64}$/);
    // Runtime snapshot and profile each zeroed both keys on the way out.
    assert.equal(issued.zeroed,4);
    assert.deepEqual(writes,['reserve','observe','confirm','observe']);
    const db = new DatabaseSync(common.path,{readOnly:true});
    try {
      const stored = db.prepare('SELECT token FROM sessions').get();
      assert.equal(stored.token,ownerSessionMarker(ownerSessionReference(profile,issued.http.cookie.token)));
      assert.ok(!stored.token.includes(issued.http.cookie.token));
      assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n,1);
      assert.deepEqual(db.prepare('SELECT operation_type FROM posta_freshness_log ORDER BY position').all()
        .map(row => row.operation_type),['auth-session']);
    } finally { db.close(); }
  });

test('packaged owner runtime V5 refuses a V4 anchor even with fresh credential keys',packagedOnly,async t => {
  const {launch} = await packagedV5(t,true);
  const directory = keyDirectory(t,randomBytes(32),randomBytes(32));
  // The launcher selects the profile from the pinned anchor: V4 never opens FD6.
  await assert.rejects(launch(directory),/owner-revision-restart\.py/);
});

// Lot E3: the packaged V5 runtime serves review, approval and logout on
// per-operation normal grants. Every launch follows a rebuilt authority, a
// fresh supervisor and a fresh coordinator process with NODE_ENV=production
// and no POSTA_TEST_SLICE. The keys come from the credential directory only.
test('packaged owner runtime V5 reviews, approves and logs out once across authority restarts',
  packagedOnly,async t => {
    const {sessionKeys,launch,writes,common,restart,pair,revisionHandlers,revisionCalls,logoutHandlers,
      reloginHandlers,login,profile} = await packagedV5(t);
    const keys = () => keyDirectory(t,sessionKeys.issueKey,sessionKeys.lookupKey);
    const issued = await launch(keys());
    assert.equal(issued.http.status,200);
    const {token} = issued.http.cookie;
    const cycle = ['reserve','observe','confirm','observe'];
    assert.deepEqual(writes,cycle);
    // Handlers are built after the reboot: they bind the rebuilt authority.
    async function send(role,request,handlers) {
      await restart.reboot();
      const result = await run(role,{...common,request,http:true,v5:{directory:keys()}},handlers());
      assert.equal(result.zeroed,4);
      return result.http;
    }
    const write = (payload,session = token) => ({operation:'campaign.revision.write',operationId:randomUUID(),session,
      payload:{campaign:pair.selection.archive.campaign,request:payload}});
    const window = () => ({action:'review',purpose:'Cursos',windowStart:new Date(Date.now()-30000).toISOString(),
      windowEnd:new Date(Date.now()+1800000).toISOString()});
    const revise = request => send('revision',request,() => revisionHandlers(request));
    const review = write(window());
    const created = await revise(review);
    assert.equal(created.status,201);
    assert.deepEqual(await revise(review),created);
    const approve = write({action:'approve',revision:created.body.id});
    const approved = await revise(approve);
    assert.equal(approved.status,200);
    assert.equal(approved.body.revision,created.body.id);
    assert.deepEqual(await revise(approve),approved);
    const conflict = write({action:'approve',revision:'other:1'});
    conflict.operationId = approve.operationId;
    assert.equal((await revise(conflict)).status,409);
    assert.deepEqual(revisionCalls,[...cycle,...cycle]);

    const logout = {operation:'auth.logout',operationId:randomUUID(),session:token,payload:{}};
    assert.equal((await send('logout',logout,() => logoutHandlers(logout))).status,200);
    assert.equal((await send('logout',logout,() => logoutHandlers(logout))).status,200);
    assert.deepEqual(writes,[...cycle,...cycle]);
    // QA E3: a revoked cookie is a terminal 401 read before any FD6 scope or
    // authority RPC. The runtime ends normally (no FD6 abort).
    const stale = await revise(write({action:'approve',revision:created.body.id}));
    assert.equal(stale.status,401);
    assert.deepEqual(revisionCalls,[...cycle,...cycle]);
    // A logout with a new UUID over the revoked cookie is also terminal 401.
    const again = {operation:'auth.logout',operationId:randomUUID(),session:token,payload:{}};
    assert.equal((await send('logout',again,() => logoutHandlers(again))).status,401);
    assert.deepEqual(writes,[...cycle,...cycle]);

    // The pair, the supervisor and the ledger stay usable: a new login on the
    // charged pair, then a review with the new cookie.
    const relogin = {...login,operationId:randomUUID()};
    await restart.reboot();
    const second = await run('writer',{...common,login:relogin,http:true,v5:{directory:keys(),relogin:true}},
      reloginHandlers(relogin));
    assert.equal(second.http.status,200);
    assert.equal(second.zeroed,4);
    const fresh = second.http.cookie.token;
    assert.notEqual(fresh,token);
    const later = await revise(write(window(),fresh));
    assert.equal(later.status,201);
    assert.deepEqual(writes,[...cycle,...cycle,...cycle]);
    assert.deepEqual(revisionCalls,[...cycle,...cycle,...cycle]);
    // The first logout UUID with a different, valid cookie: terminal 409, no RPC.
    const reused = {...logout,session:fresh};
    assert.equal((await send('logout',reused,() => logoutHandlers(reused))).status,409);
    assert.deepEqual(writes,[...cycle,...cycle,...cycle]);

    const reference = ownerSessionReference(profile,token);
    const db = new DatabaseSync(common.path,{readOnly:true});
    try {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n,1);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM login_operations WHERE state='revoked' AND session_token IS NULL").get().n,1);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM login_operations WHERE state='active'").get().n,1);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM logout_operations').get().n,1);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM logout_operations WHERE request_fingerprint=?').get(reference).n,1);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_revision_receipts').get().n,3);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_approvals').get().n,1);
      assert.deepEqual(db.prepare('SELECT operation_type FROM posta_freshness_log ORDER BY position').all()
        .map(row => row.operation_type),['auth-session','campaign-revision','campaign-revision','auth-session',
        'auth-session','campaign-revision']);
    } finally { db.close(); }
  });

function preparePackage(t,{directory,pin}) {
  const workspace = mkdtempSync('/fixture/owner-');
  t.after(() => rmSync(workspace,{recursive:true,force:true}));
  execFileSync('python3',['-I','-B','tests/helpers/package-owner-runtime.py',workspace]);
  const dest = '/run/credentials/posta-intake-coordinator.service';
  assert.deepEqual(readdirSync(dest),[]);
  for (const name of readdirSync(directory)) copyFileSync(join(directory,name),join(dest,name));
  chmodSync(dest,0o500);
  const reply = Buffer.alloc(3);
  assert.equal(writeSync(9,readFileSync(pin)),65);
  assert.equal(readSync(9,reply,0,3,null),3);
  assert.equal(reply.toString(),'ok\n');
  closeSync(9);
  return join(workspace,'bundle.mjs');
}

async function approvalFlow(t,packaged) {
    const restart = {};
    const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
    const {common,login,handlers,writes,revisionHandlers,revisionCalls} = wire(pair,session,password,dispatch,restart);
    if (packaged) {
      common.packaged = preparePackage(t,common.credentials);
      delete common.credentials;
    }
    const {http:logged} = await run('writer',{...common,login,http:true},handlers);
    assert.equal(logged.status,200);
    assert.deepEqual(writes,['reserve','observe','confirm','observe']);
    const make = payload => ({operation:'campaign.revision.write',operationId:randomUUID(),
      session:logged.cookie.token,payload:{campaign:pair.selection.archive.campaign,request:payload}});
    async function write(request) {
      await restart.reboot();
      const response = await run('revision',{...common,request,http:true,...(packaged ? {} : {backend:restart.backend})},revisionHandlers(request));
      return response.http;
    }
    const review = make({action:'review',purpose:'Cursos',windowStart:new Date(Date.now()-30000).toISOString(),
      windowEnd:new Date(Date.now()+1800000).toISOString()});
    const created = await write(review);
    assert.equal(created.status,201);
    await restart.reboot();
    if (packaged) {
      const closed = await run('revoke-read',common,{witness:restart.witness});
      assert.equal(closed.revoked,true);
      await restart.reboot();
    }
    const inspected = await run('coordinator',{
      ...common,request:inspectRequest(logged.cookie,created.body),
    },{witness:restart.witness,read:restart.read});
    assert.equal(inspected.response.status,200);
    assertRevisionInspection(inspected.response.result,created.body);
    const approve = make({action:'approve',revision:created.body.id});
    const approved = await write(approve);
    assert.equal(approved.status,200);
    assert.equal(approved.body.revision,created.body.id);
    assert.deepEqual(await write(approve),approved);
    const conflict = make({action:'approve',revision:'other:1'});
    conflict.operationId = approve.operationId;
    assert.equal((await write(conflict)).status,409);
    const flow = ['reserve','observe','confirm','observe'];
    assert.deepEqual(revisionCalls,[...flow,...flow]);
    const db = new DatabaseSync(common.path,{readOnly:true});
    try {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_revision_receipts').get().n,2);
      assert.deepEqual(db.prepare('SELECT operation_type FROM posta_freshness_log ORDER BY position').all()
        .map(r => r.operation_type),['auth-session','campaign-revision','campaign-revision']);
    } finally { db.close(); }
}

test('pinned review rolls back when the trusted clock expires after the journal update',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
    const {common,login,handlers,revisionHandlers,revisionCalls} = wire(pair,session,password,dispatch,restart);
    const logged = await run('writer',{...common,login},handlers);
    await restart.reboot();
    const request = {operation:'campaign.revision.write',operationId:randomUUID(),session:logged.cookie.token,
      payload:{campaign:pair.selection.archive.campaign,request:{action:'review',purpose:'Cursos',
        windowStart:new Date(Date.now()-60000).toISOString(),windowEnd:new Date(Date.now()+35000).toISOString()}}};
    const response = await run('revision',{...common,request,backend:restart.backend,expireAtCommit:true},
      revisionHandlers(request));
    assert.equal(response.refused,true);
    assert.deepEqual(revisionCalls,['reserve','observe']);
    const db = new DatabaseSync(common.path,{readOnly:true});
    try {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_revision_receipts').get().n,0);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n,1);
      assert.equal(db.prepare('SELECT version FROM posta_freshness_head').get().version,'44');
    } finally { db.close(); }
  });

test('a committed review without dispatch of confirm cannot be replayed as success after restart',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url,120000)) return;
    const restart = {};
    const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
    const {common,login,handlers,revisionHandlers,revisionCalls} = wire(pair,session,password,dispatch,restart);
    const logged = await run('writer',{...common,login},handlers);
    const request = {operation:'campaign.revision.write',operationId:randomUUID(),session:logged.cookie.token,
      payload:{campaign:pair.selection.archive.campaign,request:{action:'review',purpose:'Cursos',
        windowStart:new Date(Date.now()-60000).toISOString(),windowEnd:new Date(Date.now()+1800000).toISOString()}}};
    await restart.reboot();
    const normal = revisionHandlers(request);
    await assert.rejects(run('revision',{...common,request,backend:restart.backend},{
      ...normal,
      authorizeRevision(method,...args) {
        if (method === 'confirm') throw new Error('writer interrupted before confirmation dispatch');
        return normal.authorizeRevision(method,...args);
      },
    }),/writer interrupted before confirmation dispatch/);
    function committed() {
      const db = new DatabaseSync(common.path,{readOnly:true});
      try {
        assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_revision_receipts').get().n,1);
        return db.prepare('SELECT operation_type,operation_id FROM posta_freshness_log ORDER BY position').all();
      } finally { db.close(); }
    }
    const journal = committed();
    assert.deepEqual(journal.map(e => e.operation_type),['auth-session','campaign-revision']);
    await restart.reboot();
    const denied = await run('revision',{...common,request,backend:restart.backend,refuse:true},revisionHandlers(request));
    assert.equal(denied.refused,true);
    assert.deepEqual(revisionCalls,['reserve','observe']);
    assert.deepEqual(committed(),journal);
    const recovery = revisionRecovery(pair,request);
    const repair = () => revisionHandlers(request,'repair');
    const fake = {...recovery,requestDigest:'0'.repeat(64)};
    const rejected = await run('revision-repair',{...common,backend:restart.backend,recovery:fake,refuse:true},repair());
    assert.equal(rejected.refused,true);
    assert.deepEqual(revisionCalls,['reserve','observe']);
    await restart.reboot();
    const repaired = await run('revision-repair',{...common,backend:restart.backend,recovery},repair());
    assert.deepEqual(repaired.report,{reconciled:true,operationId:recovery.operationId,ack:false,admission:false,send:false});
    assert.deepEqual(revisionCalls,['reserve','observe','discoverPrepared','observe','observeFinalizationPrepared',
      'confirm','observe','observeHead','observeFinalization']);
    assert.deepEqual(committed(),journal);
    // Re-open the application after the repair. First retrieve the original
    // receipt, then prove the ledger will allow a new, explicit approval.
    await restart.reboot();
    const replay = await run('revision',{...common,request,http:true,backend:restart.backend},revisionHandlers(request));
    assert.equal(replay.http.status,201);
    assert.equal(revisionCalls.length,9);
    assert.deepEqual(committed(),journal);
    const approval = {...request,operationId:randomUUID(),payload:{campaign:request.payload.campaign,
      request:{action:'approve',revision:replay.http.body.id}}};
    await restart.reboot();
    const next = await run('revision',{...common,request:approval,http:true,backend:restart.backend},revisionHandlers(approval));
    assert.equal(next.http.status,200);
    assert.equal(next.http.body.revision,replay.http.body.id);
    assert.deepEqual(revisionCalls.slice(9),['reserve','observe','confirm','observe']);
  });

function revisionRecovery(pair,request) {
  const {archive} = pair.selection;
  const {operationId,operationUuid,requestDigest} = bindOwnerRevisionRequest(pair.selection,{
    installationId:archive.installationId,storeId:archive.storeId,tenant:archive.tenantId,actor:archive.actor,
    campaign:request.payload.campaign,operationId:request.operationId,payload:request.payload.request,
  });
  return {operationUuid,operationId,requestDigest,operationKind:'reconcile-committed'};
}

test('terminal approval recovery observes the lost confirmation without another write',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url,120000)) return;
    const restart = {};
    const {pair,session,password,dispatch,revision} = await setup(t,{revision:true,restart});
    const {common,login,handlers,revisionHandlers,revisionCalls} = wire(pair,session,password,dispatch,restart);
    const logged = await run('writer',{...common,login},handlers);
    const request = {operation:'campaign.revision.write',operationId:randomUUID(),session:logged.cookie.token,
      payload:{campaign:pair.selection.archive.campaign,request:{action:'approve',revision:revision.id}}};
    await restart.reboot();
    const normal = revisionHandlers(request);
    await assert.rejects(run('revision',{...common,request,backend:restart.backend},{
      ...normal,
      finishRevision(reply,authorize) {
        if (revisionCalls.at(-1) === 'confirm') throw new Error('lost approval confirmation');
        return normal.finishRevision(reply,authorize);
      },
    }),/lost approval confirmation/);
    assert.deepEqual(revisionCalls,['reserve','observe','confirm']);
    const recovery = revisionRecovery(pair,request);
    await restart.reboot();
    const before = readFileSync(restart.recordsPath);
    const observed = await run('revision-terminal',{...common,backend:restart.backend,recovery},
      revisionHandlers(request,'terminal'));
    assert.deepEqual(observed.report,{reconciled:true,operationId:recovery.operationId,ack:false,admission:false,send:false});
    assert.deepEqual(revisionCalls,['reserve','observe','confirm','observe','observeHead','observeFinalization']);
    assert.ok(before.equals(readFileSync(restart.recordsPath)));
    await restart.reboot();
    const again = await run('revision',{...common,request,http:true,backend:restart.backend},revisionHandlers(request));
    assert.equal(again.http.status,200);
    assert.equal(again.http.body.revision,revision.id);
    assert.equal(revisionCalls.length,6);
    const db = new DatabaseSync(common.path,{readOnly:true});
    try {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_revision_receipts').get().n,1);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_approvals').get().n,1);
    } finally { db.close(); }
  });

test('a durable approval confirmation attempt with remote PREPARED never permits a second confirmation',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url,120000)) return;
    const restart = {};
    const {pair,session,password,dispatch,revision} = await setup(t,{revision:true,restart});
    const {common,login,handlers,revisionHandlers,revisionCalls} = wire(pair,session,password,dispatch,restart);
    const logged = await run('writer',{...common,login},handlers);
    const request = {operation:'campaign.revision.write',operationId:randomUUID(),session:logged.cookie.token,
      payload:{campaign:pair.selection.archive.campaign,request:{action:'approve',revision:revision.id}}};
    await restart.reboot();
    const normal = revisionHandlers(request);
    await assert.rejects(run('revision',{...common,request,backend:restart.backend},{
      ...normal,
      async authorizeRevision(method,...args) {
        const allowed = await normal.authorizeRevision(method,...args);
        if (method === 'confirm') throw new Error('stopped before authority call');
        return allowed;
      },
    }),/stopped before authority call/);
    const recovery = revisionRecovery(pair,request);
    await restart.reboot();
    const before = readFileSync(restart.recordsPath);
    await assert.rejects(run('revision-repair',{...common,backend:restart.backend,recovery},
      revisionHandlers(request,'repair')),/ledger refused before dispatch/);
    assert.deepEqual(revisionCalls,['reserve','observe','confirm']);
    await restart.reboot();
    const terminal = revisionHandlers(request,'terminal');
    await assert.rejects(run('revision-terminal',{...common,backend:restart.backend,recovery},{
      ...terminal,
      finishRevision(reply,authorize) {
        assert.equal(reply.result.remoteState,'PREPARED');
        return terminal.finishRevision(reply,authorize);
      },
    }),/supervisor rejected pending authority/);
    assert.deepEqual(revisionCalls,['reserve','observe','confirm','observe']);
    assert.ok(before.equals(readFileSync(restart.recordsPath)));
  });

test('HTTP login issues no cookie before confirmation and recovers a single session on the original UUID',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url,120000)) return;
    const restart = {};
    const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
    const {common,login,handlers,writes} = wire(pair,session,password,dispatch,restart,'confirm');
    const attempt = async input => (await run('writer',{...common,login:input,http:true},handlers)).http;
    const wrong = {...login,payload:{...login.payload,password:randomUUID()}};
    const denied = async input => {
      const result = await attempt(input);
      assert.equal(result.status,503);
      assert.ok(!Object.hasOwn(result,'cookie'));
    };
    await denied(wrong);
    assert.deepEqual(writes,[]);
    await restart.reboot();
    await denied(login);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    await restart.reboot();
    // Possession of the UUID never substitutes for password verification.
    await denied(wrong);
    await restart.reboot();
    const recovered = await attempt(login);
    assert.equal(recovered.status,200);
    assert.ok(/^[a-f0-9]{64}$/.test(recovered.cookie.token));
    await restart.reboot();
    const replay = await attempt(login);
    assert.equal(replay.status,200);
    assert.ok(replay.cookie.token === recovered.cookie.token);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    const db = new DatabaseSync(common.path,{readOnly:true});
    try {
      for (const table of ['login_operations','sessions','posta_freshness_log']) {
        assert.equal(db.prepare('SELECT COUNT(*) n FROM '+table).get().n,1);
      }
      const saved = db.prepare('SELECT session_token FROM login_operations WHERE operation_id=?').get(login.operationId);
      assert.ok(saved.session_token === recovered.cookie.token);
    } finally { db.close(); }
  });
