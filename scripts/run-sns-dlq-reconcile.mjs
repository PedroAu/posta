// Reads a synthetic envelope and separate publication digests via stdin;
// prints only an aggregate outcome. No SQS or mutation capability is present.
import { parseStrictJson } from '../server/intake/strict-json.mjs';
import { reconcileSyntheticEnvelope } from './sns-dlq-reconcile.mjs';

try {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 270000) throw new Error('input unavailable');
    chunks.push(chunk);
  }
  const input = parseStrictJson(Buffer.concat(chunks), { maxBytes: 270000 });
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join(',') !== 'envelope,publication,topic') throw new Error('input unavailable');
  const result = await reconcileSyntheticEnvelope(input);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status !== 'verified') process.exitCode = 1;
} catch {
  process.stdout.write('{"status":"inconclusive","signatureVerified":false,"deletePermitted":false}\n');
  process.exitCode = 1;
}
