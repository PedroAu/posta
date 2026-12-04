import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createMainV3Fixture, createMainV3Supervisor, createMainV3Diagnostics } from './helpers/operational-main-v3-fixture.mjs';
import { executeOperationalScheduleTick } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { runOperationalDomainRequests } from '../server/intake/operational-domain-coordinator.mjs';
import { requestOperationalDomainOperation } from '../server/intake/operational-domain-channel.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';
import { closeProviderDiagnosticsChannel } from '../server/intake/operational-provider-diagnostics-channel.mjs';
import { domainChannelPair } from './helpers/domain-channel-pair.mjs';

test('data review: selected FD7 target0018 matches original SQL after publication', { skip: process.platform !== 'linux' }, async () => {
  const f = await createMainV3Fixture({ staging: true, compact: true, runtimeStatus: true,
    reviewedBatchSchema: true, queueControls: true, revisionIdentity: true, contacts: 1 });
  let context, session, diagnostics, pair, loop;
  try {
    context = await f.load();
    session = createMainV3Supervisor(context, 'normal', true);
    diagnostics = createMainV3Diagnostics(context);
    for (const step of ['compact-start', 'compact-page', 'compact-activate', 'initial', 'publish']) {
      const result = await executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config);
      assert.equal(result.value.step, step);
    }
    closeProviderDiagnosticsChannel(diagnostics.channel);
    diagnostics = undefined;

    const db = new DatabaseSync(f.mainPath, { readOnly: true });
    let token, expected;
    try {
      const row = db.prepare("SELECT token FROM jobs WHERE mode IN ('smtp','ses','ses-test') LIMIT 1").get();
      assert.equal(typeof row?.token, 'string');
      token = row.token;
      const rows = db.prepare("SELECT id,tenant,token FROM posta_visible_jobs WHERE token=? AND mode IN ('smtp','ses','ses-test') LIMIT 2").all(token);
      assert.equal(rows.length, 1, 'SQL oracle has exactly one visible row');
      assert.equal(rows[0].token, token);
      expected = { found: rows[0].tenant === 'tenant' };
      assert.equal(expected.found, true);
    } finally { db.close(); }

    pair = domainChannelPair();
    loop = runOperationalDomainRequests(pair.coordinator, context, session).catch(() => {});
    const reservesBeforeLookup = f.calls.filter(method => method === 'reserve').length;
    const observationsBeforeLookup = f.calls.filter(method => method === 'observeHead').length;
    const observed = await requestOperationalDomainOperation(pair.application, {
      operation: 'intake.unsubscribe.inspect', operationId: randomUUID(), session: '', payload: { token },
    });
    assert.deepEqual(observed, { status: 200, result: expected });
    assert.equal(f.calls.filter(method => method === 'reserve').length, reservesBeforeLookup);
    assert.equal(f.calls.filter(method => method === 'observeHead').length, observationsBeforeLookup + 1);
    assert.equal(JSON.stringify(observed).includes(token), false);
  } finally {
    pair?.close(); if (loop) await loop;
    if (diagnostics) closeProviderDiagnosticsChannel(diagnostics.channel);
    if (session) closeOperationalSupervisorSession(session);
    context?.close(); await f.close();
  }
});
