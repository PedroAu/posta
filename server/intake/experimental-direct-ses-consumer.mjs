// Laboratory composition for a direct SES-event SNS subscription queue.
// Anchors are caller-supplied, not attestation. SQS is synthetic and has no
// delete path; certificate fetch and coordinator are supplied dependencies and
// may have network or other side effects. This is not network isolation.
import { capturePlainData } from '../plain-data.mjs';
import { createExperimentalOwnedSqsReceiver } from './owned-sqs-receiver.mjs';
import { createExperimentalSnsDlqIngress } from './sns-dlq-ingress.mjs';
import { createExperimentalSqsDlqPoller } from './sqs-dlq-poller.mjs';

export function createExperimentalDirectSesConsumer(input) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('direct SES consumer unavailable');
  const config = capturePlainData(input, ['queueArn', 'topicArn', 'anchor', 'timeoutMs', 'credentials', 'testRequestHandler', 'coordinator', 'fetchCertificate']);
  const anchor = capturePlainData(config.anchor, ['account', 'region', 'name', 'createdTimestamp', 'kmsKeyArn', 'retentionSeconds']);
  if (typeof config.queueArn !== 'string' || config.queueArn !== `arn:aws:sqs:${anchor.region}:${anchor.account}:${anchor.name}` ||
      typeof config.topicArn !== 'string' || !/^arn:aws:sns:[a-z0-9-]+:[0-9]{12}:[A-Za-z0-9_-]{1,256}$/.test(config.topicArn) ||
      !config.topicArn.startsWith(`arn:aws:sns:${anchor.region}:${anchor.account}:`) ||
      typeof config.coordinator?.submitSns !== 'function') throw new Error('direct SES consumer unavailable');
  // The generic signed-envelope verifier and poller are shared with the
  // delivery-failure queue; this wiring does not merge either queue or policy.
  const ingress = createExperimentalSnsDlqIngress({ topicArn: config.topicArn, region: anchor.region,
    coordinator: config.coordinator, ...(config.fetchCertificate === undefined ? {} : { fetchCertificate: config.fetchCertificate }) });
  const receiver = createExperimentalOwnedSqsReceiver({ anchor, timeoutMs: config.timeoutMs,
    credentials: config.credentials, testRequestHandler: config.testRequestHandler });
  const poller = createExperimentalSqsDlqPoller({ receive: options => receiver.receive(options), ingress,
    closeReceiveAndWait: () => receiver.closeAndWait() });
  return Object.freeze({ pollOnce: () => poller.pollOnce(), closeAndWait: () => poller.closeAndWait() });
}
