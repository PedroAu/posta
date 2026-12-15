// Test-only synchronous adapter. The lock owner holds the original SQLite
// transaction until a separate process witnesses the sender's Unix packet.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync,lstatSync,readSync,realpathSync,writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {acquireMaintenanceFence} from '../../server/maintenance-fence.mjs';
import {createExperimentalCooperativeGlobalLock} from '../../server/intake/cooperative-global-lock.mjs';
import {initializeSupervisor,observeSyntheticStart,registerNotice,supervisorAllows} from './ingress-consent-supervisor.mjs';

const [directory,mode,controlFd,probeFd] = process.argv.slice(2);
assert.equal(process.env.NODE_ENV,'test');
assert.ok(['notice-first','start-first','sender-loss','owner-before-byte','owner-after-byte','held-before-byte','held-after-byte','held-duplicate','held-early-close','recover','recover-held'].includes(mode));
assert.equal(realpathSync(directory),directory);
assert.equal(dirname(directory),realpathSync(tmpdir()));
assert.match(basename(directory),/^posta-async-coordinator-[a-zA-Z0-9]+$/);
function expect(fd,value) {
  const buffer = Buffer.alloc(128);
  const size = readSync(fd,buffer);
  assert.deepEqual(buffer.subarray(0,size),Buffer.from(value));
}
function signal(fd,value) {
  assert.equal(writeSync(fd,value),Buffer.byteLength(value));
}

const lock = createExperimentalCooperativeGlobalLock({directory});
const lifetimeDir = join(directory,'transport');
function lifetimePin() {
  const file = lstatSync(join(lifetimeDir,'posta-maintenance.lock'),{bigint:true});
  assert.ok(file.isFile() && file.nlink === 1n);
  return file.dev+':'+file.ino;
}

if (mode === 'recover' || mode === 'recover-held') {
  // Private pins retained by the observer before SIGKILL, never derived from
  // a possibly restored catalogue. This process inherits no sender endpoint.
  const {file,generation,id,lifetime} = JSON.parse(controlFd);
  const original = {dir:directory,file,generation};
  const unavailable = join(directory,'unavailable');
  function checkAndRegister(capability) {
    capability.assertHeld();
    assert.equal(supervisorAllows(original),false);
    for (const attempt of [id,randomUUID()]) {
      const calls = [];
      const command = {input:{EmailTags:[{Name:'posta_attempt',Value:attempt}]}};
      const read = () => ({attempts:[{attempt_id:attempt,state:'prepared'}]});
      assert.equal(observeSyntheticStart(original,capability.assertHeld,command,calls,read),false);
      assert.deepEqual(calls,[]);
    }
    // These refusals must precede both the notice and the generation fault.
    assert.equal(existsSync(unavailable),false);
    registerNotice(original);
    const next = {...original,generation:randomUUID()};
    assert.notEqual(next.generation,original.generation);
    assert.equal(supervisorAllows(next),false);
    assert.equal(existsSync(unavailable),true);
    capability.assertHeld();
    return 'registered';
  }
  const outcome = await lock.withGlobalLock(capability => {
    capability.assertHeld();
    if (mode === 'recover') {
      assert.equal(lifetime,undefined);
      assert.equal(existsSync(lifetimeDir),false);
      return checkAndRegister(capability);
    }
    // This global lock can already be held while the old sender still lives.
    // A second, independent open-file description must prove exclusivity.
    assert.equal(lifetimePin(),lifetime);
    let release;
    try { release = acquireMaintenanceFence(lifetimeDir,'exclusive'); }
    catch (error) {
      assert.match(error.message,/em uso/);
      assert.equal(supervisorAllows(original),false);
      assert.equal(existsSync(unavailable),false);
      return 'blocked';
    }
    try {
      release.assertHeld();
      assert.equal(lifetimePin(),lifetime);
      // The sender could close its lifetime FD early. Require independent
      // proof of process exit from the original pidfd held by the launcher.
      const check = spawnSync('/usr/bin/python3',[
        '-I','-B',fileURLToPath(new URL('../linux/run-ingress-consent-transport.py',import.meta.url)),'pidfd',
      ],{stdio:['ignore','pipe','pipe',Number(probeFd)],encoding:'utf8',env:{},timeout:3000});
      assert.ifError(check.error);
      assert.equal(check.status,0,check.stderr);
      if (check.stdout === 'live') return 'blocked-live';
      assert.equal(check.stdout,'exited');
      const result = checkAndRegister(capability);
      release.assertHeld();
      return result;
    } finally { release(); }
  });
  await lock.close();
  signal(1,outcome);
  process.exit(0);
}

const sender = Number(controlFd), probe = Number(probeFd);
const root = initializeSupervisor({dir:directory});
const id = randomUUID();
const prepared = () => ({attempts:[{attempt_id:id,state:'prepared'}]});
const command = {input:{EmailTags:[{Name:'posta_attempt',Value:id}]}};
function notice() {
  // The competing process must commit the notice but fail to enter admission.
  const child = spawnSync(process.execPath,[
    fileURLToPath(new URL('./ingress-consent-fence-child.mjs',import.meta.url)),
    'busy','unsubscribe',JSON.stringify(root),
  ],{env:{NODE_ENV:'test',TMPDIR:tmpdir()},encoding:'utf8',timeout:10000});
  assert.ifError(child.error);
  assert.equal(child.status,0,child.stderr);
}

let closed, released = false;
await assert.rejects(lock.withGlobalLock(async capability => {
  expect(sender,'ready');
  if (mode.startsWith('owner-') || mode.startsWith('held-')) {
    signal(probe,JSON.stringify({file:root.file,generation:root.generation,id,
      ...mode.startsWith('held-') && {lifetime:lifetimePin()}}));
  }
  assert.equal(supervisorAllows(root),true);
  const observer = {
    push(entry) {
      assert.equal(entry.before.attempts[0].attempt_id,id);
      capability.assertHeld();
      signal(probe,id);
      expect(probe,'checked');
      capability.assertHeld();
      signal(sender,id);
      expect(probe,'observed');
      capability.assertHeld();
    },
  };
  const started = observeSyntheticStart(root,capability.assertHeld,command,observer,prepared,
    mode === 'notice-first' ? notice : undefined);
  assert.equal(started,mode !== 'notice-first');
  if (mode === 'owner-after-byte' || mode === 'held-after-byte') {
    if (mode === 'held-after-byte') {
      // Fault injection only: an uncommitted notice must roll back on SIGKILL.
      const db = new DatabaseSync(join(directory,'notice.sqlite'));
      db.exec('PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE');
      assert.equal(db.prepare('UPDATE veto SET pending=1 WHERE pending=0').run().changes,1);
      signal(probe,'uncommitted');
      expect(probe,'unreachable');
      db.close();
      assert.fail('owner survived rollback fault injection');
    }
    signal(probe,'committed');
    expect(probe,'unreachable');
    assert.fail('owner survived fault injection');
  }
  if (started) notice();
  capability.assertHeld();
  closed = lock.close().then(() => { released = true; });
  assert.throws(capability.assertHeld,/global lock unavailable/);
  signal(probe,'draining');
  if (mode !== 'sender-loss') {
    expect(probe,'waiting');
    signal(sender,'stop');
  }
  expect(probe,'exited');
  await Promise.resolve();
  assert.equal(released,false);
}),/global lock unavailable/);
await closed;
assert.ok(released);
const reopened = createExperimentalCooperativeGlobalLock({directory});
await reopened.withGlobalLock(capability => {
  capability.assertHeld();
  assert.equal(supervisorAllows(root),false);
});
await reopened.close();
