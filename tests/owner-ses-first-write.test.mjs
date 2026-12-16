import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const harness = fileURLToPath(new URL('./linux/owner_ses_first_write.py', import.meta.url));
const helper = fileURLToPath(new URL('./helpers/owner-ses-first-write-child.mjs', import.meta.url));

for (const scenario of ['complete', 'unconfigured', 'unknown', 'pending', 'veto', 'wrong-head',
  'wrong-attempt', 'bad-proof', 'lost-before-proof', 'lost-after-proof']) {
  test('owner SES SDK first write on the closed local transport: ' + scenario, {
    skip: process.platform !== 'linux',
  }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'posta-owner-first-write-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const run = spawnSync('/usr/bin/python3', ['-I', '-B', harness, process.execPath, helper, scenario], {
      cwd: dir, env: { NODE_ENV: 'test', POSTA_TEST_SLICE: '1',
        AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_CONFIG_FILE: '/dev/null' },
      encoding: 'utf8', timeout: 18000,
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
  });
}
