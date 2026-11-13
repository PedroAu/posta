import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDlqReservationBegin, buildDlqReservationComplete, buildDlqReservationAcknowledge } from '../server/intake/dlq-reservation-protocol.mjs';

test('DLQ domain transitions preserve a single installation, operation and ordered states', () => {
  const input = { table: 'authority', installationId: 'site-a', reservationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'read' };
  const begin = buildDlqReservationBegin(input).TransactItems;
  const complete = buildDlqReservationComplete(input).TransactItems;
  const ack = buildDlqReservationAcknowledge(input).TransactItems;
  assert.equal(begin.length, 3);
  assert.equal(begin[2].Put.ExpressionAttributeValues[':ready'].S, 'READY');
  assert.equal(complete[0].Delete.Key.sk.S, 'READ_RESERVATION');
  assert.equal(complete[1].Update.ExpressionAttributeValues[':prepared'].S, 'PREPARED');
  assert.equal(ack[0].Update.ExpressionAttributeValues[':completed'].S, 'COMPLETED');
  assert.equal(ack[1].Update.ExpressionAttributeValues[':ready'].S, 'READY');
  for (const item of [...begin, ...complete, ...ack]) {
    const action = item.Put ?? item.Update ?? item.Delete;
    assert.equal(action.TableName, input.table);
    assert.equal((action.Item ?? action.Key).pk.S, 'DLQ#site-a');
  }
  for (const build of [buildDlqReservationBegin, buildDlqReservationComplete, buildDlqReservationAcknowledge]) {
    for (const bad of [{ installationId: 'site#other' }, { reservationId: 'not-a-uuid' }, { table: 'x' }, { kind: 'delete' }]) assert.throws(() => build({ ...input, ...bad }), /invalid DLQ/);
  }
});
