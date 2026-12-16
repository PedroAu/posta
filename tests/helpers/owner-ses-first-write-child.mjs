import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { runOwnerSesRuntime } from '../../scripts/owner-ses-runtime.mjs';
import { createExperimentalCooperativeGlobalLock } from '../../server/intake/cooperative-global-lock.mjs';
import { createOwnerSesChannelFixture } from '../../server/intake/operational-owner-ses-channel.mjs';
import { createOwnerSesLocalFirstWrite } from '../../server/intake/operational-owner-ses-first-write.mjs';

assert.equal(process.env.NODE_ENV, 'test');
const region = 'us-east-2', accountId = '123456789012';
const ownerEmail = 'owner@example.invalid', sender = 'sender@example.invalid';
const iam = 'arn:aws:iam::' + accountId + ':role/';
const topicArn = 'arn:aws:sns:' + region + ':' + accountId + ':Fixture';
const config = {
  protocol: 'POSTA_OWNER_SES_CONFIG_V1', senderRoleArn: iam + 'OwnerSender',
  diagnostics: {
    protocol: 'POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2', installationId: 'fixture', generationId: 'generation',
    epochId: 'epoch', tenantId: 'tenant', sender, region, accountId, roleArn: iam + 'DiagnosticsReadOnly',
    identity: 'example.invalid', configurationSet: 'owner-test', topicArn, subscriptionArn: topicArn + ':' + randomUUID(),
    appUrl: 'https://posta.example.invalid', ownerEmail, sendEnabled: false, testEnabled: true, providerMode: 'ses',
  },
};
const credentials = {
  accessKeyId: 'ASIA' + 'A'.repeat(16), secretAccessKey: 'A'.repeat(40),
  sessionToken: 'syntheticOnly', expiration: new Date(Date.now() + 120000).toISOString(),
};
const job = {
  id: process.argv[5], tenant: 'tenant', campaign: 'campaign', contact: 'contact', email: ownerEmail,
  mode: 'ses-test', status: 'processing', token: '1'.repeat(64), html: '<p>Teste local</p>',
  subject: '[TESTE INTERNO] Local', created: new Date().toISOString(),
  sender: JSON.stringify({ name: 'Empresa', address: sender }), reply_to: sender,
};
const attemptId = process.argv[6];
const abort = new AbortController(), frames = [];
const channel = createOwnerSesChannelFixture({
  role: 'owner-ses', config,
  async read() {
    const request = { ...frames[0], requestId: '3'.repeat(64), attemptId, job };
    const order = [...Object.keys(request), ...Object.keys(job)].sort();
    const requestHash = createHash('sha256').update(JSON.stringify(request, order)).digest('hex');
    return { ...request, requestHash };
  },
  async write(frame) {
    frames.push(frame);
    if ('providerId' in frame) abort.abort();
  },
  close() {},
});
const lock = createExperimentalCooperativeGlobalLock({ directory: process.cwd() });
try {
  await lock.withGlobalLock(async (fence) => {
    const fixture = process.argv[2] === 'unconfigured' ? undefined : createOwnerSesLocalFirstWrite({
      controlFd: Number(process.argv[3]), outputFd: Number(process.argv[4]),
      key: Buffer.alloc(32, 42), head: '7'.repeat(64), assertFence: () => fence.assertHeld(),
    });
    await assert.rejects(runOwnerSesRuntime(channel, { config, credentials }, {
      createSts: () => ({
        async send(command) {
          assert.equal(command.constructor.name, 'GetCallerIdentityCommand');
          return {
            Account: accountId, Arn: 'arn:aws:sts::' + accountId + ':assumed-role/OwnerSender/test-session',
            $metadata: { httpStatusCode: 200 },
          };
        },
        destroy() {},
      }),
      createSes: options => new SESv2Client({
        ...options, defaultsMode: 'standard', authSchemePreference: ['sigv4'], userAgentAppId: '',
        defaultUserAgentProvider: async () => [], disableClockSkewCorrection: true,
      }),
    }, abort.signal, fixture), /owner SES service unavailable/);
    assert.equal(frames.length, 2);
    assert.equal(frames[1].providerId, null);
    fence.assertHeld();
  });
} finally {
  await lock.close();
}
