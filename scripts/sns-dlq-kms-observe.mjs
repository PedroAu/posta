// Synthetic drill only. This is not an intake receipt or a production consumer.
// Callers must independently inspect the isolated stack and protect its identity.
import { createExperimentalInspectedSqsReceiver } from '../server/intake/sqs-inspected-receiver.mjs';
import { parseStrictJson } from '../server/intake/strict-json.mjs';
import { notificationEvidence } from '../server/intake/coordinator-core.mjs';
import { createSnsVerifier } from '../server/ses-events.mjs';

export async function observeSyntheticKmsQueue({ client, anchor, topic, marker, messageId, fetchCertificate, progress = () => {} }) {
  if (process.env.NODE_ENV === 'production' || !/^arn:aws:sns:us-east-2:620444453976:posta-sns-dlq-drill-[a-z0-9]{8,24}-[A-Za-z0-9-]+$/.test(topic) || !/^POSTA_SYNTHETIC_DLQ_DRILL_[a-f0-9]{32}$/.test(marker) || typeof messageId !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(messageId) || anchor?.account !== '620444453976' || anchor?.region !== 'us-east-2' || !/^posta-sns-dlq-drill-[a-z0-9]{8,24}-[A-Za-z0-9_-]+$/.test(anchor?.name) || anchor.retentionSeconds !== '3600') throw new Error('synthetic observation unavailable');
  const topicStack = /:((?:posta-sns-dlq-drill-)[a-z0-9]{8,24})-/.exec(topic)?.[1];
  if (!topicStack || !anchor.name.startsWith(`${topicStack}-`)) throw new Error('synthetic observation unavailable');
  const receiver = createExperimentalInspectedSqsReceiver({ client, anchor, timeoutMs: 10000, progress });
  try {
    progress('queue_receive');
    const response = await receiver.receive({ maxNumberOfMessages: 1, waitTimeSeconds: 0, visibilityTimeout: 30 });
    if (response.Messages.length === 0) return Object.freeze({ status: 'empty', deletePermitted: false });
    progress('envelope');
    const body = response.Messages[0].Body;
    if (Buffer.byteLength(body) < 1 || Buffer.byteLength(body) > 262144) throw new Error('synthetic observation unavailable');
    const { copy } = notificationEvidence(parseStrictJson(Buffer.from(body)));
    if (copy.TopicArn !== topic || copy.Message !== marker || copy.MessageId !== messageId) throw new Error('synthetic observation unavailable');
    const verify = createSnsVerifier({ topicArn: topic, region: 'us-east-2', ...(fetchCertificate === undefined ? {} : { fetchCertificate }) });
    progress('signature');
    if (await verify(copy) !== undefined) throw new Error('synthetic observation unavailable');
    return Object.freeze({ status: 'verified', deletePermitted: false });
  } catch {
    throw new Error('synthetic observation requires reconciliation');
  } finally {
    receiver.close();
  }
}
