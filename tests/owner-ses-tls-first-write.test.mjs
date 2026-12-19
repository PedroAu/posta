// 0.2.1 lote E2. Veto until the first write on a local TLS transport, lab only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createOwnerSesWriterHandoff } from '../server/intake/operational-owner-ses-first-write.mjs';

const harness = fileURLToPath(new URL('./linux/owner_ses_tls_first_write.py', import.meta.url));
const helper = fileURLToPath(new URL('./helpers/owner-ses-tls-writer-child.mjs', import.meta.url));
const written = { outcome: 'written', records: 1, phase: 'started', pending: 1, poisoned: false };
const refused = { outcome: 'refused', records: 0, phase: 'armed', pending: 1, poisoned: false };
const cases = {
  complete: ['one sendmsg after a fresh clear; a later notice is still persisted', written],
  'second-call': ['a second SDK call on the same handler is refused, one record only', written],
  'notice-before': ['notice persisted before the lock vetoes the write', refused],
  'challenge-notice': ['unsubscribe inside the challenge window blocks the send', refused],
  'crash-before': ['writer killed after the clear and before sendmsg: zero packets, uncertain',
    { outcome: 'unknown', records: 0, phase: 'uncertain', pending: 0, poisoned: true }],
  'crash-after': ['writer killed after the first packet: one record, uncertain, no retry',
    { outcome: 'unknown', records: 1, phase: 'uncertain', pending: 0, poisoned: true }],
  'lost-control': ['coordinator lost after the clear: the writer aborts before sendmsg',
    { outcome: 'unknown', records: 0, phase: 'uncertain', pending: 0, poisoned: true }],
  'double-frame': ['a second handoff frame is refused before the lock',
    { outcome: 'none', records: 0, phase: 'armed', pending: 0, poisoned: false }],
};

for (const [scenario, [label, expected]] of Object.entries(cases)) {
  test('owner SES TLS first write / ' + label, { skip: process.platform !== 'linux' }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'posta-owner-tls-write-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const run = spawnSync('/usr/bin/python3', ['-I', '-B', harness, 'run', scenario, process.execPath, helper], {
      cwd: dir, encoding: 'utf8', timeout: 40000,
      env: { NODE_ENV: 'test', POSTA_TEST_SLICE: '1', PATH: '/usr/bin:/bin',
        AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_CONFIG_FILE: '/dev/null' },
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { scenario, ...expected });
  });
}

test('owner SES writer handoff is refused outside the lab fixture', () => {
  const saved = process.env.POSTA_TEST_SLICE;
  delete process.env.POSTA_TEST_SLICE;
  try {
    assert.throws(() => createOwnerSesWriterHandoff({ handoffFd: 3, assertFence: () => true }), /first write unavailable/);
  } finally {
    if (saved !== undefined) process.env.POSTA_TEST_SLICE = saved;
  }
});

test('owner SES writer handoff refuses a descriptor that is not a connected seqpacket', () => {
  const saved = [process.env.NODE_ENV, process.env.POSTA_TEST_SLICE];
  process.env.NODE_ENV = 'test';
  process.env.POSTA_TEST_SLICE = '1';
  try {
    for (const handoffFd of [0, 1, 2, -1, 3.5]) {
      assert.throws(() => createOwnerSesWriterHandoff({ handoffFd, assertFence: () => true }), /first write unavailable/);
    }
    assert.throws(() => createOwnerSesWriterHandoff({ handoffFd: 1, assertFence: undefined }), /first write unavailable/);
  } finally {
    for (const [key, value] of [['NODE_ENV', saved[0]], ['POSTA_TEST_SLICE', saved[1]]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
