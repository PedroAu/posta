import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDlqSessionSnapshot, isConsistentDlqSnapshotSummary, parseDlqSessionSnapshot } from '../server/intake/dlq-session-snapshot.mjs';

const installationId = 'site-a';
const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const reservationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const rootVersion = '1', bindingDigest = 'a'.repeat(64);
const root = { pk: { S: 'DLQROOT#site-a' }, sk: { S: 'BINDING' }, installation_id: { S: installationId }, protocol: { N: '1' }, root_version: { N: rootVersion }, binding_digest: { S: bindingDigest }, phase: { S: 'ACTIVE' } };
const key = sk => ({ pk: { S: 'DLQ#site-a' }, sk: { S: sk }, installation_id: { S: installationId } });
const owner = { ...key('SESSION_OWNER'), protocol: { N: '1' }, session_id: { S: sessionId } };
const head = { ...key('LATEST_OPERATION'), protocol: { N: '4' }, state: { S: 'PREPARED' }, reservation_id: { S: reservationId }, operation_kind: { S: 'read' } };
const reservation = { ...key('READ_RESERVATION'), protocol: { N: '4' }, reservation_id: { S: reservationId }, operation_kind: { S: 'read' } };
const parse = (items, binding = root) => parseDlqSessionSnapshot({ response: { $metadata: { httpStatusCode: 200 }, Responses: [...items, binding].map(item => item === undefined ? {} : { Item: item }) }, installationId, sessionId, rootVersion, bindingDigest });

test('snapshot reads session and administrative binding atomically and never grants admission', () => {
  const command = buildDlqSessionSnapshot({ table: 'authority', installationId });
  assert.deepEqual(command.input.TransactItems.map(item => item.Get.Key.sk.S), ['SESSION_OWNER', 'LATEST_OPERATION', 'READ_RESERVATION', 'BINDING']);
  assert.deepEqual(command.input.TransactItems.map(item => item.Get.Key.pk.S), ['DLQ#site-a', 'DLQ#site-a', 'DLQ#site-a', 'DLQROOT#site-a']);
  assert.deepEqual(parse([owner, head, reservation]), { owner: 'MATCHING', head: 'PREPARED', reservation: 'OCCUPIED', reservationId, kind: 'read', clean: false, admission: false, ack: false });
  assert.equal(parse([undefined, undefined, undefined]).admission, false);
  assert.equal(parse([{ ...owner, session_id: { S: reservationId } }, { ...key('LATEST_OPERATION'), protocol: { N: '4' }, state: { S: 'READY' } }, undefined]).owner, 'OTHER');
});

test('snapshot rejects a missing or superseded administrative binding', () => {
  for (const binding of [null, { ...root, binding_digest: { S: 'b'.repeat(64) } }, { ...root, root_version: { N: '2' } }, { ...root, phase: { S: 'REVOKED' } }, { ...root, pk: { S: 'DLQROOT#other' } }, { ...root, extra: { S: 'x' } }]) {
    assert.throws(() => parse([owner, head, reservation], binding), /unavailable/);
  }
  assert.throws(() => parseDlqSessionSnapshot({ response: { $metadata: { httpStatusCode: 200 }, Responses: [{}, {}, {}, {}] }, installationId, sessionId, rootVersion, bindingDigest }));
});

test('snapshot rejects inconsistent, foreign or malformed records', () => {
  assert.throws(() => parse([owner, head, undefined]));
  assert.throws(() => parse([owner, head, { ...reservation, reservation_id: { S: sessionId } }]));
  assert.throws(() => parse([owner, { ...head, pk: { S: 'DLQ#site-b' } }, reservation]));
  assert.throws(() => parse([{ ...owner, protocol: { N: '1', S: '1' } }, undefined, undefined]));
  assert.throws(() => parse([{ ...owner, extra: { S: 'x' } }, undefined, undefined]));
  assert.throws(() => parse([undefined, head, reservation]));
  assert.throws(() => parse([owner, undefined, undefined]));
  assert.throws(() => parse([undefined, { ...head, state: { S: 'COMPLETED' } }, undefined]));
});

test('summary preserves head and reservation consistency', () => {
  for (const [state, occupied, present] of [['ABSENT', 'ABSENT', false], ['READY', 'ABSENT', false], ['READY', 'ABSENT', true], ['PREPARED', 'OCCUPIED', true], ['COMPLETED', 'ABSENT', true]])
    assert.equal(isConsistentDlqSnapshotSummary(state, occupied, present, state === 'ABSENT' ? 'ABSENT' : 'MATCHING'), true);
  for (const [state, occupied, present] of [['ABSENT', 'OCCUPIED', true], ['READY', 'OCCUPIED', true], ['PREPARED', 'ABSENT', true], ['PREPARED', 'OCCUPIED', false], ['COMPLETED', 'ABSENT', false]])
    assert.equal(isConsistentDlqSnapshotSummary(state, occupied, present, 'MATCHING'), false);
  assert.equal(isConsistentDlqSnapshotSummary('PREPARED', 'OCCUPIED', true, 'ABSENT'), false);
  assert.equal(isConsistentDlqSnapshotSummary('COMPLETED', 'ABSENT', true, 'ABSENT'), false);
  assert.equal(isConsistentDlqSnapshotSummary('ABSENT', 'ABSENT', false, 'MATCHING'), false);
  // Administrative release leaves READY without an owner; another owner can
  // legitimately hold any active head, and READY may retain prior operation.
  assert.equal(isConsistentDlqSnapshotSummary('READY', 'ABSENT', false, 'ABSENT'), true);
  assert.equal(isConsistentDlqSnapshotSummary('READY', 'ABSENT', true, 'ABSENT'), true);
  assert.equal(isConsistentDlqSnapshotSummary('PREPARED', 'OCCUPIED', true, 'OTHER'), true);
  assert.equal(isConsistentDlqSnapshotSummary('COMPLETED', 'ABSENT', true, 'OTHER'), true);
});
