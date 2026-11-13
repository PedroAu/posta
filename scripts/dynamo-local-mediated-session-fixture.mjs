// Synthetic DynamoDB Local fixture only. The caller must supply a loopback
// endpoint; table identity metadata is simulated because Local omits TableId.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { CreateTableCommand, DescribeTableCommand, DynamoDBClient, GetItemCommand, PutItemCommand, TransactWriteItemsCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { createExperimentalDlqMediatorAuthority } from '../server/intake/dlq-mediator-authority.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';

const endpoint = process.env.POSTA_LOCAL_DYNAMO_ENDPOINT;
if (endpoint !== 'http://127.0.0.1:18000') throw new Error('local endpoint required');
const table = 'posta-local-session-fixture';
const installationId = 'fixture';
const session = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];
const anchor = { account: '620444453976', region: 'us-east-2', tableName: table, tableId: '01234567-89ab-cdef-0123-456789abcdef' };
const raw = new DynamoDBClient({ region: 'us-east-2', endpoint, credentials: { accessKeyId: 'local', secretAccessKey: 'local' }, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy });
await raw.send(new CreateTableCommand({ TableName: table, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] }));
const adapter = { config: raw.config, async send(command, options) {
  if (command instanceof DescribeTableCommand) return { $metadata: { httpStatusCode: 200 }, Table: { TableName: table, TableId: anchor.tableId, TableArn: `arn:aws:dynamodb:${anchor.region}:${anchor.account}:table/${table}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
  return raw.send(command, options);
} };
const bindingDigest = 'a'.repeat(64);
const make = sessionId => createExperimentalDlqMediatorAuthority({ client: adapter, anchor, installationId, sessionId, rootVersion: '1', bindingDigest, timeoutMs: 5000 });
const inspector = make(session[0]);
assert.deepEqual(await inspector.observeSession(), { transport: 'RESPONSE_RECEIVED', owner: 'ABSENT', head: 'ABSENT', reservation: 'ABSENT', clean: false, admission: false, ack: false });
inspector.close();
const beforeProvision = make(session[0]);
assert.equal((await beforeProvision.claimSession()).transport, 'UNKNOWN');
beforeProvision.close();
const pk = { S: `DLQ#${installationId}` };
await raw.send(new PutItemCommand({ TableName: table, Item: { pk, sk: { S: 'LATEST_OPERATION' }, installation_id: { S: installationId }, protocol: { N: '4' }, state: { S: 'READY' } }, ConditionExpression: 'attribute_not_exists(pk)' }));
await raw.send(new PutItemCommand({ TableName: table, Item: { pk: { S: `DLQROOT#${installationId}` }, sk: { S: 'BINDING' }, installation_id: { S: installationId }, protocol: { N: '1' }, root_version: { N: '1' }, binding_digest: { S: bindingDigest }, phase: { S: 'ACTIVE' } }, ConditionExpression: 'attribute_not_exists(pk)' }));
const contenders = session.map(make);
const results = await Promise.all(contenders.map(authority => authority.claimSession()));
assert.deepEqual(results.map(result => result.transport).sort(), ['RESPONSE_RECEIVED', 'UNKNOWN']);
const winner = results.findIndex(result => result.transport === 'RESPONSE_RECEIVED');
const winnerAuthority = contenders[winner];
let observed = await winnerAuthority.observeSession();
assert.equal(observed.owner, 'MATCHING');
assert.equal(observed.head, 'READY');
assert.equal(observed.reservation, 'ABSENT');
const owner = await raw.send(new GetItemCommand({ TableName: table, Key: { pk, sk: { S: 'SESSION_OWNER' } }, ConsistentRead: true }));
assert.equal(owner.Item.session_id.S, session[winner]);
const workerPath = fileURLToPath(new URL('./dynamo-local-mediated-race-worker.mjs', import.meta.url));
const contendersSpec = [
  { kind: 'read', reservationId: '11111111-1111-4111-8111-111111111111' },
  { kind: 'send', reservationId: '22222222-2222-4222-8222-222222222222' },
];
const workers = contendersSpec.map(spec => fork(workerPath, [session[winner], spec.kind, spec.reservationId], { env: { POSTA_LOCAL_DYNAMO_ENDPOINT: endpoint }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
let raceTimer;
try {
  const timeout = new Promise((_, reject) => { raceTimer = setTimeout(() => reject(new Error('race timeout')), 10000); });
  const ready = await Promise.race([Promise.all(workers.map(worker => once(worker, 'message'))), timeout]);
  assert.ok(ready.every(([message]) => message.status === 'ready'));
  const resultsPending = Promise.all(workers.map(worker => once(worker, 'message')));
  for (const worker of workers) worker.send('go');
  const raceResults = await Promise.race([resultsPending, timeout]);
  assert.deepEqual(raceResults.map(([message]) => message.result).sort(), ['RESPONSE_RECEIVED', 'UNKNOWN']);
  assert.equal(raceResults.find(([message]) => message.result === 'UNKNOWN')[0].failureName, 'TransactionCanceledException');
  const winningRequest = contendersSpec[raceResults.findIndex(([message]) => message.result === 'RESPONSE_RECEIVED')];
  assert.equal((await winnerAuthority.complete(winningRequest)).transport, 'RESPONSE_RECEIVED');
  assert.equal((await winnerAuthority.acknowledge(winningRequest)).transport, 'RESPONSE_RECEIVED');
} finally {
  clearTimeout(raceTimer);
  for (const worker of workers) if (worker.exitCode === null) worker.kill();
}
const input = { reservationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', kind: 'read' };
assert.equal((await winnerAuthority.begin(input)).transport, 'RESPONSE_RECEIVED');
observed = await winnerAuthority.observeSession();
assert.equal(observed.head, 'PREPARED');
assert.equal(observed.reservation, 'OCCUPIED');
assert.equal(observed.reservationId, input.reservationId);
assert.equal((await winnerAuthority.complete(input)).transport, 'RESPONSE_RECEIVED');
observed = await winnerAuthority.observeSession();
assert.equal(observed.head, 'COMPLETED');
assert.equal(observed.reservation, 'ABSENT');
assert.equal((await winnerAuthority.acknowledge(input)).transport, 'RESPONSE_RECEIVED');
observed = await winnerAuthority.observeSession();
assert.equal(observed.head, 'READY');
assert.equal(observed.reservation, 'ABSENT');
assert.equal(observed.admission, false);
const head = await raw.send(new GetItemCommand({ TableName: table, Key: { pk, sk: { S: 'LATEST_OPERATION' } }, ConsistentRead: true }));
assert.equal(head.Item.state.S, 'READY');
let loseResponse = true;
const lossy = { config: raw.config, async send(command, options) {
  const result = await adapter.send(command, options);
  if (command instanceof TransactWriteItemsCommand && loseResponse) { loseResponse = false; throw new Error('simulated lost response after commit'); }
  return result;
} };
const interrupted = createExperimentalDlqMediatorAuthority({ client: lossy, anchor, installationId, sessionId: session[winner], rootVersion: '1', bindingDigest, timeoutMs: 5000 });
const uncertainInput = { reservationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', kind: 'read' };
assert.equal((await interrupted.begin(uncertainInput)).transport, 'UNKNOWN');
assert.equal(loseResponse, false);
const observer = make(session[winner]);
observed = await observer.observeSession();
assert.equal(observed.head, 'PREPARED');
assert.equal(observed.reservation, 'OCCUPIED');
assert.equal(observed.reservationId, uncertainInput.reservationId);
assert.equal(observed.admission, false);
interrupted.close(); observer.close();
await raw.send(new UpdateItemCommand({ TableName: table, Key: { pk: { S: `DLQROOT#${installationId}` }, sk: { S: 'BINDING' } }, UpdateExpression: 'SET root_version = :newVersion, binding_digest = :newDigest', ConditionExpression: 'root_version = :oldVersion AND binding_digest = :oldDigest', ExpressionAttributeValues: { ':newVersion': { N: '2' }, ':newDigest': { S: 'b'.repeat(64) }, ':oldVersion': { N: '1' }, ':oldDigest': { S: bindingDigest } } }));
const stale = make(session[winner]);
assert.equal((await stale.complete(uncertainInput)).transport, 'UNKNOWN');
const stillReserved = make(session[winner]);
observed = await stillReserved.observeSession();
assert.equal(observed.head, 'PREPARED');
assert.equal(observed.reservationId, uncertainInput.reservationId);
stale.close(); stillReserved.close();
const retry = make(session[winner]);
assert.equal((await retry.claimSession()).transport, 'UNKNOWN');
for (const authority of [...contenders, retry]) authority.close();
raw.destroy();
process.stdout.write('session-race-reservation-and-snapshot: passed\n');
