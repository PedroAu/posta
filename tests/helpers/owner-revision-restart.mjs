// Private synthetic child processes for the FD6 / FD7 restart test.
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs,{closeSync,constants,fstatSync,openSync,readSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {Socket} from 'node:net';
import {closeOperationalDomainChannel,loadOperationalDomainApplicationChannel,loadOperationalDomainCoordinatorChannel,requestOperationalDomainOperation}
  from '../../server/intake/operational-domain-channel.mjs';
import {createOperationalV2DispatchChannelFixture,createOperationalV2DispatchClient,loadOperationalV2DispatchChannel}
  from '../../server/intake/operational-v2-dispatch-client.mjs';
import {loadOperationalV2CoordinatorArtifactsFixture}
  from '../../server/intake/operational-v2-coordinator-artifact-loader-engine.mjs';
import {createOperationalV2HostSession} from '../../server/intake/operational-v2-bindings-capability.mjs';
import {createOperationalV2WitnessChannelFixture,loadOperationalV2WitnessChannel} from '../../server/intake/operational-v2-witness-channel.mjs';
import {createOperationalV2CoordinatorWitnessSessionFixture}
  from '../../server/intake/operational-v2-coordinator-witness-session.mjs';
import {negotiateOwnerRevisionWrite,negotiateClosedOwnerRevisionLive} from '../../server/intake/operational-owner-revision-scope.mjs';
import {reconcilePinnedOwnerRevision,observePinnedOwnerRevisionTerminal,writePinnedOwnerRevision,cancelPinnedOwnerLogin,loginPinnedOwnerRevision,observePinnedOwnerLoginTerminal,reconcilePinnedOwnerLogin} from '../../server/intake/owner-revision-pinned.mjs';

const direct = ['coordinator','http-writer'].includes(process.argv[2]);
const role = process.argv[2] === 'http-writer' ? 'writer' : process.argv[2];
let phase = 'init';
const descriptors = [];
function open(path,write = false) {
  const fd = openSync(path,(write ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW);
  descriptors.push(fd);
  return {fd,path};
}

function selectProcessRole(selectedRole) {
  process.argv.splice(1);
  process.env.NODE_ENV = 'production';
  delete process.env.POSTA_TEST_SLICE;
  process.env.POSTA_INTAKE_ROLE = selectedRole;
  process.env.SYSTEMD_EXEC_PID = String(process.pid);
}

function loadDomainChannel(selectedRole) {
  selectProcessRole(selectedRole);
  return selectedRole === 'application' ? loadOperationalDomainApplicationChannel() : loadOperationalDomainCoordinatorChannel();
}

async function application(request) {
  const {createRevisionInspectionApplication} = await import('../../server/operational-application.mjs');
  const {run} = await import('../../scripts/campaign-approval-cli.mjs');
  const channel = loadDomainChannel('application');
  const appUrl = 'http://127.0.0.1';
  const server = createRevisionInspectionApplication({channel,appUrl}).listen(0,'127.0.0.1');
  try {
    await once(server,'listening');
    const base = appUrl+':'+server.address().port+'/api/campaigns/'+encodeURIComponent(request.payload.campaign);
    const url = base+'/revisions/'+encodeURIComponent(request.payload.revision);
    const headers = {cookie:'posta_session='+encodeURIComponent(request.session)};
    async function get() {
      const result = await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(15000)});
      assert.equal(result.headers.get('cache-control'),'no-store');
      return {status:result.status,body:await result.json()};
    }
    // Even an authenticated read outside this coordinator's one operation
    // must be refused without ending the selected revision channel.
    const refused = await requestOperationalDomainOperation(channel,{
      operation:'auth.inspect',operationId:randomUUID(),session:request.session,payload:{},
    });
    assert.deepEqual(refused,{status:403,result:{error:'Operação indisponível.'}});
    const denied = await fetch(base+'/revision-operations/'+randomUUID(), {
      method:'POST',headers:{...headers,origin:appUrl,'content-type':'application/json'},body:'{}',
      redirect:'error',signal:AbortSignal.timeout(5000),
    });
    assert.equal(denied.status,503);
    assert.deepEqual(await denied.json(),{error:'Operação indisponível.'});
    const invalid = await fetch(url,{headers:{cookie:'posta_session='+'0'.repeat(64)},
      redirect:'error',signal:AbortSignal.timeout(15000)});
    assert.equal(invalid.status,401);
    assert.deepEqual(await invalid.json(),{error:'Operação indisponível.'});
    let status;
    const body = await run(['inspect',new URL(url).origin,request.payload.campaign,request.payload.revision],
      {session:request.session},async (target,options) => {
        assert.equal(target.href,url);
        assert.equal(options.method,'GET');
        assert.equal(status,undefined);
        const result = await fetch(target,options);
        assert.equal(result.headers.get('cache-control'),'no-store');
        status = result.status;
        return result;
      });
    assert.equal(status,200);
    const response = {status,result:{inspection:JSON.stringify(body)}};
    const next = once(process,'message');
    process.send({response});
    await next;
    assert.deepEqual(await get(),{status:503,body:{error:'Operação indisponível.'}});
    await assert.rejects(requestOperationalDomainOperation(channel,{...request,operationId:randomUUID()}),/operational domain channel unavailable/);
    process.send({revoked:true});
  } finally {
    server.close();
    server.closeAllConnections();
    closeOperationalDomainChannel(channel);
  }
}

