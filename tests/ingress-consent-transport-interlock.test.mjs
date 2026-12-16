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
const profiles = ['before','after','stopped','queued','disconnected'];
const contained = Object.fromEntries(profiles.map(mode => ['contained-'+mode,'contained Unix sender / '+cases[mode].replace('sendmsg','send')]));
const tls = Object.fromEntries(profiles.map(mode => ['tls-'+mode,'SDK / local TLS record / '+cases[mode].replace('sendmsg','send')]));
const setupFailures = {
  'socket-stderr':'refuse a socket hidden in stderr before creating the endpoint',
  'failed-seal':'simulated final filter failure aborts without challenge or packet',
};
for (const [scenario,label] of Object.entries({...cases,...contained,...tls,...setupFailures})) {
  const mode = scenario.replace(/^(?:contained|tls)-/, '');
  test('consent / sender interlock / '+label,{skip:process.platform !== 'linux'},async t => {
    const dir = mkdtempSync(join(tmpdir(),'posta-sender-interlock-'));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const root = initializeSupervisor({dir});
    const secure = Object.hasOwn(tls,scenario);
    const id = randomUUID();
    const input = secure ? await (await import('./helpers/owner-ses-synthetic-request.mjs')).prepareSyntheticSesRequest(id) : undefined;
    assert.equal(supervisorAllows(root),true);
    const run = spawnSync('/usr/bin/python3',['-I','-B',fixture,'run',scenario,root.generation,id],{
      input,cwd:dir,encoding:'utf8',timeout:25000,env:{NODE_ENV:'test'},
    });
    assert.ifError(run.error);
    assert.equal(run.status,0,run.stderr);
    const unknown = mode === 'stopped' || mode === 'leaked';
    assert.deepEqual(JSON.parse(run.stdout),Object.hasOwn(setupFailures,mode) ? [root.generation,null,'idle',0,true] : [
      root.generation,id,mode === 'after'?'started':'armed',Number(!unknown && !Object.hasOwn(refusals,mode)),unknown,
    ]);
    assert.equal(supervisorAllows(root),false);
  });
}

test('consent / an empty Unix packet cannot conceal a queued write as EOF',{skip:process.platform !== 'linux'},() => {
  const run = spawnSync('/usr/bin/python3',['-I','-B',fixture,'check-drain'],{
    encoding:'utf8',timeout:5000,env:{NODE_ENV:'test'},
  });
  assert.ifError(run.error);
  assert.equal(run.status,0,run.stderr);
});
