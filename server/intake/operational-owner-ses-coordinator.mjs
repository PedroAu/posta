// Private composition for the owner-only test. The currently closed supervisor
// profile has no intake exclusion capability and must not select this adapter.
import {capturedAttemptId} from '../attempt-delivery-binding.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {registerV2DeliveryAdapter} from '../v2-delivery-registry.mjs';
import {captureOwnerSesConfig,captureOwnerSesJob,captureOwnerSesAttemptId} from './owner-ses-contract.mjs';
import {assertOwnerSesCoordinatorChannel,requestOwnerSesDelivery} from './operational-owner-ses-channel.mjs';
import {currentOwnerTestDiagnostics} from './operational-provider-diagnostics-channel.mjs';
import {captureProviderDiagnosticsConfig} from './provider-diagnostics-contract.mjs';

const unavailable = () => new Error('owner SES coordinator unavailable');
const compositions = new WeakSet();

// A delivery registration alone can also represent an in-process test double.
// Only the exact private composition may participate in a host operation.
export function isOwnerSesCoordinator(value) {
  return compositions.has(value);
}

export function composeOwnerSesCoordinator(diagnostics, senderChannel, rawConfig, guard) {
  const {channel,config:raw} = capturePlainData(diagnostics,['channel','config']);
  const config = captureProviderDiagnosticsConfig(raw);
  const senderConfig = captureOwnerSesConfig(rawConfig);
  if (Object.keys(senderConfig.diagnostics).some(key => config[key] !== senderConfig.diagnostics[key])) throw unavailable();
  assertOwnerSesCoordinatorChannel(senderChannel,senderConfig);
  const gate = capturePlainData(guard,['hostId','withSendFence','verifySendFence','assertSendingAllowed']);
  if (typeof gate.hostId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(gate.hostId) ||
      [gate.withSendFence,gate.verifySendFence,gate.assertSendingAllowed].some(fn => typeof fn !== 'function')) throw unavailable();

  const owner = config.ownerEmail;
  function live() {
    assertOwnerSesCoordinatorChannel(senderChannel,senderConfig);
    return currentOwnerTestDiagnostics(channel,config);
  }
  const delivery = Object.freeze({
    mode:'ses', owner,
    status(user) {
      if (user?.email !== owner || user.demo !== false) throw unavailable();
      const observation = live();
      return Object.freeze({ready:false,sender:config.sender,region:config.region,identity:config.identity,
        testRecipient:owner,testReady:observation.testReady,testEnabled:config.testEnabled});
    },
    remaining:() => live().remaining,
    canSendNow:() => live().maxSendRate >= 1,
    async sendV2(job, recheck) {
      if (typeof recheck !== 'function') throw unavailable();
      const attempt = captureOwnerSesAttemptId(capturedAttemptId(job));
      const captured = captureOwnerSesJob(job,senderConfig);
      const observation = live();
      return requestOwnerSesDelivery(senderChannel,captured,attempt,() => {
        if (currentOwnerTestDiagnostics(channel,config) !== observation) throw unavailable();
        return recheck();
      });
    },
  });
  registerV2DeliveryAdapter(delivery.sendV2,Object.freeze({delivery,mode:delivery.mode,owner,
    sender:config.sender,appUrl:config.appUrl,configurationSet:config.configurationSet,hasClient:true}));
  const result = Object.freeze({channel,config,ownerTest:Object.freeze({...gate,delivery})});
  compositions.add(result);
  return result;
}
