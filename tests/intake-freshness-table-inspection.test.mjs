import test from 'node:test';
import assert from 'node:assert/strict';
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import { inspectFreshnessTable } from '../server/intake/freshness-table-inspection.mjs';

const anchor = Object.freeze({ account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' });
const description = () => ({ $metadata: { httpStatusCode: 200 }, Table: {
  TableName: anchor.tableName, TableId: anchor.tableId, TableArn: `arn:aws:dynamodb:${anchor.region}:${anchor.account}:table/${anchor.tableName}`,
  TableStatus: 'ACTIVE', DeletionProtectionEnabled: true,
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }],
} });
const inspect = (response) => inspectFreshnessTable({ anchor, timeoutMs: 100, client: { async send(command, options) {
  assert.ok(command instanceof DescribeTableCommand);
  assert.deepEqual(command.input, { TableName: anchor.tableName });
  assert.ok(options.abortSignal instanceof AbortSignal);
  return response;
} } });

test('descrição correspondente é apenas observação sem autorização', async () => {
  assert.deepEqual(await inspect(description()), { matches: true, clean: false, admission: false, ack: false });
});

test('recusa tabela recriada, conta ou região incorreta, alteração de esquema e proteção ausente', async () => {
  for (const mutate of [
    t => { t.TableId = '01234567-89ab-cdef-0123-456789abcdee'; },
    t => { t.TableArn = t.TableArn.replace(anchor.account, '000000000000'); },
    t => { t.TableArn = t.TableArn.replace(anchor.region, 'us-east-1'); },
    t => { t.TableStatus = 'CREATING'; },
    t => { delete t.DeletionProtectionEnabled; },
    t => { t.KeySchema[1].AttributeName = 'other'; },
    t => { t.AttributeDefinitions[1].AttributeType = 'N'; },
  ]) {
    const response = description(); mutate(response.Table);
    assert.deepEqual(await inspect(response), { matches: false, clean: false, admission: false, ack: false });
  }
  assert.equal((await inspect({})).matches, false);
});

test('falha ou timeout retornam desconhecido, e âncora inválida não chama AWS', async () => {
  let signal;
  const timed = await inspectFreshnessTable({ anchor, timeoutMs: 5, client: { send(_command, options) { signal = options.abortSignal; return new Promise(() => {}); } } });
  assert.equal(timed.matches, false); assert.equal(signal.aborted, true);
  let calls = 0;
  await assert.rejects(inspectFreshnessTable({ anchor: { ...anchor, tableId: '' }, timeoutMs: 10, client: { send() { calls++; } } }), /unavailable/);
  const getter = { ...anchor }; Object.defineProperty(getter, 'tableId', { get() { throw new Error('getter'); } });
  await assert.rejects(inspectFreshnessTable({ anchor: getter, timeoutMs: 10, client: { send() { calls++; } } }), /unavailable/);
  assert.equal(calls, 0);
});
