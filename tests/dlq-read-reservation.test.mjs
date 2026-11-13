import test from 'node:test';
import assert from 'node:assert/strict';
import { GetItemCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';
import { createExperimentalReservedDlqPoller, createExperimentalReservedDlqRecovery, createExperimentalReservedDlqSend, createExperimentalDlqReservationInspector } from '../server/intake/dlq-read-reservation.mjs';
import { createExperimentalSqsDlqPoller } from '../server/intake/sqs-dlq-poller.mjs';

function setup() {
  let record, head = { pk: { S: 'DLQ#fixture' }, sk: { S: 'LATEST_OPERATION' }, installation_id: { S: 'fixture' }, protocol: { N: '4' }, state: { S: 'READY' } }, reads = 0, writes = 0, failAfterPut = false, failAfterComplete = false, failAfterAck = false;
  const journal = new Map();
  const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send(command) {
    writes++;
    if (command instanceof GetItemCommand) {
      assert.equal(command.input.ConsistentRead, true);
      const item = command.input.Key.sk.S === 'READ_RESERVATION' ? record : command.input.Key.sk.S === 'LATEST_OPERATION' ? head : journal.get(command.input.Key.sk.S.slice(3));
      return { $metadata: { httpStatusCode: 200 }, ...(item ? { Item: item } : {}) };
    }
    assert.ok(command instanceof TransactWriteItemsCommand);
    const [first, second, third] = command.input.TransactItems;
    if (first.Put) {
      if (record || !head || head.installation_id?.S !== 'fixture' || head.protocol?.N !== '4' || head.state?.S !== 'READY') throw new Error('conditional check failed');
      record = first.Put.Item;
      assert.equal(second.Put.Item.reservation_id.S, record.reservation_id.S);
      journal.set(record.reservation_id.S, second.Put.Item);
      head = structuredClone(third.Put.Item);
      if (failAfterPut) throw new Error('response lost');
      return { $metadata: { httpStatusCode: 200 } };
    }
    if (first.Update) {
      const id = first.Update.ExpressionAttributeValues[':reservation'].S;
      assert.equal(head.reservation_id.S, id);
      assert.equal(head.state.S, 'COMPLETED');
      assert.equal(journal.get(id).state.S, 'COMPLETED');
      journal.get(id).state = { S: 'ACKNOWLEDGED' };
      head.state = { S: 'READY' };
      if (failAfterAck) { failAfterAck = false; throw new Error('ack response lost'); }
      return { $metadata: { httpStatusCode: 200 } };
    }
    assert.equal(first.Delete.ExpressionAttributeValues[':reservation'].S, record.reservation_id.S);
    assert.equal(second.Update.Key.sk.S, `OP#${record.reservation_id.S}`);
    assert.equal(journal.get(record.reservation_id.S).state.S, 'PREPARED');
    assert.equal(third.Update.Key.sk.S, 'LATEST_OPERATION');
    assert.equal(head.reservation_id.S, record.reservation_id.S);
    journal.get(record.reservation_id.S).state = { S: 'COMPLETED' };
    head.state = { S: 'COMPLETED' };
    record = undefined;
    if (failAfterComplete) throw new Error('completion response lost');
    return { $metadata: { httpStatusCode: 200 } };
  } };
  const options = { client, table: 'fixture-table', installationId: 'fixture', timeoutMs: 1000 };
  return { options, record: () => record, journal: () => [...journal.values()].map(item => item.state.S), reads: () => reads, writes: () => writes, losePutResponse() { failAfterPut = true; }, loseCompleteResponse() { failAfterComplete = true; }, loseAckResponse() { failAfterAck = true; }, removeFixtureReservation() { record = undefined; }, removeFixtureHead() { head = undefined; }, poller: { async pollOnce() { reads++; return { status: 'persisted', clean: false, deletePermitted: false }; } } };
}

test('reserves before reading and releases only after a confirmed result', async () => {
  const f = setup();
  const guarded = createExperimentalReservedDlqPoller({ ...f.options, poller: { async pollOnce() { assert.ok(f.record()); return f.poller.pollOnce(); } } });
  assert.deepEqual(await guarded.pollOnce(), { status: 'persisted', clean: false, deletePermitted: false });
  assert.equal(f.record(), undefined);
  assert.equal(f.reads(), 1);
  assert.equal(f.writes(), 3);
  assert.deepEqual(f.journal(), ['ACKNOWLEDGED']);
});

