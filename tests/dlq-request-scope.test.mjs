import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GetItemCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { isExperimentalDlqRequestScoped } from '../server/intake/signed-dlq-reservation.mjs';

test('DLQ reservation accepts only requests in its pinned installation partition', () => {
  const key = pk => ({ pk: { S: pk }, sk: { S: 'READ_RESERVATION' } });
  const check = command => isExperimentalDlqRequestScoped(command, 'authority', 'site-a');
  assert.equal(check(new GetItemCommand({ TableName: 'authority', Key: key('DLQ#site-a') })), true);
  assert.equal(check(new GetItemCommand({ TableName: 'authority', Key: key('DLQ#site-b') })), false);
  assert.equal(check(new GetItemCommand({ TableName: 'other', Key: key('DLQ#site-a') })), false);
  const put = pk => ({ Put: { TableName: 'authority', Item: { ...key(pk), state: { S: 'PREPARED' } } } });
  const update = pk => ({ Update: { TableName: 'authority', Key: key(pk) } });
  const del = pk => ({ Delete: { TableName: 'authority', Key: key(pk) } });
  assert.equal(check(new TransactWriteItemsCommand({ TransactItems: [put('DLQ#site-a'), update('DLQ#site-a'), del('DLQ#site-a')] })), true);
  for (const foreign of [put('DLQ#site-b'), update('DLQ#site-b'), del('DLQ#site-b')]) {
    assert.equal(check(new TransactWriteItemsCommand({ TransactItems: [put('DLQ#site-a'), foreign] })), false);
  }
  assert.equal(check(new TransactWriteItemsCommand({ TransactItems: [] })), false);
  assert.equal(check(new TransactWriteItemsCommand({ TransactItems: [{ ConditionCheck: { TableName: 'authority', Key: key('DLQ#site-a') } }] })), false);
});
