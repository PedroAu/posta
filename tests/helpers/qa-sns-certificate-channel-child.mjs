import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMainV3Fixture, createMainV3Supervisor, createMainV3Diagnostics } from './operational-main-v3-fixture.mjs';
import { assertOperationalMainCoordinatorContext } from '../../server/intake/operational-main-coordinator-context-engine.mjs';
import { resolveOperationalSupervisorMode, closeOperationalSupervisorSession } from '../../server/intake/operational-supervisor-scope.mjs';
import { closeProviderDiagnosticsChannel } from '../../server/intake/operational-provider-diagnostics-channel.mjs';
import { createOperationalSnsCertificateMaterialFixture, closeOperationalSnsCertificateMaterial } from '../../server/intake/operational-sns-certificate-material.mjs';
import { createOperationalSnsCertificateChannelFixture, assertOperationalSnsCertificateChannel, closeOperationalSnsCertificateChannel, fetchOperationalSnsCertificate } from '../../server/intake/operational-sns-certificate-channel.mjs';
import { encodeSnsCertificateFrame } from '../../server/intake/sns-certificate-contract.mjs';

const mode = process.argv[2];
if (process.env.NODE_ENV !== 'test') throw new Error('Fixture only');
const f = await createMainV3Fixture();
let context, session, diagnostics, material, channel;
try {
  context = await f.load(); session = createMainV3Supervisor(context, 'normal', true, true);
  diagnostics = createMainV3Diagnostics(context); await resolveOperationalSupervisorMode(session, context);
  const identity = assertOperationalMainCoordinatorContext(context), directory = join(f.root, 'qa-certificate');
  mkdirSync(directory, { mode: 0o700 });
  const config = { protocol: 'POSTA_SNS_CERTIFICATE_CONFIG_V1', ...Object.fromEntries(['installationId', 'tenantId', 'storeId', 'generationId', 'epochId', 'policyVersion'].map(key => [key, identity[key]])), region: diagnostics.config.region, mainAnchorSha256: createHash('sha256').update(readFileSync(join(f.credentialDirectory, 'posta-intake-main-anchor'))).digest('hex') };
  const raw = encodeSnsCertificateFrame(config, 8192);
  writeFileSync(join(directory, 'posta-sns-certificate-config'), raw, { mode: 0o400 });
  writeFileSync(join(directory, 'posta-sns-certificate-config-sha256'), `${createHash('sha256').update(raw).digest('hex')}\n`, { mode: 0o400 });
  material = createOperationalSnsCertificateMaterialFixture({ directory, uid: process.getuid(), gid: process.getgid() });
  channel = createOperationalSnsCertificateChannelFixture(33, context, session, material, diagnostics.config);
  assert.throws(() => assertOperationalSnsCertificateChannel({ ...channel }));
  console.log(JSON.stringify({ ready: true }));
  const url = 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-qa.pem';
  const controller = new AbortController();
  const pending = fetchOperationalSnsCertificate(channel, url, { redirect: 'error', signal: controller.signal });
  if (mode === 'busy') {
    await assert.rejects(fetchOperationalSnsCertificate(channel, url, { redirect: 'error', signal: new AbortController().signal }));
    const response = await pending;
    assert.equal(await response.text(), 'fixture');
    assertOperationalSnsCertificateChannel(channel);
  } else {
    if (mode === 'abort') setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending);
    assert.throws(() => assertOperationalSnsCertificateChannel(channel));
    await assert.rejects(fetchOperationalSnsCertificate(channel, url, { redirect: 'error', signal: new AbortController().signal }));
  }
  assert.equal(f.calls.filter(value => value === 'reserve').length, 0);
  console.log(JSON.stringify({ mode, passed: true, reserves: 0, ack: false, send: false }));
} finally {
  if (channel) closeOperationalSnsCertificateChannel(channel);
  if (material) closeOperationalSnsCertificateMaterial(material);
  if (diagnostics) closeProviderDiagnosticsChannel(diagnostics.channel);
  if (session) closeOperationalSupervisorSession(session);
  context?.close(); await f.close();
}
