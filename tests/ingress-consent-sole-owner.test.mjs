// Story 0.2.1 AC4–6. Linux-only, synthetic, no SDK.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const launcher = fileURLToPath(new URL('./linux/run-ingress-consent-sole-owner.py',import.meta.url));
for (const mode of ['notice-first','before','after','committed','duplicate','loss-before','loss-after','leaked-peer','sealed-before','sealed-after']) {
  const late = mode === 'leaked-peer';
  const lost = late || mode.startsWith('loss-') || mode.startsWith('sealed-');
  const name = late ? 'counterexample / both endpoint copies survive, late packet after notice' : mode;
  test('consent / transaction owner writes Unix packet / '+name,{skip:process.platform !== 'linux'},t => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()),'posta-async-coordinator-'));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const result = spawnSync('/usr/bin/python3',['-I','-B',launcher,process.execPath,dir,mode],{
      env:{NODE_ENV:'test',TMPDIR:tmpdir()},encoding:'utf8',timeout:30000,
    });
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),{
      mode,packets:Number(late || ['after','committed','loss-after','sealed-after'].includes(mode)),late,
      phase:mode === 'committed'?'started':'armed',pending:1,observedEOF:!lost,recoveryKilled:lost,
    });
  });
}
