// Story 0.2.1. Ordered spool and MAIN are files. All identities and authorities
// are synthetic. Recovery has neither a token resolver nor a listening socket.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createExperimentalCooperativeGlobalLock } from '../server/intake/cooperative-global-lock.mjs';
import {
  bindPrivateIntakeSendFence,
  createBoundPrivateAsyncRecovery,
  reconcilePrivateOrderedSpoolCommit,
} from '../server/intake/private-async-spool.mjs';
import { supervisorAllows } from './helpers/ingress-consent-supervisor.mjs';
import { createIngressMainExecutor, fixtureReference } from './helpers/ingress-recovery-main-fixture.mjs';
import { privateIntakeFixture } from './helpers/private-intake-fixture.mjs';

function crashAfterResponse(t, scenario) {
  const dir = mkdtempSync('/tmp/posta-503-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawnSync(
    '/usr/bin/python3',
    [
      '-I',
      '-B',
      '-c',
      `
import os, socket, sys
left, right = socket.socketpair()
for sock, fd in ((left, 32), (right, 33)):
    sock.setblocking(False)
    os.dup2(sock.fileno(), fd, inheritable=True)
os.execv(sys.argv[1], sys.argv[1:])
`,
      process.execPath,
      fileURLToPath(new URL('./helpers/ingress-unsubscribe-503-child.mjs', import.meta.url)),
      scenario,
    ],
    {
      env: { NODE_ENV: 'test', TMPDIR: dir },
      encoding: 'utf8',
      timeout: 30000,
    },
  );
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const { root, posts, status } = JSON.parse(child.stdout);
  assert.equal(dirname(realpathSync(root.dir)), dir);
  assert.equal(posts, 1);
  assert.equal(status, 503);
  return root;
}

function checkMain(db, id) {
  const expected = id ? 1 : 0;
  assert.equal(db.prepare('SELECT status FROM jobs').get().status, id ? 'suppressed' : 'queued');
  assert.equal(db.prepare('SELECT status FROM contacts').get().status, id ? 'unsubscribed' : 'subscribed');
  assert.equal(db.prepare('SELECT current FROM intake_subscription_epochs').get().current, 1 - expected);
  assert.equal(db.prepare('SELECT count(*) n FROM intake_replay_effects').get().n, expected);
  const rows = (sql) =>
    db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  assert.deepEqual(
    rows('SELECT tenant,email FROM suppressions'),
    id ? [{ tenant: 't', email: 'person@example.invalid' }] : [],
  );
  assert.deepEqual(
    rows('SELECT contact,actor,action FROM intake_consent_audit'),
    id ? [{ contact: 'c', actor: 'system.unsubscribe', action: 'revoke' }] : [],
  );
  const digest = createHash('sha256').update(fixtureReference()).digest('hex');
  assert.deepEqual(
    rows('SELECT installation,intent_id,lower(hex(payload_digest)) digest FROM intake_replay_applied'),
    id ? [{ installation: 'i', intent_id: id, digest }] : [],
  );
}

for (const scenario of ['manual', 'one-click', 'unconfirmed', 'contended', 'damaged']) {
  test('503 unsubscribe survives SIGKILL without another POST: ' + scenario, {
    skip: process.platform !== 'linux',
  }, async (t) => {
    const root = crashAfterResponse(t, scenario === 'damaged' ? 'manual' : scenario);
    if (scenario === 'damaged') {
      // Corrupt only the disposable copy after the HTTP client and writer died.
      const copy = new DatabaseSync(join(root.dir, 'spool.sqlite'));
      try {
        const change = copy.prepare('UPDATE intake_spool_intents SET ciphertext=zeroblob(length(ciphertext))');
        assert.equal(change.run().changes, 1);
      } finally {
        copy.close();
      }
    }
    const lock = createExperimentalCooperativeGlobalLock({ directory: root.dir });
    const f = privateIntakeFixture(
      {
        ordered: true,
        withGlobalLock: lock.withGlobalLock,
        resolveToken() {
          assert.fail('unexpected token lookup during recovery');
        },
      },
      root,
    );
    const db = new DatabaseSync(join(root.dir, 'main.sqlite'));
    const spool = new DatabaseSync(f.spoolPath, { readOnly: true });
    const executor = createIngressMainExecutor(db, f, root.mainGenesis);
    function checkNotice() {
      const ledger = new DatabaseSync(join(root.dir, 'notice.sqlite'), { readOnly: true });
      try {
        const row = ledger.prepare('SELECT * FROM veto').get();
        assert.deepEqual(
          { ...row },
          { singleton: 1, generation: root.generation, pending: 1, attempt: null, phase: 'idle' },
        );
        assert.equal(existsSync(join(root.dir, 'unavailable')), false);
      } finally {
        ledger.close();
      }
    }
    try {
      assert.equal(supervisorAllows(root), false);
      checkNotice();
      checkMain(db);
      const intents = () =>
        spool
          .prepare('SELECT id,kind,state FROM intake_spool_intents')
          .all()
          .map((row) => ({ ...row }));
      const id = intents()[0]?.id;
      const missing = scenario === 'contended';
      assert.deepEqual(intents(), missing ? [] : [{ id, kind: 'unsubscribe', state: 'pending' }]);
      const gate = bindPrivateIntakeSendFence(f.spool, f.scope, lock.withGlobalLock);
      if (!missing) {
        await assert.rejects(
          gate.withSendFence(() => assert.fail('pending intent allowed a reservation'), f.scope.tenantId),
          /send fence/,
        );
      }
      if (scenario === 'unconfirmed') {
        const row = f.external
          .prepare("SELECT operation_id FROM log WHERE phase='intent' AND state='PREPARED'")
          .get();
        assert.ok(row?.operation_id);
        assert.deepEqual(await reconcilePrivateOrderedSpoolCommit(f.spoolOptions, lock.withGlobalLock), {
          reconciled: true,
          operationId: row.operation_id,
          clean: false,
          httpAcknowledgementPermitted: false,
        });
        checkMain(db);
      }
      const recovery = createBoundPrivateAsyncRecovery({
        spool: f.spool,
        mainDb: db,
        getMainRunner: () => executor.run,
        policy: { allowCurrent: true, allowHistorical: false },
        verifySns: async () => assert.fail('unexpected SNS'),
        batchSize: 1,
      });
      if (scenario === 'damaged') {
        await assert.rejects(recovery.drain(), /requires reconciliation/);
        assert.equal(recovery.status().poisoned, true);
        assert.equal(recovery.status().httpAcknowledgementPermitted, false);
        assert.deepEqual(intents(), [{ id, kind: 'unsubscribe', state: 'pending' }]);
        checkMain(db);
        assert.equal(supervisorAllows(root), false);
        checkNotice();
        return;
      }
      for (const count of [missing ? 0 : 1, 0]) {
        assert.deepEqual(await recovery.drain(), {
          examined: count,
          applied: count,
          quarantined: 0,
          remaining: false,
          clean: false,
          httpAcknowledgementPermitted: false,
        });
        checkMain(db, id);
        assert.deepEqual(intents(), missing ? [] : [{ id, kind: 'unsubscribe', state: 'applied' }]);
        // Even an empty ordered spool has no proof of source coverage. The
        // independent notice must still block the reservation under the lock.
        const allowed = await gate.withSendFence((capability) => {
          gate.assertActive(capability);
          return supervisorAllows(root);
        }, f.scope.tenantId);
        assert.equal(allowed, false);
        checkNotice();
      }
    } finally {
      await f.close();
      executor.close();
      db.close();
      spool.close();
      await lock.close();
    }
  });
}
