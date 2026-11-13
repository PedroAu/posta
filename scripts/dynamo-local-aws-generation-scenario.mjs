// Isolated emulator only. No AWS credentials, non-loopback endpoint or
// production resources are used by this fixture.
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { exerciseSyntheticGeneration } from './aws-generation-synthetic-scenario.mjs';

const suffix = 'b'.repeat(24);
const tableName = `posta-synthetic-authority-${suffix}`;
const client = new DynamoDBClient({ endpoint: 'http://127.0.0.1:18000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
try {
  await client.send(new CreateTableCommand({ TableName: tableName, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] }));
  // DynamoDB Local does not provide an AWS TableId; this is a synthetic pin.
  const result = await exerciseSyntheticGeneration({ client, tableName, tableId: '01234567-89ab-cdef-0123-456789abcdef', suffix });
  console.log(JSON.stringify({ emulator: true, result }));
} finally { client.destroy(); }
