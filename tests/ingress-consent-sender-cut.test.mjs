// Story 0.2.1 AC4–6. Isolated kernel socketpairs, never a provider.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const runner = fileURLToPath(new URL('./linux/run-ingress-consent-sender-cut.py',import.meta.url));
const controls = ['lost-custody','wrong-end','wrong-cookie','wrong-generation'];
for (const mode of ['before','after','started','lost-proof','queued',...controls]) {
  const late = controls.includes(mode);
  const label = late ? 'counterexample / late write / ' : '';
  test('consent / sender shutdown before notice / '+label+mode,{skip:process.platform !== 'linux'},t => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()),'posta-async-coordinator-'));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const result = spawnSync('/usr/bin/python3',['-I','-B',runner,process.execPath,dir,mode],{
      env:{NODE_ENV:'test',TMPDIR:tmpdir()},encoding:'utf8',timeout:30000,
    });
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),{
      case:mode,phase:mode === 'started'?'started':'armed',pending:1,ordered:!late,
      earlier:Number(['after','started','queued'].includes(mode)),
      receivedAfter:Number(late || mode === 'queued'),writtenAfter:Number(late),reverseAlive:true,
    });
  });
}