async function inspect(session,client,pair,request) {
  const {runPinnedOwnerRevisionRequests} = await import('../../server/intake/owner-revision-coordinator.mjs');
  const channel = loadDomainChannel('coordinator');
  const app = fork(new URL(import.meta.url),['application'],{
    env:{NODE_ENV:'production',PATH:process.env.PATH,INVOCATION_ID:randomUUID().replaceAll('-','')},
    stdio:['ignore','ignore','ignore','ipc','ignore','ignore','ignore',27],timeout:25000,killSignal:'SIGKILL',
  });
  closeSync(27);
  const exit = once(app,'exit');
  const message = () => Promise.race([once(app,'message'),exit.then(() => { throw new Error('application stopped'); })]);
  let stopped = false;
  const loop = runPinnedOwnerRevisionRequests(channel,session,client,pair)
    .then(() => false,() => true).finally(() => { stopped = true; });
  try {
    phase = 'FD7 inspection';
    const first = message();
    app.send(request);
    const [{response}] = await first;
    assert.equal(response.status,200);
    phase = 'FD6 revocation';
    assert.equal(stopped,false);
    session.check();
    closeSync(8);
    assert.equal(await loop,true);
    assert.throws(session.check);
    const last = message();
    app.send('retry');
    const [{revoked}] = await last;
    assert.deepEqual(await exit,[0,null]);
    return {application:app.pid,response,revoked};
  } finally {
    closeOperationalDomainChannel(channel);
    if (app.exitCode === null) app.kill('SIGKILL');
  }
}

async function httpWrite(session,client,pair,request,login=false,profile) {
  const {runPinnedOwnerLogin,runPinnedOwnerSessionLogin,runPinnedOwnerRevisionWrite} =
    await import('../../server/intake/owner-revision-coordinator.mjs');
  const app = fork(new URL('./owner-revision-http-child.mjs',import.meta.url),[login ? 'login' : 'revision'],{
    stdio:['ignore','ignore','pipe','ipc','ignore','ignore','ignore',27,...(login ? ['ignore',37] : [])],
    env:{NODE_ENV:'production',PATH:process.env.PATH},timeout:45000,killSignal:'SIGKILL',
  });
  closeSync(27);
  if (login) closeSync(37);
  const exit = once(app,'exit');
  const incoming = once(app,'message');
  app.stderr.resume();
  const channel = loadDomainChannel('coordinator');
  const run = !login ? runPinnedOwnerRevisionWrite : !profile ? runPinnedOwnerLogin :
    (...args) => runPinnedOwnerSessionLogin(...args,profile);
  const loop = run(channel,session,client,pair).catch(() => {});
  try {
    app.send({request});
    const [result] = await Promise.race([incoming,exit.then(() => {throw new Error('HTTP stopped');})]);
    assert.deepEqual(await exit,[0,null]);
    await loop;
    // 503 follows an opened or refused scope, 429 a refused FD9 charge.
    if (login && [429,503].includes(result.status)) {
      assert.throws(session.check);
      assert.throws(() => fstatSync(6),{code:'EBADF'});
      return {http:result,refused:true};
    }
    session.check();
    return {http:result};
  } finally {
    closeOperationalDomainChannel(channel);
    if (app.exitCode === null && app.signalCode === null) app.kill('SIGKILL');
  }
}

