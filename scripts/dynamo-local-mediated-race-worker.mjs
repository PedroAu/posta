// Disposable local-only process fixture; no AWS credentials or endpoints.
import { DescribeTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createExperimentalDlqMediatorAuthority } from '../server/intake/dlq-mediator-authority.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';

const [sessionId, kind, reservationId] = process.argv.slice(2);
if (process.env.POSTA_LOCAL_DYNAMO_ENDPOINT !== 'http://127.0.0.1:18000' || !['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'].includes(sessionId) || !['read', 'send'].includes(kind) || !['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'].includes(reservationId) || !process.send) throw new Error('fixture unavailable');
const anchor = { account: '620444453976', region: 'us-east-2', tableName: 'posta-local-session-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
const client = new DynamoDBClient({ region: 'us-east-2', endpoint: 'http://127.0.0.1:18000', credentials: { accessKeyId: 'local', secretAccessKey: 'local' }, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy });
let failureName;
const adapter = { config: client.config, async send(command, options) {
  if (command instanceof DescribeTableCommand) return { $metadata: { httpStatusCode: 200 }, Table: { TableName: anchor.tableName, TableId: anchor.tableId, TableArn: `arn:aws:dynamodb:${anchor.region}:${anchor.account}:table/${anchor.tableName}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
  try { return await client.send(command, options); }
  catch (error) { failureName = error?.name; throw error; }
} };
const authority = createExperimentalDlqMediatorAuthority({ client: adapter, anchor, installationId: 'fixture', sessionId, rootVersion: '1', bindingDigest: 'a'.repeat(64), timeoutMs: 5000 });
let started = false;
process.on('message', async message => {
  if (started || message !== 'go') return;
  started = true;
  try { process.send({ result: (await authority.begin({ reservationId, kind })).transport, ...(failureName ? { failureName } : {}) }); }
  catch { process.send({ result: 'ERROR' }); }
  finally { authority.close(); client.destroy(); process.disconnect(); }
});
process.send({ status: 'ready' });
