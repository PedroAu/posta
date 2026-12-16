// Story 0.2.1. Ordered spool and MAIN are files. All identities and authorities
// are synthetic. Recovery receives no bearer or listening socket.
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
  const { root, posts, statuses, evidencePin, noticePin, previousProof, gap, failedNotice } = JSON.parse(child.stdout);
  const paired = ['evidence-pair', 'evidence-busy', 'evidence-serial-dispatch', 'evidence-overflow', 'evidence-disconnect', 'evidence-marker-failure'].includes(scenario);
  const modes = paired ? ['manual', 'one-click']
    : [scenario.endsWith('one-click') ? 'one-click' : 'manual'];
  assert.equal(dirname(realpathSync(root.dir)), dir);
  const overflow = scenario === 'evidence-overflow';
  const disconnect = scenario === 'evidence-disconnect';
  assert.equal(posts, modes.length + Number(overflow));
  assert.deepEqual(statuses, overflow ? [503, 503, 503] : disconnect ? [503, null] : modes.map(() => 503));
  assert.equal(gap, overflow ? 'capacity' : disconnect ? 'disconnect' : undefined);
  for (const pin of [evidencePin, noticePin]) {
    if (scenario.startsWith('evidence-')) assert.match(pin, /^[a-f0-9]{64}$/);
    else assert.equal(pin, undefined);
  }
  return { root, evidencePin, noticePin, modes, previousProof, failedNotice };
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

function checkNotice(root, gap = false) {
  const ledger = new DatabaseSync(join(root.dir, 'notice.sqlite'), { readOnly: true });
  try {
    const row = ledger.prepare('SELECT * FROM veto').get();
    assert.deepEqual(
      { ...row },
      { singleton: 1, generation: root.generation, pending: 1, attempt: null, phase: 'idle' },
    );
    assert.equal(existsSync(join(root.dir, 'unavailable')), gap);
  } finally {
    ledger.close();
  }
}

