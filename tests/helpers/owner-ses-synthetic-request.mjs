import { createHash, createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { captureAttemptDelivery } from '../../server/attempt-delivery-binding.mjs';
import { createDeliveryCore } from '../../server/delivery-core.mjs';
import { singleAttemptRetryStrategy } from '../../server/intake/single-attempt-retry.mjs';

const region = 'us-east-2';
const host = `email.${region}.amazonaws.com`;
const path = '/v2/email/outbound-emails';
const owner = 'owner@example.invalid';
const reply = 'reply@example.invalid';
const appUrl = 'https://posta.example.invalid';
const configurationSet = 'synthetic-config';
const jobId = 'synthetic-job';
const subject = 'Synthetic SES fixture';
const html = '<p>Synthetic SES fixture</p>';
const token = 'synthetic-unsubscribe';
const credentials = Object.freeze({
  accessKeyId: 'POSTATESTONLY',
  secretAccessKey: 'SyntheticFixtureKeyNeverIssuedByAWS00000',
  sessionToken: 'synthetic-fixture-session-token',
});

function requireFixture(condition, check) {
  if (!condition) throw new Error(`Synthetic SES fixture failed ${check}`);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function hmac(key, value) {
  return createHmac('sha256', key).update(value).digest();
}

function verifySignature(headers, body) {
  const date = headers['x-amz-date'];
  const match = /^AWS4-HMAC-SHA256 Credential=([A-Z0-9]+)\/(\d{8}\/us-east-2\/ses\/aws4_request), SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(headers.authorization);
  requireFixture(/^[0-9]{8}T[0-9]{6}Z$/.test(date) && match &&
    match[1] === credentials.accessKeyId && match[2].startsWith(date.slice(0, 8) + '/') &&
    headers['x-amz-security-token'] === credentials.sessionToken, 'signature format');

  const [, , scope, signedHeaders, signature] = match;
  const names = signedHeaders.split(';');
  requireFixture(names.every(name => Object.hasOwn(headers, name)) &&
    ['host', 'x-amz-date', 'x-amz-security-token'].every(name => names.includes(name)), 'signed headers');
  const payloadHash = sha256(body);
  requireFixture(!headers['x-amz-content-sha256'] || headers['x-amz-content-sha256'] === payloadHash, 'payload hash');
  const canonicalHeaders = names.map(name => `${name}:${headers[name].trim().replace(/ +/g, ' ')}\n`).join('');
  const canonical = ['POST', path, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const signingKey = [date.slice(0, 8), region, 'ses', 'aws4_request'].reduce(hmac, `AWS4${credentials.secretAccessKey}`);
  const expected = hmac(signingKey, ['AWS4-HMAC-SHA256', date, scope, sha256(canonical)].join('\n'));
  requireFixture(expected.toString('hex') === signature, 'signature verification');
}

function serializeRequest(request, attemptId) {
  requireFixture(request.method === 'POST' && request.protocol === 'https:' && request.hostname === host &&
    request.path === path && (request.port === undefined || request.port === 443) &&
    Object.keys(request.query ?? {}).length === 0, 'request target');
  requireFixture(typeof request.body === 'string' || request.body instanceof Uint8Array, 'body type');
  const bodySize = typeof request.body === 'string' ? Buffer.byteLength(request.body) : request.body.byteLength;
  requireFixture(bodySize > 0 && bodySize <= 4096, 'body size');
  const body = typeof request.body === 'string' ? Buffer.from(request.body) : Buffer.copyBytesFrom(request.body);
  const headers = { ...request.headers };
  requireFixture(Object.entries(headers).every(([name, value]) => /^[a-z0-9-]+$/.test(name) &&
    typeof value === 'string' && /^[\x20-\x7e]+$/.test(value)), 'header format');
  requireFixture(headers.host === host && headers['content-type'] === 'application/json' &&
    headers['content-length'] === String(body.length) && !headers['transfer-encoding'] && !headers.connection,
    'HTTP framing');

  let payload;
  try { payload = JSON.parse(body.toString('utf8')); }
  catch { throw new Error('Synthetic SES fixture failed JSON parsing'); }
  requireFixture(isDeepStrictEqual(payload, {
    FromEmailAddress: owner,
    Destination: { ToAddresses: [owner] },
    ReplyToAddresses: [reply],
    ConfigurationSetName: configurationSet,
    EmailTags: [{ Name: 'posta_job', Value: jobId }, { Name: 'posta_attempt', Value: attemptId }],
    Content: { Simple: {
      Subject: { Data: subject, Charset: 'UTF-8' },
      Body: { Html: { Data: html, Charset: 'UTF-8' } },
      Headers: [
        { Name: 'List-Unsubscribe', Value: `<${appUrl}/u/${token}/one-click>` },
        { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' },
      ],
    } },
  }), 'payload verification');
  verifySignature(headers, body);

  const lines = [`POST ${path} HTTP/1.1`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)];
  lines.push('Connection: close', '', '');
  const bytes = Buffer.concat([Buffer.from(lines.join('\r\n'), 'ascii'), body]);
  requireFixture(bytes.length <= 8192, 'request size');
  return bytes;
}

// Capture the signed HTTP request before any I/O and abort the SDK operation.
export async function prepareSyntheticSesRequest(attemptId) {
  requireFixture(typeof attemptId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(attemptId), 'attempt');
  const stopped = new Error('Synthetic SES capture stopped before I/O');
  let captures = 0;
  let bytes;
  const sesClient = new SESv2Client({
    region, endpoint: `https://${host}`, credentials: async () => ({ ...credentials }), defaultsMode: 'standard',
    ignoreConfiguredEndpointUrls: true, useFipsEndpoint: false, useDualstackEndpoint: false,
    authSchemePreference: ['sigv4'], userAgentAppId: '', defaultUserAgentProvider: async () => [],
    maxAttempts: 1, retryMode: 'standard', retryStrategy: singleAttemptRetryStrategy,
    requestHandler: {
      async handle(request) {
        captures++;
        requireFixture(captures === 1, 'capture count');
        bytes = serializeRequest(request, attemptId);
        throw stopped;
      },
    },
  });
  try {
    const delivery = createDeliveryCore({
      APP_URL: appUrl, VERIFIED_SENDER_EMAIL: owner, SES_CONFIGURATION_SET: configurationSet,
    }, {
      mode: 'ses', owner, status: () => ({ ready: false, testReady: true }), remaining: () => 1,
      refresh() { throw new Error('Synthetic SES fixture has no diagnostics refresh'); },
    }, { sesClient });
    const job = { id: jobId, email: owner, mode: 'ses-test', sender: JSON.stringify({ address: owner }),
      reply_to: reply, subject, html, token };
    try { await delivery.sendV2(captureAttemptDelivery(job, attemptId)); }
    catch (error) {
      if (error !== stopped) throw error;
      requireFixture(captures === 1 && Buffer.isBuffer(bytes), 'capture result');
      return bytes;
    }
    throw new Error('Synthetic SES fixture unexpectedly completed the send');
  } finally { sesClient.destroy(); }
}
