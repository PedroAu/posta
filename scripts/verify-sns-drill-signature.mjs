// Synthetic drill helper: emits only an aggregate result. This is not an SQS
// consumer, a certificate archive, or authorization to delete a message.
import { createSnsVerifier, InvalidSnsMessageError } from '../server/ses-events.mjs';
import { parseStrictJson } from '../server/intake/strict-json.mjs';

try {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 270000) throw new Error('input unavailable');
    chunks.push(chunk);
  }
  const input = parseStrictJson(Buffer.concat(chunks));
  if (!input || typeof input !== 'object' || !/^arn:aws:sns:us-east-2:620444453976:posta-sns-dlq-drill-[A-Za-z0-9-]+$/.test(input.topic) || !input.envelope || input.envelope.Type !== 'Notification') throw new Error('input unavailable');
  const verify = createSnsVerifier({ topicArn: input.topic, region: 'us-east-2' });
  await verify(input.envelope);
  process.stdout.write('{"signature_verification":"valid"}\n');
} catch (error) {
  process.stdout.write(JSON.stringify({ signature_verification: error instanceof InvalidSnsMessageError ? 'invalid' : 'unavailable' }) + '\n');
}