for (const scenario of ['manual', 'one-click', 'unconfirmed', 'contended', 'damaged']) {
  test('503 unsubscribe survives SIGKILL without another POST: ' + scenario, {
    skip: process.platform !== 'linux',
  }, async (t) => {
    const { root } = crashAfterResponse(t, scenario === 'damaged' ? 'manual' : scenario);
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
    try {
      assert.equal(supervisorAllows(root), false);
      checkNotice(root);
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
        checkNotice(root);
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
        checkNotice(root);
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

function reopen(installation, mode) {
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./helpers/ingress-unsubscribe-503-reopen.mjs', import.meta.url)), mode],
    {
      input: JSON.stringify(installation),
      env: { NODE_ENV: 'test' },
      encoding: 'utf8',
      timeout: 30000,
    },
  );
  assert.ifError(child.error);
  if (mode === 'admit') assert.equal(child.signal, 'SIGKILL', child.stderr);
  else assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '');
}

for (const mode of ['manual', 'one-click', 'pair', 'serial-dispatch', 'busy', 'overflow', 'disconnect', 'marker-failure', 'corrupt', 'wrong-pin', 'foreign']) {
  const markerFault = mode === 'marker-failure';
  const queueGap = mode === 'overflow' || mode === 'disconnect';
  const incomplete = queueGap || markerFault || mode === 'busy';
  const name = (incomplete ? 'an incomplete ingress occurrence keeps the veto after SIGKILL: '
    : 'contended 503 recovery from private evidence after SIGKILL: ') + mode;
  test(name, {
    skip: process.platform !== 'linux' || (markerFault && process.getuid() === 0),
  }, (t) => {
    const scenario = ['one-click', 'pair', 'serial-dispatch'].includes(mode) || incomplete ? mode : 'manual';
    const installation = crashAfterResponse(t, 'evidence-' + scenario);
    const { root } = installation;
    if (mode === 'corrupt') {
      const ledger = new DatabaseSync(join(root.dir, 'notice.sqlite'));
      try {
        const change = ledger.prepare('UPDATE evidence_capture SET ciphertext=zeroblob(length(ciphertext))');
        assert.equal(change.run().changes, 1);
      } finally {
        ledger.close();
      }
    }
    const main = new DatabaseSync(join(root.dir, 'main.sqlite'), { readOnly: true });
    const spool = new DatabaseSync(join(root.dir, 'spool.sqlite'), { readOnly: true });
    const authority = new DatabaseSync(join(root.dir, 'authority.sqlite'), { readOnly: true });
    const ledger = new DatabaseSync(join(root.dir, 'notice.sqlite'), { readOnly: true });
    try {
      const intents = () =>
        spool
          .prepare('SELECT id,kind,state FROM intake_spool_intents')
          .all()
          .map((row) => ({ ...row }));
      const receipts = () =>
        spool
          .prepare('SELECT sequence,intent_id FROM intake_candidate_receipt_order')
          .all()
          .map((row) => ({ ...row }));
      const confirmed = () =>
        authority.prepare("SELECT operation_id FROM log WHERE phase='intent' AND state='CONFIRMED'").all();
      checkNotice(root, queueGap);
      checkMain(main);
      assert.deepEqual(intents(), []);
      assert.deepEqual(receipts(), []);
      if (markerFault) {
        assert.deepEqual(installation.failedNotice, {
          sequence: 2, mode: 'one-click', noticeError: 'ERR_SQLITE_ERROR', markerError: 'EACCES',
        });
        const readLedger = () => ledger.prepare(
          'SELECT seq,id,signature,observed_mode,mode,nonce,ciphertext,tag FROM evidence_notice JOIN evidence_capture USING(seq) ORDER BY seq',
        ).all();
        const original = readLedger();
        assert.equal(ledger.prepare('SELECT count(*) n FROM evidence_notice').get().n, 1);
        assert.equal(ledger.prepare('SELECT count(*) n FROM evidence_capture').get().n, 1);
        assert.equal(original[0].signature, installation.noticePin);
        assert.equal(original[0].mode, 'manual');
        // With both writes lost, the local files cannot distinguish this
        // prefix from an installation without the second request.
        reopen(installation, 'read-prefix');
        checkNotice(root);
        reopen(installation, 'restore-veto');
        checkNotice(root, true);
        const { failedNotice, ...local } = installation;
        assert.ok(failedNotice);
        reopen(local, 'corrupt');
        assert.deepEqual(readLedger(), original);
        assert.deepEqual(intents(), []);
        assert.deepEqual(receipts(), []);
        assert.deepEqual(confirmed(), []);
        checkMain(main);
        return;
      }
      if (incomplete) {
        const readLedger = () => ledger.prepare(
          'SELECT seq,id,signature,observed_mode,mode,nonce,ciphertext,tag FROM evidence_notice LEFT JOIN evidence_capture USING(seq) ORDER BY seq',
        ).all();
        const original = readLedger();
        assert.deepEqual(original.map(({ seq, observed_mode, mode }) => ({ seq, observed_mode, mode })), [
          { seq: 1, observed_mode: 'manual', mode: 'manual' },
          { seq: 2, observed_mode: 'one-click', mode: null },
        ]);
        assert.notEqual(original[0].id, original[1].id);
        assert.notEqual(original[0].signature, original[1].signature);
        assert.equal(original[1].signature, installation.noticePin);
        assert.ok(original[0].ciphertext.length > 0);
        reopen(installation, 'corrupt');
        assert.deepEqual(readLedger(), original);
        // The first capture still matches its pin after this rollback.
        // The independently pinned second notice must still prevent recovery.
        const copy = new DatabaseSync(join(root.dir, 'notice.sqlite'));
        try {
          assert.equal(copy.prepare('DELETE FROM evidence_notice WHERE seq=2').run().changes, 1);
        } finally {
          copy.close();
        }
        reopen(installation, 'corrupt');
        if (queueGap) {
          const { previousProof } = installation;
          assert.equal(previousProof.noticePin, original[0].signature);
          assert.equal(previousProof.evidencePin, installation.evidencePin);
          const previous = { ...installation, ...previousProof, modes: ['manual'] };
          reopen(previous, 'corrupt');
        }
        assert.deepEqual(readLedger(), original.slice(0, 1));
        assert.deepEqual(intents(), []);
        assert.deepEqual(receipts(), []);
        assert.deepEqual(confirmed(), []);
        assert.equal(supervisorAllows(root), false);
        checkNotice(root, queueGap);
        checkMain(main);
        return;
      }
      if (mode === 'corrupt' || mode === 'wrong-pin' || mode === 'foreign') {
        if (mode === 'wrong-pin') {
          const pin = installation.evidencePin;
          const changed = (pin.startsWith('0') ? '1' : '0') + pin.slice(1);
          reopen({ ...installation, evidencePin: changed }, 'corrupt');
        } else reopen(installation, mode);
        assert.deepEqual(intents(), []);
        assert.deepEqual(receipts(), []);
        checkMain(main);
        checkNotice(root);
        assert.equal(supervisorAllows(root), false);
        return;
      }
      const occurrences = () => ledger.prepare(
        'SELECT seq,id,signature,observed_mode,mode,nonce,ciphertext,tag FROM evidence_notice JOIN evidence_capture USING(seq) ORDER BY seq',
      ).all();
      const originalOccurrences = occurrences();
      assert.deepEqual(
        originalOccurrences.map(({ seq, observed_mode, mode }) => ({ seq, observed_mode, mode })),
        installation.modes.map((mode, index) => ({ seq: index + 1, observed_mode: mode, mode })),
      );
      if (installation.modes.length === 2) {
        const [manual, oneClick] = originalOccurrences;
        assert.notEqual(manual.id, oneClick.id);
        assert.notEqual(manual.signature, oneClick.signature);
        assert.notDeepEqual(manual.nonce, oneClick.nonce);
        assert.notDeepEqual(manual.ciphertext, oneClick.ciphertext);
      }
      // Die a second time after recording the original intent but before
      // replay. Repeat the same lookup in fresh processes before and after MAIN.
      reopen(installation, 'admit');
      const id = intents()[0]?.id;
      const original = confirmed();
      assert.ok(id && original.length === 1 && original[0].operation_id);
      assert.deepEqual(intents(), [{ id, kind: 'unsubscribe', state: 'pending' }]);
      assert.deepEqual(occurrences(), originalOccurrences);
      checkMain(main);
      checkNotice(root);
      for (const step of ['apply', 'repeat']) {
        reopen(installation, step);
        assert.deepEqual(confirmed(), original);
        assert.deepEqual(occurrences(), originalOccurrences);
        assert.deepEqual(receipts(), [{ sequence: 1, intent_id: id }]);
        assert.deepEqual(intents(), [{ id, kind: 'unsubscribe', state: 'applied' }]);
        checkMain(main, id);
        checkNotice(root);
      }
    } finally {
      ledger.close();
      authority.close();
      spool.close();
      main.close();
    }
  });
}
