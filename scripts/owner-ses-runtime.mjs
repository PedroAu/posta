// Private composition of the isolated sender. The entry binds SDK factories,
// credential material and the service endpoint. None are caller-selectable.
import {GetCallerIdentityCommand} from '@aws-sdk/client-sts';
import {capturePlainData} from '../server/plain-data.mjs';
import {captureAttemptDelivery} from '../server/attempt-delivery-binding.mjs';
import {createDeliveryCore} from '../server/delivery-core.mjs';
import {singleAttemptRetryStrategy} from '../server/intake/single-attempt-retry.mjs';
import {captureOwnerSesConfig, captureOwnerSesJob, captureOwnerSesAttemptId} from '../server/intake/owner-ses-contract.mjs';
import {assertOwnerSesServiceChannel, assertOwnerSesServiceHandoff, closeOwnerSesChannel, runOwnerSesServiceLoop, waitForOwnerSesShutdown} from '../server/intake/operational-owner-ses-channel.mjs';
import {createOwnerSesFirstWriteHandler} from '../server/intake/operational-owner-ses-first-write.mjs';

const unavailable = () => new Error('owner SES service unavailable');
const sendBudget = 12000;

function captureTemporaryCredentials(input) {
  const keys = ['accessKeyId','secretAccessKey','sessionToken','expiration'];
  const data = capturePlainData(input,keys);
  if (!keys.every(key => typeof data[key] === 'string') ||
      !/^ASIA[A-Z0-9]{16}$/.test(data.accessKeyId) || !/^[A-Za-z0-9/+=]{40}$/.test(data.secretAccessKey) ||
      !/^[A-Za-z0-9/+=]{1,8192}$/.test(data.sessionToken) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(data.expiration)) throw unavailable();
  const expires = Date.parse(data.expiration);
  const now = Date.now();
  const started = performance.now();
  const canonical = data.expiration.includes('.') ? data.expiration : data.expiration.slice(0,-1)+'.000Z';
  if (!Number.isSafeInteger(expires) || new Date(expires).toISOString() !== canonical) throw unavailable();
  function assertValid() {
    const wall = Date.now(), elapsed = performance.now()-started;
    if (elapsed < 0 || wall < now || Math.max(wall,now+elapsed)+sendBudget >= expires) throw unavailable();
  }
  assertValid();
  return {
    assertValid,
    async credentials() {
      assertValid();
      return {...data,expiration:new Date(expires)};
    },
  };
}

function verifyPrincipal(result, config) {
  const account = config.diagnostics.accountId;
  const role = config.senderRoleArn.split('/').at(-1);
  const prefix = 'arn:aws:sts::'+account+':assumed-role/'+role+'/';
  if (result?.$metadata?.httpStatusCode !== 200 || result.Account !== account ||
      typeof result.Arn !== 'string' || !result.Arn.startsWith(prefix) ||
      !/^[A-Za-z0-9_+=,.@-]{2,64}$/.test(result.Arn.slice(prefix.length))) throw unavailable();
}

const runtimes = new WeakSet();
export async function runOwnerSesRuntime(channel, material, factories, signal, firstWriteFixture) {
  if (!channel || typeof channel !== 'object' || runtimes.has(channel)) throw unavailable();
  runtimes.add(channel);
  try {
    try { await runOnce(channel,material,factories,signal,firstWriteFixture); }
    finally { await waitForOwnerSesShutdown(channel,signal); }
  } catch { throw unavailable(); }
  finally { closeOwnerSesChannel(channel); }
}

async function runOnce(channel, material, factories, signal, firstWriteFixture) {
  let sts, ses, handler;
  try {
    const config = captureOwnerSesConfig(material.config);
    assertOwnerSesServiceChannel(channel,config);
    const {diagnostics:policy} = config;
    const {credentials,assertValid} = captureTemporaryCredentials(material.credentials);
    const options = service => ({
      credentials, region:policy.region, endpoint:'https://'+service+'.'+policy.region+'.amazonaws.com',
      ignoreConfiguredEndpointUrls:true, useFipsEndpoint:false, useDualstackEndpoint:false,
      maxAttempts:1, retryStrategy:singleAttemptRetryStrategy,
      requestHandler:{connectionTimeout:3000,requestTimeout:10000},
    });
    signal.throwIfAborted();
    sts = factories.createSts(options('sts'));
    const principal = await sts.send(new GetCallerIdentityCommand({}), {
      abortSignal:AbortSignal.any([signal,AbortSignal.timeout(sendBudget)]),
    });
    verifyPrincipal(principal,config);
    signal.throwIfAborted();
    assertValid();
    assertOwnerSesServiceChannel(channel,config);
    // The FD34 permit authorizes serialization. The first-write handler also
    // needs a fresh proof from a live coverage channel.
    let permit, consumed = false;
    handler = createOwnerSesFirstWriteHandler(policy.region, () => {
      if (!permit || !consumed) throw unavailable();
      assertValid();
      signal.throwIfAborted();
      assertOwnerSesServiceHandoff(channel,config);
      return permit;
    }, firstWriteFixture);
    ses = factories.createSes({...options('email'),requestHandler:handler});
    const authorization = {
      mode:'ses', owner:policy.ownerEmail, remaining:() => Number(!!permit && !consumed),
      refresh() { throw unavailable(); },
      status(user) {
        assertValid();
        signal.throwIfAborted();
        return {ready:false, testReady:!!permit && !consumed && user.email === policy.ownerEmail};
      },
    };
    const delivery = createDeliveryCore({
      APP_URL:policy.appUrl, VERIFIED_SENDER_EMAIL:policy.sender, SES_CONFIGURATION_SET:policy.configurationSet,
    }, authorization, {sesClient:{
      async send(command, options) {
        if (!permit || consumed) throw unavailable();
        consumed = true;
        assertValid();
        signal.throwIfAborted();
        const response = await ses.send(command,{abortSignal:AbortSignal.any([signal,options.abortSignal])});
        if (response?.$metadata?.httpStatusCode !== 200) throw unavailable();
        return response;
      },
    }});
    await runOwnerSesServiceLoop(channel, async (job, id) => {
      if (permit || consumed) throw unavailable();
      const captured = captureOwnerSesJob(job,config);
      const attempt = captureOwnerSesAttemptId(id);
      assertValid();
      signal.throwIfAborted();
      permit = Object.freeze({installationId:policy.installationId,generationId:policy.generationId,
        epochId:policy.epochId,attemptId:attempt,jobId:captured.id});
      try { return await delivery.sendV2(captureAttemptDelivery(captured,attempt)); }
      finally { permit = undefined; }
    });
  } finally {
    try { ses?.destroy(); } finally {
      try { handler?.destroy(); } finally { sts?.destroy(); }
    }
  }
}
