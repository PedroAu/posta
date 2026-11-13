// Synthetic Linux-only demonstration. This is not a fence and never opens
// production data. A separate process swaps paths at deterministic barriers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

if (process.platform !== 'linux') throw new Error('Linux fixture only');
const dir = mkdtempSync(join(tmpdir(), 'posta-sqlite-swap-'));
const path = join(dir, 'main.sqlite'), saved = join(dir, 'saved.sqlite'), other = join(dir, 'other.sqlite');
const rename = (from, to) => execFileSync('python3', ['-c', 'import os,sys;os.rename(sys.argv[1],sys.argv[2])', from, to]);
function fixture(file, value) {
  const db = new DatabaseSync(file);
  try { db.exec('CREATE TABLE fixture (marker TEXT NOT NULL)'); db.prepare('INSERT INTO fixture VALUES (?)').run(value); }
  finally { db.close(); }
}
let connection, fd;
try {
  fixture(path, 'original'); fixture(other, 'replacement');
  const initial = statSync(path);
  rename(path, saved); rename(other, path);
  connection = new DatabaseSync(`${pathToFileURL(path).href}?mode=rw`);
  rename(path, other); rename(saved, path);
  const restored = statSync(path);
  const marker = connection.prepare('SELECT marker FROM fixture').get().marker;
  const version = connection.prepare('SELECT sqlite_version() AS version').get().version;
  assert.equal(initial.dev, restored.dev); assert.equal(initial.ino, restored.ino);
  assert.equal(marker, 'replacement');
  connection.close(); connection = undefined;

  // A pinned OS fd still resolves to a pathname inside SQLite's unix VFS.
  fd = openSync(path, 'r');
  rename(path, saved);
  connection = new DatabaseSync(`file:/proc/self/fd/${fd}?mode=rw`);
  const sqlitePath = connection.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file;
  assert.equal(sqlitePath, saved);
  assert.equal(connection.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal');
  connection.exec("INSERT INTO fixture VALUES ('wal-fixture')");
  assert.ok(readdirSync(dir).includes('saved.sqlite-wal'));
  console.log(JSON.stringify({ pathChecksMatchAfterSwap: true, openedReplacement: true, fdCanonicalizedToRenamedPath: true, walUsesRenamedPath: true, node: process.version, sqlite: version, kernel: execFileSync('uname', ['-r'], { encoding: 'utf8' }).trim() }));
} finally {
  connection?.close();
  if (fd !== undefined) closeSync(fd);
  rmSync(dir, { recursive: true, force: true });
}
