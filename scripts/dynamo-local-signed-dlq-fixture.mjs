// DynamoDB Local state + synthetic signed table metadata. No AWS access.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { DeleteItemCommand, DescribeTableCommand, PutItemCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { createExperimentalSignedDlqReservation } from '../server/intake/signed-dlq-reservation.mjs';

export async function runSignedDlqFixture({ client, table }) {
  const installationId = 'signedfixture';
  const anchor = { account: '620444453976', region: 'us-east-2', tableName: table, tableId: '01234567-89ab-cdef-0123-456789abcdef' };
  const payload = { format: 1, installationId, storeId: 'dlq', rootVersion: '1', table: anchor };
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const bytes = authorityAnchorSigningBytes(payload);
  const identity = { installationId, envelope: { payload, signature: sign(null, bytes, privateKey).toString('base64url') }, publicKey, expectedRootVersion: '1', expectedAnchorDigest: createHash('sha256').update(bytes).digest('hex'), timeoutMs: 5000 };
  await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: `DLQ#${installationId}` }, sk: { S: 'LATEST_OPERATION' }, installation_id: { S: installationId }, protocol: { N: '4' }, state: { S: 'READY' } }, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' }));
  let descriptions = 0, transactions = 0, loseFinalResponse = true;
  const adapter = { config: client.config, async send(command, options) {
    if (command instanceof DescribeTableCommand) {
      descriptions++;
      return { $metadata: { httpStatusCode: 200 }, Table: { TableName: table, TableId: anchor.tableId, TableArn: `arn:aws:dynamodb:${anchor.region}:${anchor.account}:table/${table}`, TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
    }
    const result = await client.send(command, options);
    if (command instanceof TransactWriteItemsCommand) {
      transactions++;
      if (loseFinalResponse && command.input.TransactItems[0]?.Update) { loseFinalResponse = false; throw new Error('synthetic lost response'); }
    }
    return result;
  } };
  const authority = createExperimentalSignedDlqReservation({ ...identity, client: adapter });
  const poller = authority.poller({ async pollOnce() { return { status: 'empty', clean: false, deletePermitted: false }; } });
  let reservationId;
  try { await poller.pollOnce(); } catch (error) { reservationId = error.reservationId; }
  if (!reservationId || loseFinalResponse || transactions !== 3 || descriptions !== 6) throw new Error('signed DLQ lost final response fixture unavailable');
  authority.close();
  const reopened = createExperimentalSignedDlqReservation({ ...identity, client: adapter });
  const inspector = reopened.inspector();
  const [current, latest, operation] = [await inspector.inspect(), await inspector.inspectLatest(), await inspector.inspectOperation(reservationId)];
  if (current.status !== 'absent' || latest.status !== 'READY' || latest.reservationId !== reservationId || operation.status !== 'ACKNOWLEDGED' || operation.reservationId !== reservationId || operation.admission !== false) throw new Error('signed DLQ reconciliation observation unavailable');
  inspector.close(); reopened.close();
  const retryAuthority = createExperimentalSignedDlqReservation({ ...identity, client: adapter });
  let retryCalls = 0, blocked = false;
  const retry = retryAuthority.poller({ async pollOnce() { retryCalls++; return { status: 'empty', clean: false, deletePermitted: false }; } });
  try { await retry.pollOnce(); } catch { blocked = true; }
  if (!blocked || retryCalls !== 0) throw new Error('signed DLQ uncertain completion admission unavailable');
  retryAuthority.close();
  const revokedId = 'revokedfixture';
  const revokedPayload = { ...payload, installationId: revokedId };
  const revokedBytes = authorityAnchorSigningBytes(revokedPayload);
  const revokedIdentity = { ...identity, installationId: revokedId, envelope: { payload: revokedPayload, signature: sign(null, revokedBytes, privateKey).toString('base64url') }, expectedAnchorDigest: createHash('sha256').update(revokedBytes).digest('hex') };
  await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: `DLQ#${revokedId}` }, sk: { S: 'LATEST_OPERATION' }, installation_id: { S: revokedId }, protocol: { N: '4' }, state: { S: 'READY' } }, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' }));
  const revokedAuthority = createExperimentalSignedDlqReservation({ ...revokedIdentity, client: adapter });
  const revokedPoller = revokedAuthority.poller({ async pollOnce() {
    // Simulate an administrator removing an owner while a reader is active;
    // never use this fixture-only deletion as a production procedure.
    await client.send(new DeleteItemCommand({ TableName: table, Key: { pk: { S: `DLQ#${revokedId}` }, sk: { S: 'SESSION_OWNER' } } }));
    return { status: 'empty', clean: false, deletePermitted: false };
  } });
  let revokedBlocked = false;
  try { await revokedPoller.pollOnce(); } catch { revokedBlocked = true; }
  if (!revokedBlocked) throw new Error('signed DLQ revoked session accepted');
  revokedAuthority.close();
  const auditAuthority = createExperimentalSignedDlqReservation({ ...revokedIdentity, client: adapter });
  const audit = auditAuthority.inspector();
  const [active, head] = [await audit.inspect(), await audit.inspectLatest()];
  if (active.status !== 'occupied' || head.status !== 'PREPARED' || active.reservationId !== head.reservationId) throw new Error('signed DLQ revoked session audit unavailable');
  audit.close(); auditAuthority.close();
  const gracefulId = 'gracefulfixture';
  const gracefulPayload = { ...payload, installationId: gracefulId };
  const gracefulBytes = authorityAnchorSigningBytes(gracefulPayload);
  const gracefulIdentity = { ...identity, installationId: gracefulId, envelope: { payload: gracefulPayload, signature: sign(null, gracefulBytes, privateKey).toString('base64url') }, expectedAnchorDigest: createHash('sha256').update(gracefulBytes).digest('hex') };
  await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: `DLQ#${gracefulId}` }, sk: { S: 'LATEST_OPERATION' }, installation_id: { S: gracefulId }, protocol: { N: '4' }, state: { S: 'READY' } }, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' }));
  const graceful = createExperimentalSignedDlqReservation({ ...gracefulIdentity, client: adapter });
  if ((await graceful.poller({ async pollOnce() { return { status: 'empty', clean: false, deletePermitted: false }; } }).pollOnce()).status !== 'empty') throw new Error('graceful fixture operation unavailable');
  if ((await graceful.closeGracefully()).released !== true) throw new Error('graceful fixture release unavailable');
  const next = createExperimentalSignedDlqReservation({ ...gracefulIdentity, client: adapter });
  if ((await next.poller({ async pollOnce() { return { status: 'empty', clean: false, deletePermitted: false }; } }).pollOnce()).status !== 'empty') throw new Error('graceful fixture restart unavailable');
  next.close();
  return true;
}
