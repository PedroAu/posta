import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {fstatSync, readSync, writeSync} from 'node:fs';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import * as runtime from '../server/intake/owner-revision-runtime.mjs';
import {selection as archive} from './helpers/owner-revision-snapshots.mjs';

const selection = {archive,activeMainDev:'0',activeMainIno:'8'};
const profiles = {
  'grant-runtime-login':runtime.runOwnerLoginRuntime,
  'grant-runtime-review':runtime.runOwnerReviewRuntime,
  'runtime-inspection':runtime.runOwnerInspectionRuntime,
};
const unavailable = error => error.status === 503 && error.message === 'Operação indisponível.' &&
  error.cause === undefined;
const file = fd => ({fd,path:'/synthetic/file-'+fd});
const snapshot = fd => ({...file(fd),anchorBytes:Buffer.from('anchor'),integrityKey:Buffer.alloc(32,fd)});

async function exercise(scenario) {
  const packet = Buffer.alloc(4097);
  const handoff = JSON.parse(packet.subarray(0,readSync(8,packet)));
  const run = profiles[scenario];
  const materials = {
    selection, active:file(11), target:snapshot(12), source:snapshot(13),
    provenance:{link:file(14),seal:file(15)}, finalizationBytes:Buffer.from('tip'),
    authFingerprintKey:Buffer.alloc(32,1),
  };
  process.argv.splice(1);
  Object.assign(process.env,{
    NODE_ENV:'production', POSTA_INTAKE_ROLE:'coordinator', SYSTEMD_EXEC_PID:String(process.pid),
    POSTA_WITNESS_OBSERVE_FD:'24', POSTA_COORDINATOR_ANCHOR_FD:'25', POSTA_AUTHORITY_V2_CHANNEL:'1',
    CREDENTIALS_DIRECTORY:'/run/credentials/posta-intake-coordinator.service',
  });
  const signals = () => ['SIGINT','SIGTERM'].map(name => process.listenerCount(name));
  const initial = signals();
  const scope = fstatSync(6);
  assert.throws(() => fstatSync(25), {code:'EBADF'});
  const pending = Buffer.from('not a domain request');
  writeSync(27,pending);
  for (const [name,value] of Object.entries({
    POSTA_INTAKE_ROLE:'application', SYSTEMD_EXEC_PID:'0', POSTA_WITNESS_OBSERVE_FD:'26',
    POSTA_COORDINATOR_ANCHOR_FD:'24', POSTA_AUTHORITY_V2_CHANNEL:'0', CREDENTIALS_DIRECTORY:'/tmp',
    AWS_LAMBDA_FUNCTION_NAME:'lambda', POSTA_TEST_SLICE:'1', NODE_ENV:'test',
  })) {
    const before = process.env[name];
    process.env[name] = value;
    await assert.rejects(run(handoff,materials),unavailable);
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
  let touched = false;
  const unsafe = {...materials.target};
  Object.defineProperty(unsafe,'path',{get(){ touched = true; throw new Error('private'); }});
  for (const change of [
    {verifiedHandover:{}},{assertFence:() => true},{channel:{}},{target:unsafe},
    {selection:{...selection,activeMainIno:'9'}},{active:file(7)},{source:materials.target},
    {authFingerprintKey:Buffer.alloc(31)},{provenance:{...materials.provenance,extra:true}},
  ]) await assert.rejects(run(handoff,{...materials,...change}),unavailable);
  assert.equal(touched,false);
  await assert.rejects(run({...handoff,mode:'recovery',recoveryRequestSha256:'1'.repeat(64)},materials),unavailable);
  await assert.rejects(run({...handoff,operation:'auth.login'},materials),unavailable);
  await assert.rejects(run(handoff,materials,{}),unavailable);
  const other = scenario === 'runtime-inspection' ? runtime.runOwnerLoginRuntime : runtime.runOwnerInspectionRuntime;
  await assert.rejects(other(handoff,materials),unavailable);
  // Logout is V5 only: V4 materials are refused before FD6 is claimed.
  await assert.rejects(runtime.runOwnerLogoutRuntime(handoff,materials),unavailable);
  // QA E3: V4 material under a V5 anchor never selects a V4 writer or the
  // V2 reader. The refusal happens before FD6 is claimed.
  for (const anchor of ['{"protocol":"POSTA_INTAKE_MAIN_ANCHOR_V5"}\n','{"sessionProfile":"owner-ref-v1"}\n']) {
    await assert.rejects(run(handoff,{...materials,target:{...materials.target,anchorBytes:Buffer.from(anchor)}}),unavailable);
  }
  assert.equal(fstatSync(6).ino,scope.ino);
  assert.deepEqual(signals(),initial);

  // A real FD6 negotiation now succeeds, but no FD25 pin is provisioned.
  // Revoke this generation without opening the caller's FD7 or consuming its bytes.
  await assert.rejects(run(handoff,materials),unavailable);
  assert.throws(() => fstatSync(6), {code:'EBADF'});
  assert.deepEqual(packet.subarray(0,readSync(7,packet)),pending);
  assert.deepEqual(signals(),initial);
  assert.deepEqual(materials.authFingerprintKey,Buffer.alloc(32,1));
  assert.deepEqual(materials.target.integrityKey,Buffer.alloc(32,12));
  await assert.rejects(run(handoff,materials),unavailable);
}

const scenario = process.argv[2];
if (Object.hasOwn(profiles,scenario)) {
  await exercise(scenario);
  process.stdout.write('closed\n');
} else {
  test('owner runtimes only expose explicit entrypoints and reject unsupervised callers',async () => {
    assert.deepEqual(Object.keys(runtime),['runOwnerInspectionRuntime','runOwnerLoginRuntime','runOwnerLogoutRuntime','runOwnerReviewRuntime']);
    let touched = false;
    const poison = {get selection(){ touched = true; throw new Error('private'); }};
    for (const run of [...Object.values(profiles),runtime.runOwnerLogoutRuntime]) await assert.rejects(run(poison,poison),unavailable);
    await assert.rejects(runtime.runOwnerLogoutRuntime(poison,poison,{}),unavailable);
    assert.equal(touched,false);
  });

  const launcher = fileURLToPath(new URL('./helpers/owner-revision-restart.py',import.meta.url));
  for (const name of Object.keys(profiles)) {
    test('production preflight and missing witness pin: '+name,
      {skip:process.platform !== 'linux' || process.getuid() === 0}, () => {
        // V2 uses FD4 for the selection and reserves FD3 for its child.
        const copy = name === 'runtime-inspection' ? ['-c',
          'import os,sys; os.dup2(0,3); os.dup2(0,4); os.execv(sys.executable,[sys.executable,"-I","-B",*sys.argv[1:]])'] : [];
        const child = spawnSync('python3',['-I','-B',...copy,launcher,process.execPath,'--no-warnings',
          fileURLToPath(import.meta.url),name],{
          env:{PATH:process.env.PATH,NODE_ENV:'test',INVOCATION_ID:randomBytes(16).toString('hex')},
          input:JSON.stringify(selection),timeout:20000,encoding:'utf8',
        });
        assert.equal(child.status,0,child.stderr);
        assert.equal(child.stdout,'closed\n');
      });
  }
}
