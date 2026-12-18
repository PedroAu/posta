import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';
import {readSync, writeSync} from 'node:fs';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {
  createOperationalDomainChannelFixture,
  encodeOperationalDomainFrame,
  loadOperationalDomainCoordinatorChannel,
  runGuardedOperationalDomainRequestOnce,
  requestOperationalDomainOperation,
} from '../server/intake/operational-domain-channel.mjs';
import {negotiateOwnerRevisionWrite} from '../server/intake/operational-owner-revision-scope.mjs';
import {
  runPinnedOwnerLogin,runPinnedOwnerSessionLogin,runPinnedOwnerSessionLogoutOnce,runPinnedOwnerSessionRevisionWriteOnce,
} from '../server/intake/owner-revision-coordinator.mjs';
import {selection as archive} from './helpers/owner-revision-snapshots.mjs';

const selection = {archive, activeMainDev:'0', activeMainIno:'8'};
const protocol = 'POSTA_DOMAIN_OPERATION_V1';
const frame = () => ({
  protocol, sequence:1, operation:'auth.login', operationId:randomUUID(), session:'',
  payload:{email:'owner@example.invalid', password:'synthetic-password'},
});
const unavailable = error => error.status === 503 && error.message === 'Operação indisponível.';

function fixture(callbacks) {
  const before = process.env.POSTA_TEST_SLICE;
  try {
    process.env.POSTA_TEST_SLICE = '1';
    return createOperationalDomainChannelFixture({role:'coordinator', ...callbacks});
  } finally {
    if (before === undefined) delete process.env.POSTA_TEST_SLICE;
    else process.env.POSTA_TEST_SLICE = before;
  }
}

async function exercise(scenario) {
  const buffer = Buffer.alloc(4097);
  const session = await negotiateOwnerRevisionWrite(JSON.parse(buffer.subarray(0, readSync(8,buffer))));
  const request = frame();
  const pair = {selection, assertFence:() => true};
  if (scenario === 'session-profile') {
    // A live normal session, but no verified V5 profile for this selection.
    let reads = 0, closed = 0;
    process.env.NODE_ENV = 'test';
    const channel = fixture({read:() => { reads++; }, write:assert.fail, close:() => { closed++; }});
    process.env.NODE_ENV = 'production';
    await assert.rejects(runPinnedOwnerSessionLogin(channel,session,{},pair,{}), unavailable);
    assert.equal(reads,0);
    assert.equal(closed,1);
  } else if (scenario === 'session-write') {
    // Lot E3: the V5 review and logout entries refuse a profile that does not
    // match the selection before reading FD7. Logout also revokes FD6.
    let reads = 0, closed = 0;
    process.env.NODE_ENV = 'test';
    const open = () => fixture({read:() => { reads++; }, write:assert.fail, close:() => { closed++; }});
    const review = open(), logout = open();
    process.env.NODE_ENV = 'production';
    await assert.rejects(runPinnedOwnerSessionRevisionWriteOnce(review,session,{},pair,{}));
    assert.equal(closed,1);
    session.check();
    await assert.rejects(runPinnedOwnerSessionLogoutOnce(logout,session,{},pair,{}), unavailable);
    assert.equal(reads,0);
    assert.equal(closed,2);
  } else if (scenario === 'socket') {
    process.argv.splice(1);
    process.env.POSTA_INTAKE_ROLE = 'coordinator';
    process.env.SYSTEMD_EXEC_PID = String(process.pid);
    const channel = loadOperationalDomainCoordinatorChannel();
    request.operationId = request.payload.password;
    writeSync(27, encodeOperationalDomainFrame(request,16384));
    await assert.rejects(runPinnedOwnerLogin(channel,session,{},pair), unavailable);
    assert.equal(readSync(27,buffer),0);
  } else {
    if (scenario === 'login') request.session = '1'.repeat(64);
    else request.operation = 'auth.logout';
    if (scenario === 'frozen') Object.freeze(request.payload);
    const responses = [];
    let closed = 0;
    process.env.NODE_ENV = 'test';
    const channel = fixture({
      read:async () => request,
      write:async response => responses.push(response),
      close:() => { closed++; },
    });
    process.env.NODE_ENV = 'production';
    await assert.rejects(runPinnedOwnerLogin(channel,session,{},pair), unavailable);
    assert.equal(closed,1);
    if (scenario !== 'frozen') assert.equal(Object.hasOwn(request.payload,'password'), false);
    // A pinned login failure revokes FD6 before any reply can leave FD7.
    assert.deepEqual(responses, scenario === 'login' ? [] : [{
      protocol, sequence:1, operationId:request.operationId, status:503,
      result:{error:'Operação indisponível.'},
    }]);
  }
  assert.throws(session.check);
}