test('encerramento reservado espera gravação e mantém reserva incerta', async () => {
  const f = setup();
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  const raw = createExperimentalSqsDlqPoller({ receive: async () => ({ Messages: [{ Body: 'synthetic' }] }), ingress: { async submitBody() { started(); return new Promise(resolve => { release = resolve; }); } } });
  const guarded = createExperimentalReservedDlqPoller({ ...f.options, poller: raw });
  const pending = guarded.pollOnce();
  await entered;
  let done = false;
  const closing = guarded.closeAndWait().then(value => { done = true; return value; });
  await Promise.resolve();
  assert.equal(done, false);
  release({ status: 'persisted', clean: false, httpAcknowledgementPermitted: false, deletePermitted: false });
  await assert.rejects(pending, /reconciliation/);
  assert.deepEqual(await closing, { closed: true, uncertain: true, clean: false, deletePermitted: false });
  assert.ok(f.record());
  assert.deepEqual(f.journal(), ['PREPARED']);
});

test('encerramento bloqueia ingresso de mensagem recebida depois do pedido de parada', async () => {
  const f = setup();
  let release, started, submissions = 0;
  const entered = new Promise(resolve => { started = resolve; });
  const raw = createExperimentalSqsDlqPoller({
    receive: async () => { started(); return new Promise(resolve => { release = resolve; }); },
    ingress: { async submitBody() { submissions++; return { status: 'persisted', clean: false, httpAcknowledgementPermitted: false, deletePermitted: false }; } },
  });
  const guarded = createExperimentalReservedDlqPoller({ ...f.options, poller: raw });
  const pending = guarded.pollOnce();
  await entered;
  const closing = guarded.closeAndWait();
  release({ Messages: [{ Body: 'synthetic' }] });
  await assert.rejects(pending, /reconciliation/);
  assert.deepEqual(await closing, { closed: true, uncertain: true, clean: false, deletePermitted: false });
  assert.equal(submissions, 0);
  assert.ok(f.record());
  assert.deepEqual(f.journal(), ['PREPARED']);
});

test('encerramento reservado recusa poller sem espera de operações', async () => {
  const f = setup();
  const guarded = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  await assert.rejects(guarded.closeAndWait(), /reconciliation/);
  await assert.rejects(guarded.pollOnce(), /unavailable/);
});

test('inspector identifies a persistent reservation without authorizing action', async () => {
  const f = setup();
  const inspector = createExperimentalDlqReservationInspector(f.options);
  assert.deepEqual(await inspector.inspect(), { status: 'absent', clean: false, admission: false });
  const reader = createExperimentalReservedDlqPoller({ ...f.options, poller: { async pollOnce() { throw new Error('uncertain'); } } });
  await assert.rejects(reader.pollOnce());
  const result = await inspector.inspect();
  assert.deepEqual(result, { status: 'occupied', kind: 'read', reservationId: f.record().reservation_id.S, clean: false, admission: false });
  assert.ok(f.record());
  assert.deepEqual(f.journal(), ['PREPARED']);
  inspector.close();
});

test('inspector rejects malformed or foreign reservation data', async () => {
  for (const item of [{}, { pk: { S: 'DLQ#fixture' }, sk: { S: 'READ_RESERVATION' }, installation_id: { S: 'another' }, reservation_id: { S: 'bad' }, operation_kind: { S: 'read' }, protocol: { N: '1' } }]) {
    const client = { config: { maxAttempts: async () => 1, retryStrategy: async () => singleAttemptRetryStrategy }, async send() { return { $metadata: { httpStatusCode: 200 }, Item: item }; } };
    const inspector = createExperimentalDlqReservationInspector({ client, table: 'fixture-table', installationId: 'fixture', timeoutMs: 1000 });
    await assert.rejects(inspector.inspect(), /inspection unavailable/);
    await assert.rejects(inspector.inspect(), /unavailable/);
  }
});

test('inspector identifies recovery and send reservations after uncertain outcomes', async () => {
  for (const kind of ['recovery', 'send']) {
    const f = setup();
    const section = kind === 'recovery'
      ? createExperimentalReservedDlqRecovery({ ...f.options, recovery: { async drain() { throw new Error('uncertain'); } } })
      : createExperimentalReservedDlqSend({ ...f.options, sendFlow: { async worker() { return { status: 'uncertain' }; }, async sesTest() { throw new Error('unused'); } } });
    await assert.rejects(kind === 'recovery' ? section.drain() : section.worker());
    const inspector = createExperimentalDlqReservationInspector(f.options);
    assert.equal((await inspector.inspect()).kind, kind);
    assert.ok(f.record());
    inspector.close();
  }
});

test('lost reservation response survives reconstruction and prevents reading', async () => {
  const f = setup(); f.losePutResponse();
  const first = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  await assert.rejects(first.pollOnce(), /reconciliation/);
  assert.ok(f.record());
  const reopened = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  await assert.rejects(reopened.pollOnce(), /reconciliation/);
  assert.equal(f.reads(), 0);
  assert.ok(f.record());
});

