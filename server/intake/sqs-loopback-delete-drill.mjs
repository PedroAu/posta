// Loopback-only laboratory drill. A callback result is NOT a production
// durability or fencing attestation. Never connect this module to real queues.
import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

export function createSqsLoopbackDeleteDrill({ client, endpoint, persist }) {
  if (process.env.NODE_ENV === 'production' || !(client instanceof SQSClient) || typeof persist !== 'function' || typeof endpoint !== 'string') throw new Error('SQS drill unavailable');
  let url;
  try { url = new URL(endpoint); } catch { throw new Error('SQS drill unavailable'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('SQS drill unavailable');
  const queueUrl = `${url.origin}/synthetic-queue`;
  let busy = false, closed = false, uncertain = false;
  const check = () => { if (closed || uncertain || process.env.NODE_ENV === 'production') throw new Error('SQS drill unavailable'); };
  const inspectClient = async () => {
    const configured = await client.config.endpoint();
    if (await client.config.maxAttempts() !== 1) throw new Error('SQS drill unavailable');
    check();
    if (configured.protocol !== 'http:' || configured.hostname !== '127.0.0.1' || String(configured.port) !== url.port || (configured.path && configured.path !== '/')) throw new Error('SQS drill unavailable');
  };
  return Object.freeze({
    async pollOnce() {
      check();
      if (busy) throw new Error('SQS drill unavailable');
      busy = true;
      try {
        await inspectClient();
        const received = await client.send(new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 0, VisibilityTimeout: 30 }));
        check();
        const messages = received.Messages ?? [];
        if (!Array.isArray(messages) || messages.length > 1) throw new Error('SQS drill unavailable');
        if (!messages.length) return Object.freeze({ status: 'empty' });
        const { Body: body, ReceiptHandle: receipt } = messages[0];
        if (typeof body !== 'string' || !body || typeof receipt !== 'string' || !receipt) throw new Error('SQS drill unavailable');
        const result = await persist(body);
        check();
        // These are deliberately fake fixture signals, not real capabilities.
        if (result?.durable !== true || result?.authorityHeld !== true) throw new Error('SQS drill unavailable');
        await inspectClient();
        await client.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receipt }));
        check();
        return Object.freeze({ status: 'deleted' });
      } catch {
        // Receive, persistence or deletion may have happened despite an error.
        uncertain = true;
        throw new Error('SQS drill requires reconciliation');
      } finally { busy = false; }
    },
    close() { closed = true; },
    status() { return Object.freeze({ closed, uncertain, productionReady: false }); },
  });
}
