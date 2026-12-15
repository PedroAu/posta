// Synthetic FD6 client only. The four role channels remain passive.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readSync, writeSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {parseClosedSpoolMode} from './server/intake/operational-supervisor-spool-closed-v5.mjs';

const env = process.env;
const initial = parseClosedSpoolMode(Buffer.from(env.LAUNCHER_FRAME, 'ascii'), 'launcher', env.REQUEST_ID);
assert.equal(initial.mode, 'recovery');
assert.equal(initial.identity.coordinatorInvocationId, env.INVOCATION_ID);
assert.equal(initial.identity.releaseSha256, env.MANIFEST);
const request = {
  op: 'mode', phase: 'runtime', protocol: 'POSTA_SUPERVISOR_OPERATION_SCOPE_V1',
  requestId: randomBytes(16).toString('hex'),
};
const frame = Buffer.from(JSON.stringify(request)+'\n', 'ascii');
assert.equal(writeSync(6, frame), frame.length);
const deadline = performance.now()+12000;
for (;;) {
  try {
    assert.equal(readSync(6, Buffer.alloc(4097)), 0);
    break;
  } catch (error) {
    if (error.code !== 'EAGAIN' || performance.now() >= deadline) throw error;
    await delay(10);
  }
}
