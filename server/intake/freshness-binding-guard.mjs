// Candidate per-operation binding check. The administrative record and its
// current version must be independently protected; IAM and physical fencing
// are not established here. This module never grants admission or ACK.
import { createHash } from 'node:crypto';
import { DescribeTableCommand, TransactGetItemsCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';

const experimentalRuntime = () => process.env.NODE_ENV !== 'production' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
const operationalRuntime = () => process.env.NODE_ENV === 'production' && Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);

function createFreshnessBindingGuard({ identity, rootVersion, bindingDigest }, runtimeAllowed) {
  if (!runtimeAllowed() || !identity || !['table', 'installationId', 'storeId', 'generationId', 'epochId'].every(key => typeof identity[key] === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(identity[key])) || typeof rootVersion !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(rootVersion) || BigInt(rootVersion) > (1n << 64n) - 1n || typeof bindingDigest !== 'string' || !/^[a-f0-9]{64}$/.test(bindingDigest)) throw new Error('freshness binding unavailable');
  const i = Object.freeze({ ...identity });
  const partition = `INSTALL#${i.installationId}#STORE#${i.storeId}`;
  const key = { pk: { S: `FRESHROOT#${i.installationId}#STORE#${i.storeId}` }, sk: { S: 'MEDIATOR_BINDING' } };
  const expected = { ...key, protocol: { N: '1' }, installation_id: { S: i.installationId }, store_id: { S: i.storeId }, generation_id: { S: i.generationId }, epoch_id: { S: i.epochId }, root_version: { N: rootVersion }, binding_digest: { S: bindingDigest }, phase: { S: 'ACTIVE' } };
  const check = { ConditionCheck: { TableName: i.table, Key: key,
    ConditionExpression: 'protocol = :protocol AND installation_id = :installation AND store_id = :store AND generation_id = :generation AND epoch_id = :epoch AND root_version = :version AND binding_digest = :digest AND #phase = :active',
    ExpressionAttributeNames: { '#phase': 'phase' },
    ExpressionAttributeValues: { ':protocol': { N: '1' }, ':installation': { S: i.installationId }, ':store': { S: i.storeId }, ':generation': { S: i.generationId }, ':epoch': { S: i.epochId }, ':version': { N: rootVersion }, ':digest': { S: bindingDigest }, ':active': { S: 'ACTIVE' } } } };
  const ensure = () => { if (!runtimeAllowed()) throw new Error('freshness binding unavailable'); };
  return Object.freeze({
    wrap(command) {
      ensure();
      const write = command instanceof TransactWriteItemsCommand, read = command instanceof TransactGetItemsCommand;
      if (!write && !read) {
        if (!(command instanceof DescribeTableCommand)) throw new Error('freshness binding unavailable');
        return Object.freeze({ command, unwrap(value) { ensure(); return value; } });
      }
      const items = command.input.TransactItems;
      if (!Array.isArray(items) || items.length < 1 || items.length > 2 || items.some(item => {
        const entry = read ? item.Get : item.Update || item.Put;
        const current = entry?.Key || entry?.Item;
        return entry?.TableName !== i.table || current?.pk?.S !== partition || current?.sk?.S === 'MEDIATOR_BINDING';
      })) throw new Error('freshness binding unavailable');
      if (write) {
        const params = { ...command.input, TransactItems: [...items, check] };
        // The root condition changes transaction bytes; do not reuse the core
        // token for a different binding within DynamoDB's idempotency window.
        delete params.ClientRequestToken;
        params.ClientRequestToken = createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 36);
        return Object.freeze({ command: new TransactWriteItemsCommand(params), unwrap(value) { ensure(); return value; } });
      }
      const params = { ...command.input, TransactItems: [...items, { Get: { TableName: i.table, Key: key } }] };
      return Object.freeze({ command: new TransactGetItemsCommand(params), unwrap(response) {
        ensure();
        if (response?.$metadata?.httpStatusCode !== 200 || !Array.isArray(response.Responses) || response.Responses.length !== items.length + 1) throw new Error('freshness binding unavailable');
        const entry = response.Responses.at(-1);
        const root = entry?.Item;
        if (!entry || Object.keys(entry).length !== 1 || !root || Object.keys(root).length !== Object.keys(expected).length || Object.entries(expected).some(([field, value]) => JSON.stringify(root[field]) !== JSON.stringify(value))) throw new Error('freshness binding unavailable');
        return { ...response, Responses: response.Responses.slice(0, -1) };
      } });
    },
  });
}

export function createExperimentalFreshnessBindingGuard(options) {
  return createFreshnessBindingGuard(options, experimentalRuntime);
}

// Operational construction is deliberately limited to the production Lambda
// runtime. The guard still grants no admission: it only binds every DynamoDB
// request to the independently selected active generation.
export function createOperationalFreshnessBindingGuard(options) {
  return createFreshnessBindingGuard(options, operationalRuntime);
}
