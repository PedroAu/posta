// Private lab launcher. Only a digest-pinned coordinator bundle handles FD6/7.
// Local authority and credential setup run outside this process.
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {closeSync,constants,fstatSync,openSync,readFileSync,readSync} from 'node:fs';

const profiles = new Map([
  ['packaged-writer',['login','runOwnerLoginRuntime']],
  ['packaged-revision',['revision','runOwnerReviewRuntime']],
  ['packaged-revoke-read',['revoke','runOwnerInspectionRuntime']],
  ['packaged-coordinator',['inspection','runOwnerInspectionRuntime']],
]);
const [profile,entry] = profiles.get(process.argv[2]);
process.argv.splice(1);
process.env.SYSTEMD_EXEC_PID = String(process.pid);
let phase = 'launcher',app;
const files = [];
function open(path,writable = false) {
  const fd = openSync(path,constants.O_NOFOLLOW | (writable ? constants.O_RDWR : constants.O_RDONLY));
  files.push(fd);
  return {path,fd};
}
function send(message) {
  return new Promise((resolve,reject) => process.send(message,error => error ? reject(error) : resolve()));
}
try {
  const [data] = await once(process,'message');
  assert.ok(!Object.hasOwn(data,'backend') && !Object.hasOwn(data,'credentials'));
  const packet = Buffer.alloc(4097);
  const size = readSync(8,packet);
  assert.ok(size > 0 && size < packet.length);
  const handoff = JSON.parse(packet.subarray(0,size));
  const bundle = readFileSync(data.packaged);
  assert.equal(createHash('sha256').update(bundle).digest('hex'),handoff.identity.releaseSha256);
  phase = 'load bundle';
  const runtime = await import('data:text/javascript;base64,'+bundle.toString('base64'));
  const inspect = profile === 'inspection' || profile === 'revoke';
  const materials = {
    active:open(data.path,!inspect),target:{...data.target,...open(data.target.path)},
    source:{...data.source,...open(data.source.path)},selection:data.selection,
    provenance:{link:open(data.link),seal:open(data.seal)},
    finalizationBytes:data.finalizationBytes,authFingerprintKey:data.authFingerprintKey,
  };
  if (profile === 'revoke') {
    phase = 'stalled audit';
    await assert.rejects(runtime[entry](handoff,materials),error =>
      error.status === 503 && error.message === 'Operação indisponível.' && error.cause === undefined);
    assert.equal(readSync(27,Buffer.alloc(1)),0);
    for (const fd of [6,7,23]) assert.throws(() => fstatSync(fd),{code:'EBADF'});
    await send({result:{revoked:true,pid:process.pid,supervisor:process.ppid}});
  } else {
    phase = 'application';
    app = fork(new URL('./owner-revision-http-child.mjs',import.meta.url),[profile],{
      stdio:['ignore','ignore','pipe','ipc','ignore','ignore','ignore',27,...(profile === 'login' ? ['ignore',37] : [])],
      env:{NODE_ENV:'production',PATH:process.env.PATH},timeout:30000,killSignal:'SIGKILL',
    });
    closeSync(27);
    if (profile === 'login') closeSync(37);
    const exit = once(app,'exit');
    const incoming = once(app,'message');
    app.stderr.resume();
    phase = 'runtime';
    app.send({request:data.login ?? data.request});
    const [,[response]] = await Promise.all([
      runtime[entry](handoff,materials),
      Promise.race([incoming,exit.then(() => { throw new Error('application exited'); })]),
    ]);
    phase = 'close';
    assert.deepEqual(await exit,[0,null]);
    await send({result:{[inspect ? 'response' : 'http']:response,pid:process.pid,supervisor:process.ppid}});
  }
} catch {
  await send({failure:phase});
  process.exitCode = 1;
} finally {
  if (app && app.exitCode === null && !app.signalCode) app.kill('SIGKILL');
  for (const fd of files) closeSync(fd);
  process.disconnect();
}
