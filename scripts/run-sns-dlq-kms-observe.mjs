// One synthetic receive only. The caller is responsible for verifying the
// test stack and supplying the expected values; no production use is allowed.
import { SQSClient } from '@aws-sdk/client-sqs';
import { STSClient } from '@aws-sdk/client-sts';
import { fromIni } from '@aws-sdk/credential-providers';
import { parseStrictJson } from '../server/intake/strict-json.mjs';
import { observeSyntheticKmsQueue } from './sns-dlq-kms-observe.mjs';
import { assertDrillIdentity } from './kms-drill-identity.mjs';
import { singleAttemptRetryStrategy } from '../server/intake/single-attempt-retry.mjs';

let client, sts, phase = 'input';
try {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8192) throw new Error('input unavailable');
    chunks.push(chunk);
  }
  const input = parseStrictJson(Buffer.concat(chunks));
  const keys = input && Object.keys(input).sort().join(',');
  const identityOnly = keys === 'expectedIdentity,identityOnly,profile' && input.identityOnly === true;
  if (!input || (!identityOnly && keys !== 'anchor,expectedIdentity,marker,messageId,profile,topic') || (input.profile !== null && (typeof input.profile !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(input.profile))) || typeof input.expectedIdentity !== 'string' || !/^arn:aws:(?:iam|sts)::620444453976:[A-Za-z0-9+=,.@_:/-]{1,512}$/.test(input.expectedIdentity)) throw new Error('input unavailable');
  const credentials = input.profile === null ? undefined : fromIni({ profile: input.profile });
  sts = new STSClient({ region: 'us-east-2', endpoint: 'https://sts.us-east-2.amazonaws.com', maxAttempts: 1, ...(credentials ? { credentials } : {}) });
  phase = 'identity';
  await assertDrillIdentity(sts, input.expectedIdentity);
  if (identityOnly) {
    process.stdout.write('{"status":"identity_verified"}\n');
  } else {
  phase = 'receiver_setup';
  client = new SQSClient({ region: 'us-east-2', endpoint: 'https://sqs.us-east-2.amazonaws.com', useQueueUrlAsEndpoint: false, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy, ...(credentials ? { credentials } : {}) });
  const result = await observeSyntheticKmsQueue({ client, anchor: input.anchor, topic: input.topic, marker: input.marker, messageId: input.messageId, progress: value => { phase = value; } });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  }
} catch {
  process.stdout.write(`${JSON.stringify({ status: 'inconclusive', deletePermitted: false, phase })}\n`);
  process.exitCode = 1;
} finally {
  client?.destroy();
  sts?.destroy();
}
