import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const originalPrepare = DatabaseSync.prototype.prepare;
await import('./operational-unsubscribe-page129-fd7.test.mjs');

test('page129 FD7 instrumentation restores DatabaseSync.prepare after success and injected 503',
  { skip: process.platform !== 'linux' }, () => {
    assert.equal(DatabaseSync.prototype.prepare, originalPrepare);
    const db = new DatabaseSync(':memory:');
    try { assert.equal(db.prepare('SELECT 1 value').get().value, 1); }
    finally { db.close(); }
  });
