// Standalone read-only entry. No fallback to the ordinary domain loop, no
// second reader on FD6 and no access to the sender's command channel.
import {campaignRevisionWriteOperation} from '../campaign-revision-write-contract.mjs';
import {campaignRevisionInspectOperation} from '../campaign-approval-inspection-contract.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {requireSynchronousGuard} from './guard-result.mjs';
import {consentDomainFailure} from './operational-consent-domain.mjs';
import {closeOperationalDomainChannel,runGuardedOperationalDomainRequestLoop} from './operational-domain-channel.mjs';
import {assertClosedOwnerRevisionLiveSelection} from './operational-owner-revision-scope.mjs';
import {captureOwnerRevisionLiveSelection} from './owner-revision-selection.mjs';
import {inspectPinnedOwnerRevision,verifyPinnedOwnerRevisionLive,writePinnedOwnerRevision} from './owner-revision-pinned.mjs';

export async function runPinnedOwnerRevisionRequests(channel, session, client, input) {
  let watch;
  try {
    const data = capturePlainData(input);
    const selection = captureOwnerRevisionLiveSelection(data.selection);
    const pair = Object.freeze({...data,selection});
    function check() {
      requireSynchronousGuard(pair.assertFence(),'owner revision unavailable',false);
      assertClosedOwnerRevisionLiveSelection(session,selection);
      return true;
    }
    check();
    // Refuse an unconfirmed or rewound store before reading the first request.
    await verifyPinnedOwnerRevisionLive(session,client,pair);
    check();
    watch = setInterval(() => {
      try { session.check(); }
      catch {
        clearInterval(watch);
        closeOperationalDomainChannel(channel);
      }
    },25);
    await runGuardedOperationalDomainRequestLoop(channel,request => {
      if (request.operation !== campaignRevisionInspectOperation) throw consentDomainFailure(403);
      return inspectPinnedOwnerRevision(session,client,pair,request);
    },check);
  } finally {
    clearInterval(watch);
    closeOperationalDomainChannel(channel);
  }
}

// Dedicated one-operation FD7 profile. A second request needs a fresh
// connection and witness bindings, even if the first result was lost.
export async function runPinnedOwnerRevisionWrite(channel,session,client,input) {
  let watch;
  try {
    const data = capturePlainData(input);
    const selection = captureOwnerRevisionLiveSelection(data.selection);
    const pair = Object.freeze({...data,selection});
    let used = false;
    function check() {
      requireSynchronousGuard(pair.assertFence(),'owner revision unavailable',false);
      assertClosedOwnerRevisionLiveSelection(session,selection);
      return true;
    }
    if (session.report.mode !== 'normal') throw consentDomainFailure(503);
    check();
    watch = setInterval(() => {
      try { session.check(); }
      catch {
        clearInterval(watch);
        closeOperationalDomainChannel(channel);
      }
    },25);
    await runGuardedOperationalDomainRequestLoop(channel,request => {
      if (used || request.operation !== campaignRevisionWriteOperation) throw consentDomainFailure(503);
      used = true;
      return writePinnedOwnerRevision(session,client,pair,request);
    },check);
  } finally {
    clearInterval(watch);
    closeOperationalDomainChannel(channel);
  }
}
