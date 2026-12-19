// 0.2.1 lote E2. The real sender runtime and SDK produce the signed request;
// they own no outbound socket and only hand one frame to the TLS writer.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { runOwnerSesRuntime } from '../../scripts/owner-ses-runtime.mjs';
import { createOwnerSesChannelFixture } from '../../server/intake/operational-owner-ses-channel.mjs';
import { createOwnerSesWriterHandoff } from '../../server/intake/operational-owner-ses-first-write.mjs';

assert.equal(process.env.NODE_ENV, 'test');
const [scenario, handoffFd, globalPath, coordinatorPid, jobId, attemptId] = process.argv.slice(2);
const region = 'us-east-2', accountId = '123456789012';
const ownerEmail = 'owner@example.invalid', sender = 'sender@example.invalid';
const iam = 'arn:aws:iam::' + accountId + ':role/';
const topicArn = 'arn:aws:sns:' + region + ':' + accountId + ':Fixture';
const config = {
  protocol: 'POSTA_OWNER_SES_CONFIG_V1', senderRoleArn: iam + 'OwnerSender',
  diagnostics: {
    protocol: 'POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2', installationId: 'fixture', generationId: 'generation',
    epochId: 'epoch', tenantId: 'tenant', sender, region, accountId, roleArn: iam + 'DiagnosticsReadOnly',
    identity: 'example.invalid', configurationSet: 'owner-test', topicArn,
    subscriptionArn: topicArn + ':00000000-0000-4000-8000-000000000000',
    appUrl: 'https://posta.example.invalid', ownerEmail, sendEnabled: false, testEnabled: true, providerMode: 'ses',
  },
};
const credentials = {
  accessKeyId: 'ASIA' + 'A'.repeat(16), secretAccessKey: 'A'.repeat(40),
  sessionToken: 'syntheticOnly', expiration: new Date(Date.now() + 120000).toISOString(),
};
const job = {
  id: jobId, tenant: 'tenant', campaign: 'campaign', contact: 'contact', email: ownerEmail,
  mode: 'ses-test', status: 'processing', token: '1'.repeat(64), html: '<p>Teste local</p>',
  subject: '[TESTE INTERNO] Local', created: new Date().toISOString(),
  sender: JSON.stringify({ name: 'Empresa', address: sender }), reply_to: sender,
};

// The coordinator, a different process, must hold the global flock. Read
// only: this process never opens the global lock file.
const globalInode = String(statSync(globalPath).ino);
function globalHeldByCoordinator() {
  const held = readFileSync('/proc/locks', 'ascii').split('\n').some(line => {
    const match = /^\d+: FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s+0\s+EOF$/.exec(line.trim());
    return match !== null && match[1] === coordinatorPid && match[2] === globalInode;
  });
  return held === true;
}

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

const fixture = createOwnerSesWriterHandoff({ handoffFd: Number(handoffFd), assertFence: globalHeldByCoordinator });
let second;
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
  createSes: options => {
    const handler = options.requestHandler;
    const requestHandler = scenario !== 'second-call' ? handler : {
      handle(request, handleOptions) {
        const first = handler.handle(request, handleOptions);
        // Same request, same handler: refused before any second frame.
        second = handler.handle(request, handleOptions);
        return first;
      },
      destroy() { handler.destroy(); },
    };
    return new SESv2Client({
      ...options, requestHandler, defaultsMode: 'standard', authSchemePreference: ['sigv4'], userAgentAppId: '',
      defaultUserAgentProvider: async () => [], disableClockSkewCorrection: true,
    });
  },
}, abort.signal, fixture), /owner SES service unavailable/);
assert.equal(frames.length, 2);
assert.equal(frames[1].providerId, null);
if (scenario === 'second-call') await assert.rejects(second, /owner SES first write unavailable/);
else assert.equal(second, undefined);
