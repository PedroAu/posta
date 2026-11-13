import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDlqSessionSnapshot, isConsistentDlqSnapshotSummary, parseDlqSessionSnapshot } from '../server/intake/dlq-session-snapshot.mjs';

const installationId = 'site-a';
const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const reservationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const key = sk => ({ pk: { S: 'DLQ#site-a' }, sk: { S: sk }, installation_id: { S: installationId } });
const owner = { ...key('SESSION_OWNER'), protocol: { N: '1' }, session_id: { S: sessionId } };
const head = { ...key('LATEST_OPERATION'), protocol: { N: '4' }, state: { S: 'PREPARED' }, reservation_id: { S: reservationId }, operation_kind: { S: 'read' } };
const reservation = { ...key('READ_RESERVATION'), protocol: { N: '4' }, reservation_id: { S: reservationId }, operation_kind: { S: 'read' } };
const parse = items => parseDlqSessionSnapshot({ response: { $metadata: { httpStatusCode: 200 }, Responses: items.map(item => item === undefined ? {} : { Item: item }) }, installationId, sessionId });

test('snapshot reads a single partition atomically and never grants admission', () => {
  const command = buildDlqSessionSnapshot({ table: 'authority', installationId });
  assert.deepEqual(command.input.TransactItems.map(item => item.Get.Key.sk.S), ['SESSION_OWNER', 'LATEST_OPERATION', 'READ_RESERVATION']);
  assert.ok(command.input.TransactItems.every(item => item.Get.Key.pk.S === 'DLQ#site-a'));
  assert.deepEqual(parse([owner, head, reservation]), { owner: 'MATCHING', head: 'PREPARED', reservation: 'OCCUPIED', reservationId, kind: 'read', clean: false, admission: false, ack: false });
  assert.equal(parse([undefined, undefined, undefined]).admission, false);
  assert.equal(parse([{ ...owner, session_id: { S: reservationId } }, undefined, undefined]).owner, 'OTHER');
});

test('snapshot rejects inconsistent, foreign or malformed records', () => {
  assert.throws(() => parse([owner, head, undefined]));
  assert.throws(() => parse([owner, head, { ...reservation, reservation_id: { S: sessionId } }]));
  assert.throws(() => parse([owner, { ...head, pk: { S: 'DLQ#site-b' } }, reservation]));
  assert.throws(() => parse([{ ...owner, protocol: { N: '1', S: '1' } }, undefined, undefined]));
  assert.throws(() => parse([{ ...owner, extra: { S: 'x' } }, undefined, undefined]));
});

test('summary preserves head and reservation consistency', () => {
  for (const [state, occupied, present] of [['ABSENT', 'ABSENT', false], ['READY', 'ABSENT', false], ['READY', 'ABSENT', true], ['PREPARED', 'OCCUPIED', true], ['COMPLETED', 'ABSENT', true]])
    assert.equal(isConsistentDlqSnapshotSummary(state, occupied, present), true);
  for (const [state, occupied, present] of [['ABSENT', 'OCCUPIED', true], ['READY', 'OCCUPIED', true], ['PREPARED', 'ABSENT', true], ['PREPARED', 'OCCUPIED', false], ['COMPLETED', 'ABSENT', false]])
    assert.equal(isConsistentDlqSnapshotSummary(state, occupied, present), false);
});