test('lost completion response remains uncertain even when ledger completed', async () => {
  const f = setup(); f.loseCompleteResponse();
  const poller = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  let reservationId;
  await assert.rejects(poller.pollOnce(), error => { reservationId = error.reservationId; return /reconciliation/.test(error.message); });
  assert.equal(f.record(), undefined);
  assert.deepEqual(f.journal(), ['COMPLETED']);
  const inspector = createExperimentalDlqReservationInspector(f.options);
  assert.deepEqual(await inspector.inspectOperation(reservationId), { status: 'COMPLETED', kind: 'read', reservationId, clean: false, admission: false });
  assert.deepEqual(await inspector.inspectLatest(), { status: 'COMPLETED', kind: 'read', reservationId, clean: false, admission: false });
  inspector.close();
  await assert.rejects(poller.pollOnce(), /unavailable/);
  const reopened = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  await assert.rejects(reopened.pollOnce(), /reconciliation/);
  assert.equal(f.reads(), 1);
});

test('lost final acknowledgment response exposes the remaining restart gap', async () => {
  const f = setup(); f.loseAckResponse();
  const first = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  await assert.rejects(first.pollOnce(), /reconciliation/);
  assert.deepEqual(f.journal(), ['ACKNOWLEDGED']);
  const inspector = createExperimentalDlqReservationInspector(f.options);
  assert.equal((await inspector.inspectLatest()).status, 'READY');
  inspector.close();
  const reopened = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  assert.equal((await reopened.pollOnce()).status, 'persisted');
  assert.equal(f.reads(), 2);
});

test('latest operation identifies a pending reservation after restart without its UUID', async () => {
  const f = setup();
  const poller = createExperimentalReservedDlqPoller({ ...f.options, poller: { async pollOnce() { throw new Error('crash'); } } });
  await assert.rejects(poller.pollOnce());
  const inspector = createExperimentalDlqReservationInspector(f.options);
  assert.deepEqual(await inspector.inspectLatest(), { status: 'PREPARED', kind: 'read', reservationId: f.record().reservation_id.S, clean: false, admission: false });
  inspector.close();
});

test('a prepared head without its reservation fails closed', async () => {
  const f = setup();
  const first = createExperimentalReservedDlqPoller({ ...f.options, poller: { async pollOnce() { throw new Error('uncertain'); } } });
  await assert.rejects(first.pollOnce());
  f.removeFixtureReservation();
  const reopened = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  await assert.rejects(reopened.pollOnce(), /reconciliation/);
  assert.equal(f.reads(), 0);
  const inspector = createExperimentalDlqReservationInspector(f.options);
  assert.equal((await inspector.inspectLatest()).status, 'PREPARED');
  inspector.close();
});

test('missing provisioned head blocks a new read even when reservation is absent', async () => {
  const f = setup();
  const inspector = createExperimentalDlqReservationInspector(f.options);
  assert.deepEqual(await inspector.inspectLatest(), { status: 'READY', clean: false, admission: false });
  f.removeFixtureHead();
  assert.deepEqual(await inspector.inspectLatest(), { status: 'absent', clean: false, admission: false });
  const reader = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  await assert.rejects(reader.pollOnce(), /reconciliation/);
  assert.equal(f.reads(), 0);
  assert.equal(f.record(), undefined);
  assert.deepEqual(f.journal(), []);
  inspector.close();
});

test('a lost head after a completed operation is not treated as first use', async () => {
  const f = setup();
  const first = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  assert.equal((await first.pollOnce()).status, 'persisted');
  f.removeFixtureHead();
  const reopened = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  await assert.rejects(reopened.pollOnce(), /reconciliation/);
  assert.equal(f.reads(), 1);
  assert.deepEqual(f.journal(), ['ACKNOWLEDGED']);
});

test('uncertain processing keeps reservation and rejects future instances', async () => {
  const f = setup();
  const first = createExperimentalReservedDlqPoller({ ...f.options, poller: { async pollOnce() { throw new Error('uncertain commit'); } } });
  await assert.rejects(first.pollOnce(), /reconciliation/);
  assert.ok(f.record());
  const reopened = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  await assert.rejects(reopened.pollOnce(), /reconciliation/);
  assert.equal(f.reads(), 0);
  assert.ok(f.record());
});

test('concurrent readers cannot both start while a reservation is held', async () => {
  const f = setup();
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const first = createExperimentalReservedDlqPoller({ ...f.options, poller: { async pollOnce() { entered(); await gate; return f.poller.pollOnce(); } } });
  const second = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  const pending = first.pollOnce();
  await started;
  await assert.rejects(second.pollOnce(), /reconciliation/);
  assert.equal(f.reads(), 0);
  release();
  assert.equal((await pending).status, 'persisted');
  assert.equal(f.reads(), 1);
});

