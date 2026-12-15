// AC4–6. Linux-only process boundary. No production credentials or sockets.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const launcher = fileURLToPath(new URL('./linux/run-ingress-consent-transport.py',import.meta.url));
for (const mode of ['notice-first','start-first','sender-loss','owner-before-byte','owner-after-byte','held-before-byte','held-after-byte','held-duplicate','held-early-close']) {
  const risk = mode === 'owner-before-byte' ? ' reproduces late packet after committed notice'
    : mode === 'owner-after-byte' ? ' reproduces lock takeover before exit' : '';
  test('consent fence at Unix transport and drain / '+mode+risk,{skip:process.platform !== 'linux'},t => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()),'posta-async-coordinator-'));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const result = spawnSync('/usr/bin/python3',['-I','-B',launcher,process.execPath,dir,mode],{
      env:{NODE_ENV:'test',TMPDIR:tmpdir()},encoding:'utf8',timeout:30000,
    });
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr);
    const started = ['start-first','sender-loss','owner-after-byte','held-after-byte'].includes(mode);
    assert.deepEqual(JSON.parse(result.stdout),{
      mode,packets:Number(started || mode === 'owner-before-byte'),phase:started?'started':'armed',pending:1,drained:true,
      ...(mode.startsWith('owner-') && {lockReacquiredBeforeDrain:true,latePacket:mode === 'owner-before-byte'}),
      ...(mode.startsWith('held-') && {blockedBeforeDrain:true,duplicateBlocked:mode === 'held-duplicate',earlyCloseBlocked:mode === 'held-early-close'}),
      senderUidSeparated:process.getuid() === 0,
    });
  });
}