// Lab-only tap on the FD6 frames this worker writes. The scope module's
// builtin binding follows fs.writeSync. Frames are observed, never changed.
function tapScopeFrames(observe) {
  const write = fs.writeSync;
  fs.writeSync = function (fd,data,...rest) {
    if (fd === 6 && Buffer.isBuffer(data)) observe(JSON.parse(data.toString('utf8')));
    return write.call(this,fd,data,...rest);
  };
  syncBuiltinESMExports();
  return () => {
    fs.writeSync = write;
    syncBuiltinESMExports();
  };
}

// Advance only this worker's monotonic clock while the supervisor answers
// the FD6 end request, so that a replayed cookie expires during that wait.
// The offset stays below the 60 s lease and only the expiry check can fail.
// A negative margin is the control: the same jump that stops before expiry.
function expireDuringScopeEnd(expiresAt,frames,margin = 1000) {
  const tick = process.hrtime.bigint;
  let offset = 0n;
  const untap = tapScopeFrames(frame => {
    frames.push(frame.op);
    if (frame.op === 'end' && offset === 0n) offset = BigInt(expiresAt-Date.now()+margin)*1000000n;
  });
  process.hrtime.bigint = () => tick()+offset;
  return () => {
    untap();
    process.hrtime.bigint = tick;
    return offset;
  };
}

// Lab stand-in for the HTTP application's one FD9 request on the charged
// pair. The supervisor serves it and closes FD37 before any FD6 begin.
async function chargeLogin() {
  const nonce = randomBytes(16).toString('hex');
  const digest = createHash('sha256').update('posta/login-limit/ip/v1\0').update('127.0.0.1').digest('hex');
  const socket = new Socket({fd:37,readable:true,writable:true});
  try {
    socket.write('POSTA_LOGIN_LIMIT_V1 '+nonce+' '+digest+'\n');
    let reply = '';
    for await (const bytes of socket) reply += bytes.toString('latin1');
    const match = /^POSTA_LOGIN_LIMIT_V1 ([a-f0-9]{32}) ([1-9][0-9]?) ([1-9][0-9]{12})\n$/.exec(reply);
    assert.ok(match && match[1] === nonce && Number(match[2]) <= 30);
  } finally { socket.destroy(); }
}

// V5 login on the supervisor's charged HTTP-login pair. The HTTP child owns
// the only FD9 charge. An uncharged direct call must be refused at FD6 begin.
async function ownerSessionHttpLogin(session,client,pair,profile,data) {
  assert.equal(role,'writer');
  assert.equal(data.request.operation,'auth.login');
  const frames = [];
  const untap = tapScopeFrames(frame => frames.push(frame.op));
  try {
    if (!data.uncharged) return {...await httpWrite(session,client,pair,data.request,true,profile),scopeFrames:frames};
    const {loginPinnedOwnerSession} = await import('../../server/intake/owner-revision-pinned.mjs');
    await assert.rejects(loginPinnedOwnerSession(session,client,pair,profile,data.request),error => {
      assert.deepEqual({...error},{status:503});
      return true;
    });
    assert.throws(session.check);
    assert.throws(() => fstatSync(6),{code:'EBADF'});
    return {refused:true,scopeFrames:frames};
  } finally { untap(); }
}

// Only private IPC in this synthetic child carries the test profile.
// Each invocation opens a new profile, including read-only recovery.
async function ownerSessionOperation(session,client,pair,data) {
  const {openOwnerSessionProfile,closeOwnerSessionProfile} = await import('../../server/intake/owner-session-profile.mjs');
  const api = await import('../../server/intake/owner-revision-pinned.mjs');
  const profile = openOwnerSessionProfile({selection:pair.selection,anchorBytes:pair.target.anchorBytes,...data.sessionKeys});
  try {
    const recovering = role === 'recovery' || role === 'terminal';
    phase = 'V5 '+(recovering ? role : data.request.operation);
    if (data.http) return await ownerSessionHttpLogin(session,client,pair,profile,data);
    if (recovering) assert.equal(data.request,undefined);
    let operation;
    if (role === 'terminal') operation = api.observePinnedOwnerSessionTerminal;
    else if (role === 'recovery') operation = data.recovery.operationKind === 'reconcile-uncommitted' ?
      api.cancelPinnedOwnerSessionLogout : api.reconcilePinnedOwnerSession;
    else if (data.request.operation === 'auth.login') operation = api.loginPinnedOwnerSession;
    else if (data.request.operation === 'auth.logout') operation = api.logoutPinnedOwnerSession;
    else operation = api.writePinnedOwnerSessionRevision;
    if (data.charged) {
      assert.equal(role,'writer');
      assert.equal(data.request.operation,'auth.login');
      await chargeLogin();
    }
    const frames = [];
    const expected = data.refuse === true ? 503 : data.refuse;
    const shift = data.expireAtEnd !== undefined;
    const restore = shift ? expireDuringScopeEnd(data.expireAtEnd,frames,data.endShiftMargin)
      : tapScopeFrames(frame => frames.push(frame.op));
    let reply;
    try {
      const pending = operation(session,client,pair,profile,recovering ? data.recovery : data.request);
      if (data.refuse) {
        await assert.rejects(pending,error => {
          assert.deepEqual({...error},{status:expected});
          assert.equal(error.cause,undefined);
          return true;
        });
      } else reply = await pending;
    } finally {
      const offset = restore();
      if (shift) assert.ok(offset > 0n && offset < 45000000000n);
    }
    if (data.refuse) {
      // 401/409 are terminal refusals that keep FD6; 503 revokes it.
      if (expected === 503) {
        assert.throws(session.check);
        assert.throws(() => fstatSync(6),{code:'EBADF'});
      } else session.check();
      return {refused:true,scopeFrames:frames};
    }
    session.check();
    return {reply,scopeFrames:frames};
  } finally {
    closeOwnerSessionProfile(profile);
    data.sessionKeys.issueKey.fill(0);
    data.sessionKeys.lookupKey.fill(0);
  }
}

