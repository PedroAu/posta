import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createExperimentalCooperativeGlobalLock } from '../server/intake/cooperative-global-lock.mjs';

const moduleUrl = new URL('../server/intake/cooperative-global-lock.mjs', import.meta.url).href;
function probe(directory) {
  const source = `import { createExperimentalCooperativeGlobalLock } from ${JSON.stringify(moduleUrl)};
    const lock = createExperimentalCooperativeGlobalLock({ directory: process.argv[1] });
    try { await lock.withGlobalLock(async guard => guard.assertHeld()); process.exitCode = 0; }
    catch { process.exitCode = 2; } finally { await lock.close(); }`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source, directory], { env: { ...process.env, NODE_ENV: 'test' }, timeout: 10000 });
  if (result.error || ![0, 2].includes(result.status)) throw new Error('probe unavailable');
  return result.status;
}

test('cooperative global lock remains held through asynchronous work and close', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'posta-global-lock-'));
  const lock = createExperimentalCooperativeGlobalLock({ directory });
  let releaseWork, guard;
  try {
    const work = lock.withGlobalLock(async capability => {
      guard = capability;
      await new Promise(resolve => { releaseWork = resolve; });
      return 'settled';
    });
    assert.equal(guard.assertHeld(), true);
    assert.equal(probe(directory), 2);
    await assert.rejects(lock.withGlobalLock(async () => {}), /unavailable/);
    let closed = false;
    const closing = lock.close().then(() => { closed = true; });
    assert.throws(() => guard.assertHeld(), /unavailable/);
    assert.equal(closed, false);
    assert.equal(probe(directory), 2);
    releaseWork();
    await assert.rejects(work, /unavailable/);
    await closing;
    assert.equal(probe(directory), 0);
    assert.throws(() => guard.assertHeld(), /unavailable/);
    await assert.rejects(lock.withGlobalLock(async () => {}), /unavailable/);
  } finally { releaseWork?.(); await lock.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('observed replacement invalidates the capability even if the old inode is restored', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'posta-global-lock-'));
  const lock = createExperimentalCooperativeGlobalLock({ directory });
  try {
    await assert.rejects(lock.withGlobalLock(async guard => {
      const path = join(directory, 'posta-maintenance.lock');
      const oldPath = join(directory, 'previous.lock');
      assert.equal(guard.assertHeld(), true);
      renameSync(path, oldPath);
      assert.throws(() => guard.assertHeld(), /indisponível/);
      renameSync(oldPath, path);
      assert.throws(() => guard.assertHeld(), /indisponível/);
    }), /indisponível/);
    assert.equal(probe(directory), 0);
    await assert.rejects(lock.withGlobalLock(async () => {}), /unavailable/);
  } finally { await lock.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('callback failure releases the lock and production rejects the candidate', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'posta-global-lock-'));
  const lock = createExperimentalCooperativeGlobalLock({ directory });
  try {
    await assert.rejects(lock.withGlobalLock(async () => { throw new Error('fixture'); }), /fixture/);
    assert.equal(probe(directory), 0);
    await assert.rejects(lock.withGlobalLock(async () => {}), /unavailable/);
    const previous = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      assert.throws(() => createExperimentalCooperativeGlobalLock({ directory }), /unavailable/);
      await assert.rejects(lock.withGlobalLock(async () => {}), /unavailable/);
    } finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
  } finally { await lock.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('failed acquisition before work can be retried after contention ends', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'posta-global-lock-'));
  const first = createExperimentalCooperativeGlobalLock({ directory });
  const second = createExperimentalCooperativeGlobalLock({ directory });
  try {
    await first.withGlobalLock(async () => {
      await assert.rejects(second.withGlobalLock(async () => {}), /em uso/);
    });
    assert.equal(await second.withGlobalLock(async guard => guard.assertHeld()), true);
  } finally { await first.close(); await second.close(); rmSync(directory, { recursive: true, force: true }); }
});
