// Synthetic direct SNS -> SQS observer. It operates only on an independently
// created, exactly matching test stack. It neither creates/deletes resources
// nor deletes SQS messages. A failed publish is uncertain and is never retried.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createSnsVerifier } from '../server/ses-events.mjs';
import { parseStrictJson } from '../server/intake/strict-json.mjs';

const run = promisify(execFile);
const account = '620444453976';
const region = 'us-east-2';
const expectedTemplateHash = 'fb5bca7833464f7d8263a01df85298377ba1a8ad2ca3c9715f8e99d448a0c0ff';
const hash = value => createHash('sha256').update(value).digest('hex');

export async function observeDirectDrill({ stackName, templatePath, aws, verify, marker = `POSTA_DIRECT_DRILL_${randomBytes(16).toString('hex')}` }) {
  if (!/^posta-sns-direct-drill-[a-f0-9]{12}$/.test(stackName) || typeof templatePath !== 'string' || typeof aws !== 'function' || typeof verify !== 'function' || !/^POSTA_DIRECT_DRILL_[a-f0-9]{32}$/.test(marker)) throw new Error('drill input unavailable');
  const bytes = readFileSync(templatePath);
  if (hash(bytes) !== expectedTemplateHash) throw new Error('drill template unavailable');
  const expected = JSON.parse(bytes);
  const identity = await aws('sts', 'get-caller-identity');
  if (identity.Account !== account || identity.Arn !== `arn:aws:iam::${account}:root`) throw new Error('drill identity unavailable');
  const result = await aws('cloudformation', 'describe-stacks', '--stack-name', stackName);
  const stack = result.Stacks?.[0];
  if (result.Stacks?.length !== 1 || stack.StackName !== stackName || stack.StackStatus !== 'CREATE_COMPLETE') throw new Error('drill stack unavailable');
  const actual = await aws('cloudformation', 'get-template', '--stack-name', stackName, '--template-stage', 'Original');
  const parsed = typeof actual.TemplateBody === 'string' ? JSON.parse(actual.TemplateBody) : actual.TemplateBody;
  const canonical = value => JSON.stringify(value, (_key, current) => current && typeof current === 'object' && !Array.isArray(current) ? Object.fromEntries(Object.entries(current).sort(([a], [b]) => a.localeCompare(b))) : current);
  if (canonical(parsed) !== canonical(expected)) throw new Error('drill template unavailable');
  const out = Object.fromEntries((stack.Outputs || []).map(item => [item.OutputKey, item.OutputValue]));
  const topic = out.DrillTopicArn, queue = out.EventQueueUrl, queueArn = out.EventQueueArn, key = out.KeyArn, failureArn = out.SubscriptionFailureQueueArn;
  if (!topic?.startsWith(`arn:aws:sns:${region}:${account}:${stackName}-`) || !queue?.startsWith(`https://sqs.${region}.amazonaws.com/${account}/${stackName}-`) || queueArn !== `arn:aws:sqs:${region}:${account}:${queue.split('/').at(-1)}` || !key?.startsWith(`arn:aws:kms:${region}:${account}:key/`) || !failureArn?.startsWith(`arn:aws:sqs:${region}:${account}:${stackName}-`)) throw new Error('drill resources unavailable');
  const attrs = (await aws('sqs', 'get-queue-attributes', '--queue-url', queue, '--attribute-names', 'QueueArn', 'KmsMasterKeyId', 'MessageRetentionPeriod', 'MaximumMessageSize')).Attributes;
  if (attrs?.QueueArn !== queueArn || attrs.KmsMasterKeyId !== key || attrs.MessageRetentionPeriod !== '1209600' || attrs.MaximumMessageSize !== '1048576') throw new Error('drill queue unavailable');
  const subs = (await aws('sns', 'list-subscriptions-by-topic', '--topic-arn', topic)).Subscriptions;
  if (!Array.isArray(subs) || subs.length !== 1 || subs[0].Protocol !== 'sqs' || subs[0].Endpoint !== queueArn || subs[0].SubscriptionArn !== out.SubscriptionArn) throw new Error('drill subscription unavailable');
  const subscription = (await aws('sns', 'get-subscription-attributes', '--subscription-arn', out.SubscriptionArn)).Attributes;
  const redrive = JSON.parse(subscription?.RedrivePolicy || '{}');
  if (subscription?.RawMessageDelivery !== 'false' || redrive.deadLetterTargetArn !== failureArn) throw new Error('drill subscription unavailable');
  const published = await aws('sns', 'publish', '--topic-arn', topic, '--message', marker);
  if (typeof published.MessageId !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(published.MessageId)) throw new Error('drill publication uncertain');
  // Bounded observation; messages remain in the synthetic queue for deletion
  // with the test stack. Receive changes visibility and does not prove receipt
  // or durability for real Posta events.
  for (let i = 0; i < 3; i++) {
    const received = await aws('sqs', 'receive-message', '--queue-url', queue, '--max-number-of-messages', '1', '--wait-time-seconds', '20', '--visibility-timeout', '30');
    const items = received.Messages || [];
    if (items.length > 1 || !Array.isArray(items)) throw new Error('drill receive unavailable');
    if (!items.length) continue;
    const envelope = parseStrictJson(Buffer.from(items[0].Body || ''), { maxBytes: 1048576 });
    if (envelope.Type !== 'Notification' || envelope.TopicArn !== topic || envelope.Message !== marker || envelope.MessageId !== published.MessageId || await verify(topic, envelope) !== undefined) throw new Error('drill verification unavailable');
    return { status: 'verified', signatureVerified: true, deletePermitted: false };
  }
  throw new Error('drill observation inconclusive');
}

export async function awsCli(...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('AWS_ENDPOINT_URL') && !['AWS_CA_BUNDLE', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'].includes(key)));
  Object.assign(env, { AWS_MAX_ATTEMPTS: '1', AWS_RETRY_MODE: 'standard', AWS_PAGER: '', AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true' });
  const result = await run('aws', [...args, '--region', region, '--output', 'json', '--no-cli-pager'], { env, timeout: 35000, maxBuffer: 2 * 1024 * 1024 });
  return JSON.parse(result.stdout || '{}');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  try {
    if (process.argv.length !== 4) throw new Error('drill input unavailable');
    const result = await observeDirectDrill({ stackName: process.argv[2], templatePath: process.argv[3], aws: awsCli, verify: (topic, envelope) => createSnsVerifier({ topicArn: topic, region })(envelope) });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stdout.write('{"status":"inconclusive","signatureVerified":false,"deletePermitted":false}\n');
    process.exitCode = 1;
  }
}
