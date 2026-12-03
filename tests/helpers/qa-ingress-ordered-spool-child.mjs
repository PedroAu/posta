import assert from 'node:assert/strict';
import { writeSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { privateIntakeFixture } from './private-intake-fixture.mjs';
import { syntheticSnsSignature } from './synthetic-sns-signature.mjs';
import { createSnsNotificationVerifier, verifySnsNotificationBody, closeSnsNotificationVerifier } from '../../server/intake/sns-notification-verifier.mjs';
import { createDurableSnsIngress } from '../../server/intake/durable-sns-ingress.mjs';
import { claimPrivateConfirmedIntakePersistence, consumePrivateConfirmedIntakePersistence } from '../../server/intake/private-async-spool.mjs';
import { createOperationalIngressStagingFixture, submitOperationalIngressStaging, readOperationalIngressStaging, takeOperationalIngressStagedBody, finishOperationalIngressStagingClosed, closeOperationalIngressChannel } from '../../server/intake/operational-ingress-staging-channel.mjs';

if (process.env.NODE_ENV !== 'test' || process.platform !== 'linux') throw new Error('Local test only');
const mode = process.argv[2], signature = syntheticSnsSignature();
const verifier = createSnsNotificationVerifier({ ...signature, fetchCertificate: async () => new Response(signature.certificate) });
const verifySns = async envelope => { const result = await verifySnsNotificationBody(verifier, Buffer.from(JSON.stringify(envelope))); result.evidence.fill(0); };
let f = privateIntakeFixture({ ordered: true, verifySns });
const directory = dirname(f.spoolPath), genesis = f.genesis;
const coordinator = createOperationalIngressStagingFixture(32, 'coordinator'), receiver = createOperationalIngressStagingFixture(33, 'receiver');
const inspect = () => {
  const db = new DatabaseSync(f.spoolPath, { readOnly: true });
  try { return {
    intents: db.prepare('SELECT id,kind,state,hex(nonce) nonce,hex(ciphertext) ciphertext FROM intake_spool_intents ORDER BY id').all().map(row => ({ ...row })),
    order: db.prepare('SELECT sequence,intent_id FROM intake_candidate_receipt_order ORDER BY sequence').all().map(row => ({ ...row })),
    conflicts: db.prepare('SELECT count(*) n FROM intake_spool_conflicts').get().n,
  }; } finally { db.close(); }
};
const exchange = async (kind, body) => {
  const accepting = (async () => {
    const stage = await readOperationalIngressStaging(coordinator), value = takeOperationalIngressStagedBody(coordinator, stage);
    try {
      if (value.kind === 'sns') {
        const ingress = createDurableSnsIngress({ coordinator: f.coordinator });
        try { return { outcome: await ingress.submitBody(value.body) }; } finally { ingress.close(); }
      }
      const token = new TextDecoder('utf-8', { fatal: true }).decode(value.body);
      const result = await f.coordinator.submitUnsubscribe(token);
      return { outcome: consumePrivateConfirmedIntakePersistence(claimPrivateConfirmedIntakePersistence(f.coordinator, result), f.coordinator, 'unsubscribe') };
    } catch (error) { return { error }; }
    finally { await finishOperationalIngressStagingClosed(coordinator, stage); }
  })();
  const [result, response] = await Promise.all([accepting, submitOperationalIngressStaging(receiver, kind, body)]);
  assert.deepEqual(response, { staged: true, httpStatus: 503, ack: false, deletePermitted: false, send: false });
  if (result.outcome) { assert.equal(result.outcome.persistenceConfirmed, true); assert.equal(result.outcome.httpAcknowledgementPermitted, false); }
  return result;
};
try {
  if (mode === 'invalid') {
    const badSignature = { ...signature.envelope(), Message: 'changed without signing' };
    for (const [kind, body] of [['unsubscribe', Buffer.from([255])], ['sns', Buffer.from('{')], ['sns', Buffer.from(JSON.stringify(badSignature))]]) {
      assert.ok((await exchange(kind, body)).error);
      assert.deepEqual(inspect(), { intents: [], order: [], conflicts: 0 });
      assert.equal(f.external.prepare('SELECT count(*) n FROM log').get().n, 0);
    }
    assert.equal((await exchange('unsubscribe', Buffer.from('fixture-secret-token'))).outcome.status, 'persisted');
    assert.equal(inspect().order.length, 1);
  } else if (mode === 'reopen') {
    const token = Buffer.from('fixture-secret-token'), sns = Buffer.from(JSON.stringify(signature.envelope()));
    assert.equal((await exchange('unsubscribe', token)).outcome.status, 'persisted');
    assert.equal((await exchange('sns', sns)).outcome.status, 'persisted');
    const before = inspect(); assert.deepEqual(before.order.map(row => row.sequence), [1, 2]);
    assert.equal(before.intents.length, 2);
    await f.coordinator.close(); f.external.close();
    f = privateIntakeFixture({ ordered: true, verifySns }, { dir: directory, genesis });
    assert.equal((await exchange('unsubscribe', token)).outcome.status, 'duplicate');
    assert.equal((await exchange('sns', sns)).outcome.status, 'duplicate');
    assert.deepEqual(inspect(), before);
  } else if (mode === 'conflict') {
    assert.equal((await exchange('sns', Buffer.from(JSON.stringify(signature.envelope('2', '{"version":1}'))))).outcome.status, 'persisted');
    assert.ok((await exchange('sns', Buffer.from(JSON.stringify(signature.envelope('2', '{"version":2}'))))).error);
    const state = inspect(); assert.equal(state.conflicts, 1); assert.equal(state.intents.length, 1);
    assert.equal(state.intents[0].state, 'quarantine'); assert.equal(state.order.length, 1);
  } else if (mode === 'uncertain') {
    f.fail('intent');
    assert.ok((await exchange('unsubscribe', Buffer.from('fixture-secret-token'))).error);
    const state = inspect(), remote = f.external.prepare('SELECT * FROM state').get();
    assert.equal(state.intents.length, 1); assert.equal(state.intents[0].state, 'pending'); assert.equal(state.order.length, 1);
    assert.equal(remote.state, 'PREPARED');
    assert.equal(f.external.prepare('SELECT phase,state FROM log WHERE operation_id=?').get(remote.operation_id).phase, 'intent');
    const logCount = f.external.prepare('SELECT count(*) n FROM log').get().n;
    assert.ok((await exchange('unsubscribe', Buffer.from('fixture-secret-token'))).error);
    assert.deepEqual(inspect(), state); assert.equal(f.external.prepare('SELECT count(*) n FROM log').get().n, logCount);
  } else if (mode === 'partial') {
    const pending = readOperationalIngressStaging(coordinator);
    writeSync(33, Buffer.from('{"protocol":')); closeOperationalIngressChannel(receiver);
    await assert.rejects(pending);
    assert.deepEqual(inspect(), { intents: [], order: [], conflicts: 0 });
    assert.equal(f.external.prepare('SELECT count(*) n FROM log').get().n, 0);
  } else throw new Error('Unknown local test mode');
  console.log(JSON.stringify({ mode, passed: true, fixtureOnly: true, productionAuthority: false, ack: false, send: false, crashRecoveryProved: false }));
} finally {
  closeOperationalIngressChannel(coordinator); closeOperationalIngressChannel(receiver);
  closeSnsNotificationVerifier(verifier); await f.coordinator.close(); f.external.close(); rmSync(directory, { recursive: true, force: true });
}