test('recovery cannot run across an existing read reservation', async () => {
  const f = setup();
  const reader = createExperimentalReservedDlqPoller({ ...f.options, poller: { async pollOnce() { throw new Error('uncertain'); } } });
  await assert.rejects(reader.pollOnce());
  let recoveries = 0;
  const recovery = createExperimentalReservedDlqRecovery({ ...f.options, recovery: { async drain() { recoveries++; return { examined: 0, applied: 0, quarantined: 0, clean: false, httpAcknowledgementPermitted: false }; } } });
  await assert.rejects(recovery.drain(), /reconciliation/);
  assert.equal(recoveries, 0);
  assert.ok(f.record());
});

test('deferred recovery retains its reservation for reconciliation', async () => {
  const f = setup();
  const recovery = createExperimentalReservedDlqRecovery({ ...f.options, recovery: { async drain() { return { examined: 1, applied: 0, quarantined: 0, deferred: 1, clean: false, httpAcknowledgementPermitted: false }; } } });
  await assert.rejects(recovery.drain(), /reconciliation/);
  const reader = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  await assert.rejects(reader.pollOnce(), /reconciliation/);
  assert.equal(f.reads(), 0);
  assert.ok(f.record());
});

test('completed recovery releases its own reservation before another reader', async () => {
  const f = setup();
  const recovery = createExperimentalReservedDlqRecovery({ ...f.options, recovery: { async drain() { assert.ok(f.record()); return { examined: 1, applied: 1, quarantined: 0, clean: false, httpAcknowledgementPermitted: false }; } } });
  assert.deepEqual(await recovery.drain(), { examined: 1, applied: 1, quarantined: 0, clean: false, httpAcknowledgementPermitted: false });
  assert.equal(f.record(), undefined);
  const reader = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  assert.equal((await reader.pollOnce()).status, 'persisted');
});

test('a pending read prevents both worker and technical test sends', async () => {
  for (const method of ['worker', 'sesTest']) {
    const f = setup();
    const reader = createExperimentalReservedDlqPoller({ ...f.options, poller: { async pollOnce() { throw new Error('uncertain'); } } });
    await assert.rejects(reader.pollOnce());
    let sends = 0;
    const send = createExperimentalReservedDlqSend({ ...f.options, sendFlow: { async worker() { sends++; }, async sesTest() { sends++; } } });
    await assert.rejects(send[method](), /reconciliation/);
    assert.equal(sends, 0);
    assert.ok(f.record());
  }
});

test('uncertain provider result retains reservation and blocks a subsequent reader', async () => {
  const f = setup();
  const send = createExperimentalReservedDlqSend({ ...f.options, sendFlow: { async worker() { return { status: 'uncertain' }; }, async sesTest() { throw new Error('unused'); } } });
  await assert.rejects(send.worker('token', 'job'), /reconciliation/);
  assert.ok(f.record());
  const reader = createExperimentalReservedDlqPoller({ ...f.options, poller: f.poller });
  await assert.rejects(reader.pollOnce(), /reconciliation/);
  assert.equal(f.reads(), 0);
});

test('a confirmed synthetic send holds reservation until the flow completes', async () => {
  const f = setup();
  const send = createExperimentalReservedDlqSend({ ...f.options, sendFlow: { async worker(token, job) { assert.ok(f.record()); assert.equal(token, 't'); assert.equal(job, 'j'); return { status: 'accepted', privateProviderId: 'hidden' }; }, async sesTest() { throw new Error('unused'); } } });
  assert.deepEqual(await send.worker('t', 'j'), { status: 'accepted' });
  assert.equal(f.record(), undefined);
});

test('an in-flight synthetic send excludes recovery until its result is recorded', async () => {
  const f = setup();
  let started, release, recovered = 0;
  const entered = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const send = createExperimentalReservedDlqSend({ ...f.options, sendFlow: { async worker() { started(); await gate; return { status: 'accepted' }; }, async sesTest() { throw new Error('unused'); } } });
  const active = send.worker('token', 'job');
  await entered;
  const recovery = createExperimentalReservedDlqRecovery({ ...f.options, recovery: { async drain() { recovered++; return { examined: 0, applied: 0, quarantined: 0, clean: false, httpAcknowledgementPermitted: false }; } } });
  await assert.rejects(recovery.drain(), /reconciliation/);
  assert.equal(recovered, 0);
  release();
  assert.deepEqual(await active, { status: 'accepted' });
  assert.equal(f.record(), undefined);
});
