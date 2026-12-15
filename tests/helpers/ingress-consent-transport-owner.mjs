// Story 0.2.1 AC4–6. Only this process can write the synthetic packet in
// the nominal topology. FD 0 is the test rendezvous, FD 1 the Unix endpoint.
import assert from 'node:assert/strict';
import {fstatSync, readSync, realpathSync, writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname} from 'node:path';
import {createExperimentalCooperativeGlobalLock} from '../../server/intake/cooperative-global-lock.mjs';
import {initializeSupervisor, observeSyntheticStart, supervisorAllows} from './ingress-consent-supervisor.mjs';

const [directory,id] = process.argv.slice(2);
assert.equal(process.env.NODE_ENV,'test');
assert.equal(realpathSync(directory),directory);
assert.equal(dirname(directory),realpathSync(tmpdir()));
assert.match(basename(directory),/^posta-async-coordinator-[a-zA-Z0-9]+$/);
assert.match(id,/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
assert.ok(fstatSync(0).isSocket() && fstatSync(1).isSocket());
assert.notEqual(fstatSync(0).ino,fstatSync(1).ino);

function rendezvous(point) {
  assert.equal(writeSync(0,point),Buffer.byteLength(point));
  const reply = Buffer.alloc(32);
  assert.deepEqual(reply.subarray(0,readSync(0,reply)),Buffer.from('continue'));
}

const root = initializeSupervisor({dir:directory});
const lock = createExperimentalCooperativeGlobalLock({directory});
await lock.withGlobalLock(({assertHeld}) => {
  const read = () => ({attempts:[{attempt_id:id,state:'prepared'}]});
  const command = {input:{EmailTags:[{Name:'posta_attempt',Value:id}]}};
  const transport = {
    push(entry) {
      assert.equal(entry.before.attempts[0].attempt_id,id);
      rendezvous('before');
      assertHeld();
      assert.equal(writeSync(1,id),Buffer.byteLength(id));
      rendezvous('after');
      assertHeld();
    },
  };
  const started = observeSyntheticStart(root,assertHeld,command,transport,read,
    () => rendezvous(JSON.stringify({...root,id})));
  if (started) {
    rendezvous('committed');
    assert.fail('owner survived crash injection');
  }
  assert.equal(supervisorAllows(root),false);
  assertHeld();
});
await lock.close();
