// Candidate SQS transport for laboratory composition. An externally supplied
// anchor and SDK client are trusted dependencies, not attested identity. ARN,
// URL and second-resolution creation time do not prove continuity or fencing.
// No DeleteMessage, scheduling, or production bootstrap is provided.
import { GetQueueAttributesCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import { types } from 'node:util';
import { singleAttemptRetryStrategy } from './single-attempt-retry.mjs';

export function createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs, progress = () => {} }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || !client || typeof client.send !== 'function' || typeof client.config?.maxAttempts !== 'function' || typeof client.config?.retryStrategy !== 'function' || typeof progress !== 'function' || !anchor || types.isProxy(anchor) || Object.getPrototypeOf(anchor) !== Object.prototype || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('SQS receiver unavailable');
  const descriptors = Object.getOwnPropertyDescriptors(anchor);
  const fields = ['account', 'region', 'name', 'createdTimestamp', 'kmsKeyArn', 'retentionSeconds'];
  if (Reflect.ownKeys(descriptors).length !== fields.length || fields.some(key => !descriptors[key] || !('value' in descriptors[key]))) throw new Error('SQS receiver unavailable');
  const a = Object.freeze(Object.fromEntries(fields.map(key => [key, descriptors[key].value])));
  if (typeof a.account !== 'string' || !/^[0-9]{12}$/.test(a.account) || typeof a.region !== 'string' || !/^[a-z0-9-]{3,32}$/.test(a.region) || typeof a.name !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(a.name) || typeof a.createdTimestamp !== 'string' || !/^[1-9][0-9]{0,11}$/.test(a.createdTimestamp) || typeof a.retentionSeconds !== 'string' || !/^[1-9][0-9]{1,6}$/.test(a.retentionSeconds) || Number(a.retentionSeconds) < 60 || Number(a.retentionSeconds) > 1209600 || typeof a.kmsKeyArn !== 'string' || !a.kmsKeyArn.startsWith(`arn:aws:kms:${a.region}:${a.account}:key/`) || !/^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(a.kmsKeyArn)) throw new Error('SQS receiver unavailable');
  const queueUrl = `https://sqs.${a.region}.amazonaws.com/${a.account}/${a.name}`;
  const queueArn = `arn:aws:sqs:${a.region}:${a.account}:${a.name}`;
  let closed = false, busy = false, poisoned = false, activeController;
  const pendingRequests = new Set();
  function check() { if (closed || poisoned || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('SQS receiver unavailable'); }
  async function send(command) {
    check();
    const controller = new AbortController();
    activeController = controller;
    let timer;
    let abortListener;
    try {
      const request = Promise.resolve().then(async () => {
        if (await client.config.maxAttempts() !== 1) throw new Error('SQS receiver unavailable');
        if (await client.config.retryStrategy() !== singleAttemptRetryStrategy) throw new Error('SQS receiver unavailable');
        // A configuration provider may settle after timeout or shutdown.
        if (controller.signal.aborted) throw new Error('SQS receiver unavailable');
        check();
        return client.send(command, { abortSignal: controller.signal });
      });
      pendingRequests.add(request);
      request.then(() => pendingRequests.delete(request), () => pendingRequests.delete(request));
      const result = await Promise.race([
        request,
        new Promise((_, reject) => { abortListener = () => reject(new Error('closed')); controller.signal.addEventListener('abort', abortListener, { once: true }); }),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs); }),
      ]);
      check();
      if (result?.$metadata?.httpStatusCode !== 200) throw new Error('SQS receiver unavailable');
      return result;
    } finally { clearTimeout(timer); controller.signal.removeEventListener('abort', abortListener); if (activeController === controller) activeController = undefined; }
  }
  async function inspect(validationPhase) {
    // This receiver accepts only standard queue names (the anchor grammar
    // rejects the .fifo suffix). SQS rejects FifoQueue on standard queues.
    const result = await send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn', 'CreatedTimestamp', 'KmsMasterKeyId', 'MessageRetentionPeriod', 'RedrivePolicy'] }));
    progress(validationPhase);
    const x = result.Attributes;
    if (!x || x.QueueArn !== queueArn || x.CreatedTimestamp !== a.createdTimestamp || x.KmsMasterKeyId !== a.kmsKeyArn || x.MessageRetentionPeriod !== a.retentionSeconds || x.RedrivePolicy !== undefined || (x.FifoQueue !== undefined && x.FifoQueue !== 'false')) throw new Error('SQS receiver unavailable');
  }
  return Object.freeze({
    async receive(options) {
      check();
      if (busy || !options || options.maxNumberOfMessages !== 1 || options.waitTimeSeconds !== 0 || options.visibilityTimeout !== 30) throw new Error('SQS receiver unavailable');
      busy = true;
      try {
        progress('queue_inspect_before');
        await inspect('queue_attributes_before');
        progress('queue_receive_request');
        const response = await send(new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 0, VisibilityTimeout: 30 }));
        progress('queue_inspect_after');
        await inspect('queue_attributes_after');
        progress('queue_response');
        // Progress hooks can close the receiver synchronously. Do not release
        // a received body after that transition, even on the final callback.
        check();
        const messages = response.Messages === undefined ? [] : response.Messages;
        if (!Array.isArray(messages) || messages.length > 1 || messages.some(x => !x || typeof x.Body !== 'string')) throw new Error('SQS receiver unavailable');
        // Never expose SQS receipt handles or provider metadata to the caller.
        return Object.freeze({ Messages: Object.freeze(messages.map(x => Object.freeze({ Body: x.Body }))) });
      } catch { poisoned = true; throw new Error('SQS receiver requires reconciliation'); }
      finally { busy = false; }
    },
    close() { closed = true; activeController?.abort(); },
    async closeAndWait() {
      const interrupted = busy || pendingRequests.size > 0;
      closed = true;
      activeController?.abort();
      // An abort only requests cancellation. Keep the owner waiting until the
      // underlying SDK/configuration promises actually settle. This does not
      // prove that AWS did not receive a request or changed its visibility.
      await Promise.allSettled([...pendingRequests]);
      return Object.freeze({ closed: true, uncertain: poisoned || interrupted, clean: false, deletePermitted: false });
    },
    status() { return Object.freeze({ clean: false, deletePermitted: false, closed, poisoned }); },
  });
}
