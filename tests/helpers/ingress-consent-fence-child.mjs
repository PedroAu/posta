// One closed, synthetic ingress attempt. No listener, credentials or ACK path.
import assert from 'node:assert/strict';
import {realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname} from 'node:path';
import {registerNotice} from './ingress-consent-supervisor.mjs';
import {createExperimentalCooperativeGlobalLock} from '../../server/intake/cooperative-global-lock.mjs';
import {openIngress,submitEvent} from './ingress-consent-fence-fixture.mjs';

const [mode,kind,serialized] = process.argv.slice(2);
assert.equal(process.env.NODE_ENV,'test');
const existing = JSON.parse(serialized);
const directory = realpathSync(existing.dir);
assert.equal(directory,existing.dir);
assert.equal(dirname(directory),realpathSync(tmpdir()));
assert.match(basename(directory),/^posta-async-coordinator-[a-zA-Z0-9]+$/);

// A pending admission can only veto. Commit it before entering the receiver.
// This independent fixture ledger never grants admission or clears a barrier.
registerNotice(existing);
const lock = createExperimentalCooperativeGlobalLock({directory});
if (mode === 'busy') {
  let entered = false;
  await assert.rejects(lock.withGlobalLock(() => { entered = true; }),/em uso/);
  assert.equal(entered,false);
} else {
  assert.equal(mode,'crash');
  await lock.withGlobalLock(async capability => {
    // Borrow the already-held capability for this one operation only.
    const f = openIngress(existing,fn => fn(capability),{
      authorityFactory(_genesis,authority) {
        return {...authority,async confirm(request) {
          if (request.operationType !== 'intent') return authority.confirm(request);
          capability.assertHeld();
          process.kill(process.pid,'SIGKILL');
          throw Error('unreachable');
        }};
      },
    });
    await submitEvent(f,kind);
    assert.fail('ingress returned before crash');
  });
}
