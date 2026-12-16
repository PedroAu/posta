// 0.2.1 AC4–6. A real Linux process lock and local packets, synthetic attempt only.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {initializeSupervisor,supervisorAllows} from './helpers/ingress-consent-supervisor.mjs';

const fixture = fileURLToPath(new URL('./linux/ingress_consent_sender_interlock.py',import.meta.url));
const refusals = {
  replaced:'visible arbitration file replacement prevents the first packet',
  disconnected:'coordinator exit after clear aborts before the first packet',
  'wrong-generation':'another generation cannot clear the active attempt',
  'wrong-attempt':'another attempt cannot clear the active generation',
  repeated:'replayed challenge after a lost clear receives a veto',
  'new-nonce':'fresh challenge cannot reopen the same armed attempt',
  'old-response':'sender rejects a clear for a different nonce before writing',
};
const cases = {
  ...refusals,
  before:'confirmed notice prevents first packet',
  after:'sender PID blocks notice across sendmsg and global stays locked through drain',
  queued:'packet received after notice with result lost remains uncertain',
  stopped:'sender lock survives supervisor, recovery and coordinator deaths',
  leaked:'negative control / queued descriptor writes after independent veto and sender death',
};
for (const [mode,label] of Object.entries(cases)) {
  test('consent / sender interlock / '+label,{skip:process.platform !== 'linux'},t => {
    const dir = mkdtempSync(join(tmpdir(),'posta-sender-interlock-'));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const root = initializeSupervisor({dir});
    const id = randomUUID();
    assert.equal(supervisorAllows(root),true);
    const run = spawnSync('/usr/bin/python3',['-I','-B',fixture,'run',mode,root.generation,id],{
      cwd:dir,encoding:'utf8',timeout:25000,env:{NODE_ENV:'test'},
    });
    assert.ifError(run.error);
    assert.equal(run.status,0,run.stderr);
    const unknown = mode === 'stopped' || mode === 'leaked';
    assert.deepEqual(JSON.parse(run.stdout),[
      root.generation,id,mode === 'after'?'started':'armed',Number(!unknown && !Object.hasOwn(refusals,mode)),unknown,
    ]);
    assert.equal(supervisorAllows(root),false);
  });
}
