// Linux socketpairs only. The synthetic authority survives both Node processes.
// Credentials and the synthetic login cookie travel on private IPC, never argv.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {fstatSync,readFileSync,statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {assertRevisionInspection,holdReader,inspectRequest,isolateOwnerRevision,setup} from './helpers/owner-revision-live.mjs';

const worker = fileURLToPath(new URL('./helpers/owner-revision-restart.mjs',import.meta.url));
const launcher = fileURLToPath(new URL('./helpers/owner-revision-restart.py',import.meta.url));

async function run(role, data, handlers) {
  const child = spawn('python3',['-I','-B',launcher,process.execPath,'--no-warnings',worker,role],{
    env:{PATH:process.env.PATH,NODE_ENV:'test',POSTA_TEST_SLICE:'1',INVOCATION_ID:randomBytes(16).toString('hex')},
    stdio:['ignore','pipe','pipe','ipc','pipe'],serialization:'advanced',detached:true,
  });
  let output = false, result, failure;
  // This detached test group owns the supervisor, coordinator and application.
  // Killing the Python process alone can leave an IPC reader waiting forever.
  let done = false;
  const stop = error => {
    if (done || failure) return;
    failure = error;
    if (child.pid > 1) {
      try { process.kill(-child.pid,'SIGKILL'); }
      catch (signalError) { if (signalError.code !== 'ESRCH') failure = signalError; }
    }
  };
  const timer = setTimeout(() => stop(new Error('isolated worker deadline')),35000);
  const exit = once(child,'close').finally(() => { done = true; clearTimeout(timer); });
  child.stdio[4].on('error',stop);
  child.on('error',stop);
  child.stdout.on('data',() => { output = true; });
  child.stderr.on('data',() => { output = true; });
  child.on('message',async message => {
    try {
      if (message.failure) throw new Error('isolated '+role+' failed at '+message.failure);
      if (message.result) {
        assert.equal(result,undefined);
        result = message.result;
        return;
      }
      const {method,args,id} = message;
      assert.ok(Object.hasOwn(handlers,method));
      const reply = await handlers[method](...args);
      child.send({id,reply});
    } catch (error) { stop(error); }
  });
  child.stdio[4].end(JSON.stringify(data.selection));
  child.send(data);
  const status = await exit;
  if (failure) throw failure;
  assert.deepEqual(status,[0,null]);
  assert.equal(output,false);
  assert.equal(result.supervisor,child.pid);
  assert.notEqual(result.pid,child.pid);
  return result;
}

test('closed restart with Python FD6 verifies the committed WAL login over HTTP and FD7 and stops on scope loss',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,password,dispatch,revision,calls} = await setup(t,{revision:true,restart});
    const {path} = pair.active;
    const release = await holdReader(t,path);
    const before = readFileSync(path);
    const snapshot = ({path,integrityKey,anchorBytes}) => ({path,integrityKey,anchorBytes});
    const common = {selection:pair.selection,path,target:snapshot(pair.target)};
    const writes = [];
    const writer = await run('writer',{...common,password},{
      async write(method,payload) {
        writes.push(method);
        return dispatch(method,payload);
      },
    });
    assert.deepEqual(writes,['reserve','observe','confirm','observe']);
    assert.equal(calls.length,0);
    assert.ok(statSync(path+'-wal').size > 0 && before.equals(readFileSync(path)));

    // No live JS client, session, handle or verified handover can cross here.
    // The writer has exited and the application only receives the request.
    const observations = [];
    const reader = await run('coordinator',{
      ...common,source:snapshot(pair.source),credentials:restart.credentials,
      link:pair.provenance.link.path,seal:pair.provenance.seal.path,
      authFingerprintKey:pair.authFingerprintKey,finalizationBytes:pair.finalizationBytes,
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
      expectedVersion:'44',previousPosition:'1',previousCommitment:writer.commitment,
    });
    assert.ok(before.equals(readFileSync(path)));
    await release();
  });
