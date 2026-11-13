// Read-only candidate inspection. The caller must obtain the expected identity
// from an independent, authenticated and rollback-resistant anchor. Neither a
// matching description nor this function establishes such an anchor, table
// freshness, a fence, authorization, admission or permission to ACK.
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import { types } from 'node:util';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const name = /^[A-Za-z0-9_.-]{3,255}$/;

export function captureFreshnessTableAnchor(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('table inspection unavailable');
  const fields = Object.getOwnPropertyDescriptors(value);
  const expected = ['account', 'region', 'tableName', 'tableId'];
  if (Reflect.ownKeys(fields).length !== expected.length || expected.some(key => !fields[key] || !('value' in fields[key]))) throw new Error('table inspection unavailable');
  const anchor = Object.fromEntries(expected.map(key => [key, fields[key].value]));
  if (typeof anchor.account !== 'string' || !/^[0-9]{12}$/.test(anchor.account) || typeof anchor.region !== 'string' || !/^[a-z0-9-]{3,32}$/.test(anchor.region) || typeof anchor.tableName !== 'string' || !name.test(anchor.tableName) || typeof anchor.tableId !== 'string' || !uuid.test(anchor.tableId)) throw new Error('table inspection unavailable');
  return Object.freeze(anchor);
}

/** Internal client seam; a matching result is an observation only. */
export async function inspectFreshnessTable({ client, anchor, timeoutMs }) {
  const expected = captureFreshnessTableAnchor(anchor);
  if (!client || typeof client.send !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error('table inspection unavailable');
  const unknown = () => Object.freeze({ matches: false, clean: false, admission: false, ack: false });
  const controller = new AbortController();
  let timer;
  try {
    const response = await Promise.race([
      Promise.resolve().then(() => client.send(new DescribeTableCommand({ TableName: expected.tableName }), { abortSignal: controller.signal })),
      new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs); }),
    ]);
    const table = response?.Table;
    const schema = table?.KeySchema;
    const attributes = table?.AttributeDefinitions;
    const matches = response?.$metadata?.httpStatusCode === 200 && table?.TableName === expected.tableName &&
      table?.TableId === expected.tableId && table?.TableArn === `arn:aws:dynamodb:${expected.region}:${expected.account}:table/${expected.tableName}` &&
      table?.TableStatus === 'ACTIVE' && table?.DeletionProtectionEnabled === true &&
      Array.isArray(schema) && schema.length === 2 && schema.some(item => item?.AttributeName === 'pk' && item?.KeyType === 'HASH') && schema.some(item => item?.AttributeName === 'sk' && item?.KeyType === 'RANGE') &&
      Array.isArray(attributes) && attributes.length === 2 && attributes.some(item => item?.AttributeName === 'pk' && item?.AttributeType === 'S') && attributes.some(item => item?.AttributeName === 'sk' && item?.AttributeType === 'S');
    return Object.freeze({ matches: !!matches, clean: false, admission: false, ack: false });
  } catch { return unknown(); }
  finally { clearTimeout(timer); }
}
