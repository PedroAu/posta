import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { prepareExperimentalGenerationCopies } from '../server/intake/generation-copy-candidate.mjs';

test('generation copies preserve WAL data and an independent archive without changing the source', async () => {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), 'posta-generation-test-'));
  const db = new DatabaseSync(join(parent, 'source.sqlite'));
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE events (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO events VALUES (1,\'synthetic\')');
    const result = await prepareExperimentalGenerationCopies({ sourceDb: db, parentDirectory: parent, assertFence: () => true });
    assert.equal(result.clean, false);
    assert.equal(result.ack, false);
    assert.deepEqual(readFileSync(result.archivePath), readFileSync(result.stagedPath));
    assert.equal(statSync(result.directory).mode & 0o077, 0);
    assert.equal(statSync(result.archivePath).mode & 0o077, 0);
    const archive = new DatabaseSync(result.archivePath, { readOnly: true });
    const staged = new DatabaseSync(result.stagedPath);
    try {
      assert.equal(archive.prepare('SELECT value FROM events').get().value, 'synthetic');
      staged.exec("UPDATE events SET value='changed only in staging'");
      assert.equal(archive.prepare('SELECT value FROM events').get().value, 'synthetic');
      assert.equal(db.prepare('SELECT value FROM events').get().value, 'synthetic');
    } finally { archive.close(); staged.close(); }
  } finally { db.close(); rmSync(parent, { recursive: true, force: true }); }
});

test('missing fence and production mode fail closed without altering the source', async () => {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), 'posta-generation-test-'));
  const db = new DatabaseSync(join(parent, 'source.sqlite'));
  const environment = process.env.NODE_ENV;
  try {
    db.exec('CREATE TABLE x (id INTEGER); INSERT INTO x VALUES (1)');
    await assert.rejects(prepareExperimentalGenerationCopies({ sourceDb: db, parentDirectory: parent, assertFence: () => false }), /unavailable/);
    assert.equal(db.prepare('SELECT id FROM x').get().id, 1);
    process.env.NODE_ENV = 'production';
    await assert.rejects(prepareExperimentalGenerationCopies({ sourceDb: db, parentDirectory: parent, assertFence: () => true }), /unavailable/);
  } finally {
    if (environment === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = environment;
    db.close(); rmSync(parent, { recursive: true, force: true });
  }
});

test('loss of the caller guard after backup leaves a private partial copy and does not modify source', async () => {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), 'posta-generation-test-'));
  const db = new DatabaseSync(join(parent, 'source.sqlite'));
  let calls = 0, partial;
  try {
    db.exec('CREATE TABLE x (id INTEGER); INSERT INTO x VALUES (7)');
    await assert.rejects(prepareExperimentalGenerationCopies({ sourceDb: db, parentDirectory: parent, assertFence: () => ++calls === 1 }), error => {
      partial = error.stagingDirectory;
      return error.message === 'generation copy unavailable' && typeof partial === 'string';
    });
    assert.equal(statSync(partial).mode & 0o077, 0);
    assert.equal(db.prepare('SELECT id FROM x').get().id, 7);
  } finally { db.close(); rmSync(parent, { recursive: true, force: true }); }
});
