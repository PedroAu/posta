// Separate single-use service. Never compose a sender in the coordinator,
// diagnostics process or web application.
import {SESv2Client} from '@aws-sdk/client-sesv2';
import {STSClient} from '@aws-sdk/client-sts';
import {loadOwnerSesMaterial} from '../server/intake/operational-owner-ses-material.mjs';
import {loadOwnerSesServiceChannel,closeOwnerSesChannel} from '../server/intake/operational-owner-ses-channel.mjs';
import {runOwnerSesRuntime} from './owner-ses-runtime.mjs';

const controller = new AbortController();
let channel;
function stop() {
  controller.abort();
  if (channel) closeOwnerSesChannel(channel);
}
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
try {
  if (process.env.POSTA_INTAKE_ROLE !== 'owner-ses') throw new Error('role unavailable');
  const material = loadOwnerSesMaterial();
  channel = loadOwnerSesServiceChannel(material.config);
  await runOwnerSesRuntime(channel,material,{
    createSts:options => new STSClient(options),
    createSes:options => new SESv2Client(options),
  },controller.signal);
} catch {
  // Neither exception strings nor request/response material belong in logs.
  process.stderr.write('{"ownerSes":"unavailable"}\n');
  process.exitCode = 1;
} finally {
  process.removeListener('SIGTERM',stop);
  process.removeListener('SIGINT',stop);
  stop();
}