const mode = process.argv[2];
if (mode?.startsWith('grant-login-')) {
  await exercise(mode.slice('grant-login-'.length));
  process.stdout.write('closed\n');
} else {
  test('the application wipes the login reply buffer on success and on decode failure', async () => {
    for (const malformed of [false,true]) {
      const {operation,operationId,session,payload} = frame();
      let reply;
      const channel = fixture({
        role:'application',
        async write() {},
        async read(maximum,idle,deadline,inspection,bytes) {
          assert.ok(!idle && !inspection && Number.isFinite(deadline));
          assert.equal(bytes.length,maximum+1);
          reply = bytes;
          bytes.fill(0x61);
          if (malformed) throw new Error('invalid response');
          return {protocol,operationId,sequence:1,status:200,result:{ok:true}};
        },
        close() {},
      });
      const result = requestOperationalDomainOperation(channel,{operation,operationId,session,payload});
      if (malformed) await assert.rejects(result,/operational domain channel unavailable/);
      else assert.equal((await result).status,200);
      assert.ok(reply.every(byte => byte === 0));
    }
  });

  test('one FD7 request wipes its input buffer and waits for the guarded write before closing', async () => {
    const events = [];
    const request = frame();
    const result = {ok:true,cookie:{token:'a'.repeat(64),expiresAt:1800000000000}};
    let scratch;
    const channel = fixture({
      async read(maximum, idle, deadline, inspection, bytes) {
        events.push('read');
        scratch = bytes;
        encodeOperationalDomainFrame(request,maximum).copy(bytes);
        return request;
      },
      async write(response, maximum, deadline, check) {
        events.push('writing');
        await Promise.resolve();
        check();
        assert.deepEqual(response,{protocol,sequence:1,operationId:request.operationId,status:200,result});
        events.push('written');
      },
      close:() => events.push('closed'),
    });
    await runGuardedOperationalDomainRequestOnce(channel, () => {
      assert.ok(scratch.every(byte => byte === 0));
      return result;
    }, () => true);
    await assert.rejects(runGuardedOperationalDomainRequestOnce(channel, () => result, () => true));
    assert.deepEqual(events,['read','writing','written','closed']);
  });

  test('a lost fence after login suppresses the cookie and closes FD7', async () => {
    let current = true, writes = 0, closed = 0;
    const channel = fixture({read:frame, write:() => { writes++; }, close:() => { closed++; }});
    await assert.rejects(runGuardedOperationalDomainRequestOnce(channel, () => {
      current = false;
      return {ok:true,cookie:{token:'b'.repeat(64),expiresAt:1800000000000}};
    }, () => current));
    assert.equal(writes,0);
    assert.equal(closed,1);
  });

  for (const [name,run] of [
    ['login',(channel,session,pair) => runPinnedOwnerLogin(channel,session,{},pair)],
    // The V5 runner shares the same gate before any FD7 read.
    ['V5 login',(channel,session,pair) => runPinnedOwnerSessionLogin(channel,session,{},pair,{})],
  ]) {
    test(name+' rejects recovery, copied sessions and a failing fence before reading credentials', async () => {
      for (const mode of ['recovery','copied','fence']) {
        let reads = 0, closed = 0;
        const channel = fixture({read:() => { reads++; }, write:assert.fail, close:() => { closed++; }});
        const session = {report:{mode:mode === 'recovery' ? mode : 'normal'}, check:() => true};
        const pair = {selection, assertFence() {
          if (mode === 'fence') throw new Error('synthetic-password');
          return true;
        }};
        await assert.rejects(run(channel,session,pair), unavailable);
        assert.equal(reads,0);
        assert.equal(closed,1);
      }
    });
  }

  const launcher = fileURLToPath(new URL('./helpers/owner-revision-restart.py',import.meta.url));
  for (const scenario of ['login','wrong-operation','frozen','socket','session-profile','session-write']) {
    test('normal V3 login coordinator closes without leaking credentials: '+scenario,
      {skip:process.platform !== 'linux' || process.getuid() === 0}, () => {
        const child = spawnSync('python3', ['-I','-B',launcher,process.execPath,'--no-warnings',
          fileURLToPath(import.meta.url),'grant-login-'+scenario], {
          env:{PATH:process.env.PATH,NODE_ENV:'test',INVOCATION_ID:randomBytes(16).toString('hex')},
          input:JSON.stringify(selection),timeout:20000,encoding:'utf8',
        });
        assert.equal(child.status,0,child.stderr);
        assert.equal(child.stdout,'closed\n');
      });
  }
}
