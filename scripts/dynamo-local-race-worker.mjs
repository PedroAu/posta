// Disposable synthetic worker; endpoint and credentials are local fixtures.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createFreshnessDynamoClientCore } from '../server/intake/freshness-dynamo-client-core.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';

const [table, store, role] = process.argv.slice(2);
if (!/^posta_fixture_[a-f0-9]{16}$/.test(table) || !/^process[0-9]+$/.test(store) || !['reserve', 'barrier'].includes(role)) throw new Error('fixture unavailable');
const client = new DynamoDBClient({ endpoint: 'http://dynamo:8000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy });
const authority = createFreshnessDynamoClientCore({ client, identity: { table, installationId: 'race', storeId: store, generationId: 'g', epochId: 'e' }, timeoutMs: 5000 });
let started = false;
process.on('message', async message => {
  if (started || message !== 'go') return;
  started = true;
  try {
    const request = { operationId: role, operationType: role === 'reserve' ? 'nonce' : 'checkpoint', expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) };
    const result = role === 'reserve' ? await authority.reserve(request) : await authority.installRecoveryBarrier(request);
    process.send?.({ transport: result.transport, clean: result.clean, ack: result.ack });
  } catch { process.send?.({ transport: 'ERROR' }); }
  finally { authority.close(); client.destroy(); process.disconnect?.(); }
});
process.send?.({ status: 'ready' });
