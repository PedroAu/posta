// Story 0.2.1 AC4–6. Test-only successor. Its only transport operation is
// shutdown of the pinned Unix sender. No receiver access, grant or ACK.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readSync, realpathSync, writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname} from 'node:path';
import {createExperimentalCooperativeGlobalLock} from '../../server/intake/cooperative-global-lock.mjs';
import {observeSyntheticStart, registerNoticeWithSenderCut, supervisorAllows} from './ingress-consent-supervisor.mjs';

const [serialized, binding, descriptor] = process.argv.slice(2);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.platform, 'linux');
const root = JSON.parse(serialized);
const pin = JSON.parse(binding);
assert.equal(realpathSync(root.dir), root.dir);
assert.equal(dirname(root.dir), realpathSync(tmpdir()));
assert.match(basename(root.dir), /^posta-async-coordinator-[a-zA-Z0-9]+$/);
const lock = createExperimentalCooperativeGlobalLock({directory:root.dir});
await lock.withGlobalLock(({assertHeld}) => {
  assert.equal(supervisorAllows(root), false);
  function afterCut(stopped) {
    // Fault injection inside BEGIN IMMEDIATE, before marking the notice.
    writeSync(0, stopped ? 'cut' : 'unknown');
    const reply = Buffer.alloc(32);
    assert.deepEqual(reply.subarray(0, readSync(0,reply)), Buffer.from('commit'));
  }
  const contained = registerNoticeWithSenderCut(root,assertHeld,pin,Number(descriptor),afterCut);
  assertHeld();
  for (const id of [root.id, randomUUID()]) {
    const calls = [];
    const command = {input:{EmailTags:[{Name:'posta_attempt',Value:id}]}};
    const read = () => ({attempts:[{attempt_id:id,state:'prepared'}]});
    assert.equal(observeSyntheticStart(root,assertHeld,command,calls,read),false);
    assert.deepEqual(calls,[]);
  }
  assertHeld();
  writeSync(0, contained ? 'recorded-after-cut' : 'recorded-uncertain');
});
await lock.close();