async function start(data) {
  let sequence = 0;
  const pending = new Map();
  process.on('message',({id,reply}) => {
    pending.get(id)(reply);
    pending.delete(id);
  });
  function call(method,...args) {
    return new Promise(resolve => {
      const id = ++sequence;
      pending.set(id,resolve);
      process.send({id,method,args});
    });
  }
  phase = 'FD6 negotiation';
  const packet = Buffer.alloc(4097);
  const size = readSync(8,packet);
  assert.ok(size > 0 && size <= 4096);
  const handoff = JSON.parse(packet.subarray(0,size));
  assert.deepEqual(handoff.selection,data.selection);
  const repair = role === 'revision-repair' || role === 'revision-terminal';
  const terminal = role === 'terminal' || role === 'revision-terminal', revision = role === 'revision';
  const negotiate = role === 'writer' || role === 'recovery' || terminal || revision || repair ? negotiateOwnerRevisionWrite : negotiateClosedOwnerRevisionLive;
  const session = await negotiate(handoff);
  const assertFence = () => { session.check(); return true; };
  const cancel = role === 'recovery' && data.recovery.operationKind === 'reconcile-uncommitted';
  const active = open(data.path,role === 'writer' || cancel || revision);
  const target = {...data.target,...open(data.target.path)};
  phase = 'reload pinned credentials';
  const {directory,pin} = data.credentials;
  const artifacts = loadOperationalV2CoordinatorArtifactsFixture({
    directory,pinFd:open(pin).fd,uid:process.getuid(),gid:process.getgid(),
  });
  const {verifiedHandover} = artifacts;
  const pair = {active,target,assertFence,verifiedHandover,source:{...data.source,...open(data.source.path)},
    selection:data.selection,provenance:{link:open(data.link),seal:open(data.seal)},
    finalizationBytes:data.finalizationBytes,...(data.sessionKeys ? {} : {authFingerprintKey:data.authFingerprintKey})};
  phase = 'fresh witness';
  if (direct) {
    selectProcessRole('coordinator');
    process.env.POSTA_WITNESS_OBSERVE_FD = '24';
    process.env.POSTA_AUTHORITY_V2_CHANNEL = '1';
  }
  const witness = direct ? createOperationalV2HostSession(artifacts,loadOperationalV2WitnessChannel())
    : createOperationalV2CoordinatorWitnessSessionFixture(artifacts,
    createOperationalV2WitnessChannelFixture({exchange:request => call('witness',request),async close() {}}));
  let client,backend;
  try {
    const bindings = await witness.resolveBindings();
    const channel = direct ? loadOperationalV2DispatchChannel() : createOperationalV2DispatchChannelFixture({
      async exchange(method,body,check,permit) {
        if ((!revision && !repair) || !permit) return call('read',method,body);
        const {captureOperationalV2AuthorityRequest,buildOperationalV2AuthorityResponse} =
          await import('../../server/intake/operational-v2-authority-protocol.mjs');
        const {createRevisionBackend} = await import('./owner-revision-cas.mjs');
        check();
        const rpc = captureOperationalV2AuthorityRequest(method,JSON.parse(body),permit);
        await call('authorizeRevision',method,body);
        check();
        backend ??= await createRevisionBackend(data.backend,verifiedHandover,call,permit,check);
        const result = await backend.rpc(method,rpc.payload);
        check();
        const reply = buildOperationalV2AuthorityResponse(method,rpc,body,result,permit);
        await call('finishRevision',reply);
        check();
        return Buffer.from(JSON.stringify(reply));
      },
    });
    client = createOperationalV2DispatchClient({bindings,verifiedHandover,channel});
    if (data.sessionKeys) return await ownerSessionOperation(session,client,pair,data);
    if (revision) {
      phase = 'pinned campaign revision';
      if (data.http) return await httpWrite(session,client,pair,data.request);
      const write = () => writePinnedOwnerRevision(session,client,pair,data.request);
      if (data.expireAtCommit) {
        const {DatabaseSync} = await import('node:sqlite');
        const prepare = DatabaseSync.prototype.prepare;
        const tick = process.hrtime.bigint;
        let shifted = false;
        try {
          DatabaseSync.prototype.prepare = function (sql,...args) {
            const stmt = prepare.call(this,sql,...args);
            if (sql.startsWith('UPDATE main.posta_freshness_head SET position=')) {
              const run = stmt.run.bind(stmt);
              stmt.run = (...params) => {
                const result = run(...params);
                const offset = BigInt(Date.parse(data.request.payload.request.windowEnd)-Date.now()+1000)*1000000n;
                assert.ok(offset > 0n && offset < 50000000000n);
                process.hrtime.bigint = () => tick()+offset;
                shifted = true;
                return result;
              };
            }
            return stmt;
          };
          await assert.rejects(write(),e => e.status === 503);
          assert.equal(shifted,true);
          assert.throws(session.check);
          return {refused:true};
        } finally {
          DatabaseSync.prototype.prepare = prepare;
          process.hrtime.bigint = tick;
        }
      }
      if (data.refuse) {
        await assert.rejects(write(),e => e.status === 503);
        assert.throws(session.check);
        return {refused:true};
      }
      return {reply:await write()};
    }
    if (role === 'recovery' || terminal || repair) {
      phase = terminal ? 'observe terminal login' : cancel ? 'cancel pending login' : 'repair committed login';
      if (repair) phase = role;
      const recover = repair ? (terminal ? observePinnedOwnerRevisionTerminal : reconcilePinnedOwnerRevision)
        : terminal ? observePinnedOwnerLoginTerminal : cancel ? cancelPinnedOwnerLogin : reconcilePinnedOwnerLogin;
      assert.equal(data.login,undefined);
      assert.equal(session.report.mode,'recovery');
      if (data.refuse) {
        await assert.rejects(recover(session,client,pair,data.recovery),e => e.status === 503);
        assert.throws(session.check);
        assert.throws(() => fstatSync(6),{code:'EBADF'});
        return {refused:true};
      }
      const report = await recover(session,client,pair,data.recovery);
      assert.equal(report.reconciled,true);
      assert.equal(report.operationId,data.recovery.operationId);
      assert.equal(report.cookie,undefined);
      return {report};
    }
    if (role === 'writer') {
      phase = 'pinned login';
      if (data.http) return await httpWrite(session,client,pair,data.login,true);
      if (data.refuse) {
        await assert.rejects(loginPinnedOwnerRevision(session,client,pair,data.login), e => e.status === 503);
        assert.throws(session.check);
        assert.throws(() => fstatSync(6),{code:'EBADF'});
        return {refused:true};
      }
      return await loginPinnedOwnerRevision(session,client,pair,data.login);
    }
    assert.equal(role,'coordinator');
    phase = 'start coordinator';
    return await inspect(session,client,pair,data.request);
  } finally {
    await backend?.close();
    await client?.closeAndWait();
    await witness.close();
  }
}

try {
  assert.equal(process.env.POSTA_TEST_SLICE,role === 'application' ? undefined : '1');
  const [data] = await once(process,'message');
  if (role === 'application') await application(data);
  else {
    const result = await start(data);
    process.send({result:{...result,pid:process.pid,supervisor:process.ppid,scope:result.refused ? null : fstatSync(6).ino}});
    // Announce normal teardown before the kernel releases the pinned pair.
    // The read coordinator already closed its monitor to simulate revocation.
    if (role !== 'coordinator') closeSync(8);
  }
} catch {
  process.send({failure:phase});
  process.exitCode = 1;
} finally {
  for (const fd of descriptors) closeSync(fd);
  process.disconnect();
}
