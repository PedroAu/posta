// Candidate owned SDK transport. The anchor and credentials remain external
// trust dependencies; fixed configuration is not an IAM or host attestation.
// This module is unavailable outside the laboratory test process.
import { SQSClient } from '@aws-sdk/client-sqs';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { types } from 'node:util';
import { capturePlainData } from '../plain-data.mjs';
import { createExperimentalInspectedSqsReceiver } from './sqs-inspected-receiver.mjs';
import { singleAttemptRetryStrategy } from './single-attempt-retry.mjs';

const syntheticHandlers = new WeakMap();
const anchorFields = ['account', 'region', 'name', 'createdTimestamp', 'kmsKeyArn', 'retentionSeconds'];
const syntheticResponse = body => ({ response: { statusCode: 200, headers: { 'content-type': 'application/x-amz-json-1.0' }, body: Readable.from([JSON.stringify(body)]) } });

// A sealed in-process transport for laboratory use. It has no network path;
// neither its attributes nor responses establish anything about AWS.
export function createExperimentalSyntheticSqsTransport(input) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('owned SQS unavailable');
  const config = capturePlainData(input, ['anchor', 'bodies', 'holdReceive']);
  const anchor = capturePlainData(config.anchor, anchorFields);
  if (Object.keys(config).length !== 3 || Object.keys(anchor).length !== anchorFields.length || anchorFields.some(key => typeof anchor[key] !== 'string') ||
      !Array.isArray(config.bodies) || types.isProxy(config.bodies) || typeof config.holdReceive !== 'boolean') throw new Error('owned SQS unavailable');
  const descriptors = Object.getOwnPropertyDescriptors(config.bodies);
  const length = descriptors.length?.value;
  if (!Number.isSafeInteger(length) || length < 0 || length > 16 || Reflect.ownKeys(descriptors).length !== length + 1) throw new Error('owned SQS unavailable');
  const bodies = [];
  for (let index = 0; index < length; index++) {
    const item = descriptors[String(index)];
    if (!item || !Object.hasOwn(item, 'value') || typeof item.value !== 'string' || Buffer.byteLength(item.value) > 262144) throw new Error('owned SQS unavailable');
    bodies.push(item.value);
  }
  const actions = [], hosts = [];
  let held, destroyed = 0;
  const handler = Object.freeze({
    async handle(request) {
      if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('owned SQS unavailable');
      const action = request.headers['x-amz-target'];
      actions.push(action); hosts.push(request.hostname);
      if (action === 'AmazonSQS.GetQueueAttributes') return syntheticResponse({ Attributes: {
        QueueArn: `arn:aws:sqs:${anchor.region}:${anchor.account}:${anchor.name}`, CreatedTimestamp: anchor.createdTimestamp,
        MessageRetentionPeriod: anchor.retentionSeconds, KmsMasterKeyId: anchor.kmsKeyArn } });
      if (action !== 'AmazonSQS.ReceiveMessage') throw new Error('owned SQS unavailable');
      if (config.holdReceive) await new Promise(resolve => { held = resolve; });
      const body = bodies.shift();
      return syntheticResponse({ Messages: body === undefined ? [] : [{ Body: body, MD5OfBody: createHash('md5').update(body).digest('hex'), ReceiptHandle: 'synthetic-handle' }] });
    },
    destroy() { destroyed++; },
  });
  syntheticHandlers.set(handler, anchor);
  return Object.freeze({ handler, release() { held?.(); held = undefined; },
    status() { return Object.freeze({ actions: Object.freeze([...actions]), hosts: Object.freeze([...hosts]), receiving: Boolean(held), destroyed }); } });
}

export function createExperimentalOwnedSqsReceiver(input) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('owned SQS unavailable');
  const options = capturePlainData(input, ['anchor', 'timeoutMs', 'credentials', 'testRequestHandler']);
  const anchor = capturePlainData(options.anchor, anchorFields);
  if (!options.credentials || !options.testRequestHandler) throw new Error('owned SQS unavailable');
  const credentials = capturePlainData(options.credentials, ['accessKeyId', 'secretAccessKey']);
  const syntheticAnchor = syntheticHandlers.get(options.testRequestHandler);
  if (typeof anchor.region !== 'string' || !/^[a-z0-9-]{3,32}$/.test(anchor.region) || Object.keys(credentials).length !== 2 ||
      credentials.accessKeyId !== 'synthetic' || credentials.secretAccessKey !== 'synthetic' || !syntheticAnchor ||
      anchorFields.some(key => anchor[key] !== syntheticAnchor[key])) throw new Error('owned SQS unavailable');
  const client = new SQSClient({ region: anchor.region, endpoint: `https://sqs.${anchor.region}.amazonaws.com`,
    useQueueUrlAsEndpoint: false, ignoreConfiguredEndpointUrls: true, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy,
    credentials: { ...credentials }, requestHandler: options.testRequestHandler });
  try {
    const receiver = createExperimentalInspectedSqsReceiver({ client, anchor: { ...anchor }, timeoutMs: options.timeoutMs });
    const allowed = () => process.env.NODE_ENV === 'test' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
    const pending = new Set();
    let closing, modeUncertain = false;
    function closeAndWait() {
      if (!closing) closing = (async () => {
        const outcome = await receiver.closeAndWait();
        while (pending.size) await Promise.allSettled([...pending]);
        if (!allowed()) modeUncertain = true;
        // Abort does not imply completion; receiver and wrapper both settle
        // before destruction and an unsafe mode remains uncertain.
        client.destroy();
        return Object.freeze({ ...outcome, uncertain: outcome.uncertain || modeUncertain });
      })();
      return closing;
    }
    function receive(value) {
      const operation = (async () => {
        if (!allowed()) { modeUncertain = true; void closeAndWait().catch(() => {}); throw new Error('owned SQS unavailable'); }
        try {
          const result = await receiver.receive(value);
          if (!allowed()) throw new Error('owned SQS unavailable');
          return result;
        } catch (error) {
          if (!allowed()) { modeUncertain = true; void closeAndWait().catch(() => {}); }
          throw error;
        }
      })();
      pending.add(operation);
      operation.then(() => pending.delete(operation), () => pending.delete(operation));
      return operation;
    }
    return Object.freeze({ receive, closeAndWait,
      status() { const status = receiver.status(); return Object.freeze({ ...status, uncertain: modeUncertain || status.poisoned }); } });
  } catch (error) { client.destroy(); throw error; }
}
