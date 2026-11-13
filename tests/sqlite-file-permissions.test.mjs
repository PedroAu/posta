import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../server/db.mjs';

const unixOnly = { skip: process.platform === 'win32' };
const mode = (path) => statSync(path).mode & 0o777;

test('new database and SQLite sidecars are private', unixOnly, () => {
  const root = mkdtempSync(join(tmpdir(), 'posta-private-db-'));
  const directory = join(root, 'new');
  const path = join(directory, 'posta.sqlite');
  let store;
  try {
    store = createStore(path);
    assert.equal(mode(directory) & 0o077, 0);
    assert.equal(mode(path) & 0o077, 0);
    for (const suffix of ['-wal', '-shm']) {
      assert.ok(existsSync(path + suffix), `${suffix} exists during the open connection`);
      assert.equal(mode(path + suffix) & 0o077, 0);
    }
  } finally {
    store?.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('opening an existing database preserves its permissions and directory', unixOnly, () => {
  const root = mkdtempSync(join(tmpdir(), 'posta-existing-db-'));
  const path = join(root, 'posta.sqlite');
  let store;
  try {
    store = createStore(path);
    store.db.close();
    store = undefined;
    chmodSync(root, 0o755);
    chmodSync(path, 0o644);
    store = createStore(path);
    assert.equal(mode(root), 0o755);
    assert.equal(mode(path), 0o644);
  } finally {
    store?.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
