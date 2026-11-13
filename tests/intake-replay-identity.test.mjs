import assert from 'node:assert/strict';
import test from 'node:test';
import { linkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createUnsubscribeReplay } from '../server/intake/replay.mjs';
import { createSnsReplay } from '../server/intake/sns-replay.mjs';

test('both replay factories reject unprovable or identical database identities before any work', () => {
  const directory = mkdtempSync(join(tmpdir(), 'posta-replay-identity-'));
  const single = join(directory, 'single.sqlite');
  const alias = join(directory, 'hardlink.sqlite');
  const seed = new DatabaseSync(single);
  seed.exec('CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES(\'unchanged\')');
  seed.close();
  linkSync(single, alias);
  const cases = [
    [':memory:', ':memory:'],
    ['file:posta_identity_qa?mode=memory&cache=shared', 'file:posta_identity_qa?mode=memory&cache=shared'],
    [single, single],
    [single, alias],
  ];
  try {
    for (const [a, b] of cases) {
      const spoolDb = new DatabaseSync(a);
      const mainDb = new DatabaseSync(b);
      if (a.includes('mode=memory')) {
        spoolDb.exec("CREATE TABLE shared_marker(value TEXT); INSERT INTO shared_marker VALUES('unchanged')");
        assert.equal(mainDb.prepare('SELECT value FROM shared_marker').get().value, 'unchanged');
      }
      let calls = 0;
      const count = () => { calls++; };
      const options = { spoolDb, mainDb, spoolStore: { read: count, verifySnsBinding: count, markUncertain: count }, installationId:'i', tenantId:'t', policyVersion:'p', policy:{ allowCurrent:true, allowHistorical:false }, clock:{ now:count }, verifySns:count, withIdentityLock:count, withAsyncIdentityLock:count, mainTransactionRunner:count, spoolTransactionRunner:count };
      try {
        assert.throws(() => createUnsubscribeReplay(options), /invalid replay configuration/);
        assert.throws(() => createSnsReplay(options), /invalid replay configuration/);
        assert.equal(calls, 0);
        assert.equal(spoolDb.isTransaction, false);
        assert.equal(mainDb.isTransaction, false);
        if (a === single) assert.deepEqual({ ...spoolDb.prepare('SELECT * FROM marker').get() }, { value: 'unchanged' });
        if (a.includes('mode=memory')) assert.equal(mainDb.prepare('SELECT value FROM shared_marker').get().value, 'unchanged');
      } finally { mainDb.close(); spoolDb.close(); }
    }
  } finally { rmSync(directory, { recursive:true, force:true }); }
});
