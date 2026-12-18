// Private lab launcher. Only a digest-pinned coordinator bundle handles FD6/7.
// Local authority and credential setup run outside this process.
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {closeSync,constants,fstatSync,openSync,readFileSync,readSync} from 'node:fs';
import {readOwnerSessionCredentials,__testOnlyReadKeyFilesWithoutDigest} from '../../server/intake/owner-session-credentials.mjs';

const profiles = new Map([
  ['packaged-writer',['login','runOwnerLoginRuntime']],
  ['packaged-v5-writer',['login','runOwnerLoginRuntime']],
  ['packaged-v5-relogin-writer',['login','runOwnerLoginRuntime']],
  ['packaged-v5-refused-writer',['login','runOwnerLoginRuntime']],
  ['packaged-revision',['revision','runOwnerReviewRuntime']],
  ['packaged-v5-revision',['revision','runOwnerReviewRuntime']],
  ['packaged-v5-logout',['logout','runOwnerLogoutRuntime']],
  ['packaged-revoke-read',['revoke','runOwnerInspectionRuntime']],
  ['packaged-coordinator',['inspection','runOwnerInspectionRuntime']],
]);
const [profile,entry] = profiles.get(process.argv[2]);
const v5 = process.argv[2].startsWith('packaged-v5-');
process.argv.splice(1);
process.env.SYSTEMD_EXEC_PID = String(process.pid);
let phase = 'launcher',app;
const files = [];
function open(path,writable = false) {
  const fd = openSync(path,constants.O_NOFOLLOW | (writable ? constants.O_RDWR : constants.O_RDONLY));
  files.push(fd);
  return {path,fd};
}
// Lab launcher credential read: the production reader, with the service uid.
// Any refusal yields empty keys, which the runtime entry then refuses.
function readSessionKeys(options,anchorBytes) {
  const input = {directory:options.directory,expectedUid:process.getuid()};
  try {
    const keys = options.launcherDigest === false ? __testOnlyReadKeyFilesWithoutDigest(input) : readOwnerSessionCredentials({...input,anchorBytes});
    return {...keys,launcher:true};
  } catch { return {issueKey:Buffer.alloc(0),lookupKey:Buffer.alloc(0),launcher:false}; }
}
function send(message) {
  return new Promise((resolve,reject) => process.send(message,error => error ? reject(error) : resolve()));
}
try {
  const [data] = await once(process,'message');
  assert.ok(!Object.hasOwn(data,'backend') && !Object.hasOwn(data,'credentials') && !Object.hasOwn(data,'sessionKeys'));
  assert.equal(Object.hasOwn(data,'v5'),v5);
  const packet = Buffer.alloc(4097);
  const size = readSync(8,packet);
  assert.ok(size > 0 && size < packet.length);
  const handoff = JSON.parse(packet.subarray(0,size));
  const bundle = readFileSync(data.packaged);
  assert.equal(createHash('sha256').update(bundle).digest('hex'),handoff.identity.releaseSha256);
  phase = 'load bundle';
  const runtime = await import('data:text/javascript;base64,'+bundle.toString('base64'));
  const inspect = profile === 'inspection' || profile === 'revoke';
  const sessionKeys = v5 ? readSessionKeys(data.v5,data.target.anchorBytes) : undefined;
  const materials = {
    active:open(data.path,!inspect),target:{...data.target,...open(data.target.path)},
    source:{...data.source,...open(data.source.path)},selection:data.selection,
    provenance:{link:open(data.link),seal:open(data.seal)},
    finalizationBytes:data.finalizationBytes,
    ...(v5 ? {issueKey:sessionKeys.issueKey,lookupKey:sessionKeys.lookupKey} : {authFingerprintKey:data.authFingerprintKey}),
  };
  const clear = () => { for (const key of [sessionKeys?.issueKey,sessionKeys?.lookupKey]) key?.fill(0); };
  if (v5 && data.v5.refuse) {
    // No application, no FD7 byte: the entry refuses before it touches FD6.
    phase = 'refused V5 launch';
    await assert.rejects(runtime[entry](handoff,materials),error =>
      error.status === 503 && error.message === 'Operação indisponível.' && error.cause === undefined);
    clear();
    await send({result:{refused:true,stage:sessionKeys.launcher ? 'runtime' : 'launcher',pid:process.pid,supervisor:process.ppid}});
  } else if (profile === 'revoke') {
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
    // Count the key copies the runtime and its profile zero on the way out.
    let zeroed = 0;
    const fill = Buffer.prototype.fill;
    if (v5) Buffer.prototype.fill = function(...args) {
      if (this.length === 32 && (this.equals(sessionKeys.issueKey) || this.equals(sessionKeys.lookupKey))) zeroed++;
      return fill.apply(this,args);
    };
    let response;
    try {
      [,[response]] = await Promise.all([
        runtime[entry](handoff,materials),
        Promise.race([incoming,exit.then(() => { throw new Error('application exited'); })]),
      ]);
    } finally { Buffer.prototype.fill = fill; }
    // Only the two copies of each key (runtime snapshot and profile) count.
    if (v5) { assert.equal(zeroed,4); clear(); }
    phase = 'close';
    assert.deepEqual(await exit,[0,null]);
    await send({result:{[inspect ? 'response' : 'http']:response,...(v5 ? {zeroed} : {}),pid:process.pid,supervisor:process.ppid}});
  }
} catch {
  await send({failure:phase});
  process.exitCode = 1;
} finally {
  if (app && app.exitCode === null && !app.signalCode) app.kill('SIGKILL');
  for (const fd of files) closeSync(fd);
  process.disconnect();
}
