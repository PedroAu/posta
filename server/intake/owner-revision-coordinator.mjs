// Standalone FD7 profiles. No fallback to the ordinary domain loop, no
// second reader on FD6 and no access to the sender's command channel.
import {types} from 'node:util';
import {campaignRevisionWriteOperation} from '../campaign-revision-write-contract.mjs';
import {campaignRevisionInspectOperation} from '../campaign-approval-inspection-contract.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {requireSynchronousGuard} from './guard-result.mjs';
import {consentDomainFailure} from './operational-consent-domain.mjs';
import {closeOperationalDomainChannel,runGuardedOperationalDomainRequestLoop,runGuardedOperationalDomainRequestOnce} from './operational-domain-channel.mjs';
import {abortOwnerRevisionWrite,assertClosedOwnerRevisionLiveSelection} from './operational-owner-revision-scope.mjs';
import {captureOwnerRevisionLiveSelection} from './owner-revision-selection.mjs';
import {
  inspectPinnedOwnerRevision,loginPinnedOwnerRevision,loginPinnedOwnerSession,logoutPinnedOwnerSession,
  verifyPinnedOwnerRevisionLive,writePinnedOwnerRevision,writePinnedOwnerSessionRevision,
} from './owner-revision-pinned.mjs';
import {assertOwnerSessionSelection} from './owner-session-snapshot.mjs';

export function runPinnedOwnerRevisionRequests(channel,session,client,input) {
  return runInspection(channel,session,client,input,runGuardedOperationalDomainRequestLoop);
}

export function runPinnedOwnerRevisionInspectionOnce(channel,session,client,input) {
  return runInspection(channel,session,client,input,runGuardedOperationalDomainRequestOnce);
}

async function runInspection(channel,session,client,input,run) {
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
    await run(channel,request => {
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
export function runPinnedOwnerRevisionWrite(channel,session,client,input) {
  return runMutation(channel,session,client,input,runGuardedOperationalDomainRequestLoop,
    campaignRevisionWriteOperation,writePinnedOwnerRevision);
}

export function runPinnedOwnerRevisionWriteOnce(channel,session,client,input) {
  return runMutation(channel,session,client,input,runGuardedOperationalDomainRequestOnce,
    campaignRevisionWriteOperation,writePinnedOwnerRevision);
}

export async function runPinnedOwnerLogin(channel,session,client,input) {
  try {
    await runMutation(channel,session,client,input,runGuardedOperationalDomainRequestOnce,
      'auth.login',loginPinnedOwnerRevision);
  } catch {
    // A lost reply is not permission to replay the login on this pair.
    abortOwnerRevisionWrite(session);
    throw consentDomainFailure(503);
  }
}

// V5 login over the dedicated HTTP profile. The launcher supplies the verified
// profile and must pin the supervisor's charged HTTP-login pair: FD6 grants
// this login scope only after a confirmed FD9 charge for the same generation.
// A wrong password is therefore counted before its scope can open and abort.
// Its begin carries auth.login.v5, which the supervisor refuses on any
// ordinary pair, so a launcher that wires the wrong writer fails closed.
export async function runPinnedOwnerSessionLogin(channel,session,client,input,profile) {
  try {
    await runMutation(channel,session,client,input,runGuardedOperationalDomainRequestOnce,'auth.login',
      (pinned,dispatch,pair,request) => {
        // Capture happens synchronously inside the call, before the password is dropped.
        const pending = loginPinnedOwnerSession(pinned,dispatch,pair,profile,request);
        return pending.then(({cookie}) => Object.freeze({ok:true,
          cookie:Object.freeze({token:cookie.token,expiresAt:cookie.expiresAt})}));
      },
      selection => assertOwnerSessionSelection(profile,selection));
  } catch {
    abortOwnerRevisionWrite(session);
    throw consentDomainFailure(503);
  }
}

// V5 review or approval on a normal per-operation FD6 grant. The launcher
// supplies the profile derived from the pinned anchor and credential keys.
// One FD7 request per connection: a lost reply needs a fresh process.
export function runPinnedOwnerSessionRevisionWriteOnce(channel,session,client,input,profile) {
  return runMutation(channel,session,client,input,runGuardedOperationalDomainRequestOnce,
    campaignRevisionWriteOperation,
    (pinned,dispatch,pair,request) => writePinnedOwnerSessionRevision(pinned,dispatch,pair,profile,request),
    selection => assertOwnerSessionSelection(profile,selection));
}

// V5 logout on a normal per-operation FD6 grant. The reply carries no session
// data: the HTTP entry only clears the cookie after the confirmed revocation.
export async function runPinnedOwnerSessionLogoutOnce(channel,session,client,input,profile) {
  try {
    await runMutation(channel,session,client,input,runGuardedOperationalDomainRequestOnce,'auth.logout',
      (pinned,dispatch,pair,request) => logoutPinnedOwnerSession(pinned,dispatch,pair,profile,request)
        .then(result => {
          if (!result || typeof result.replayed !== 'boolean') throw consentDomainFailure(503);
          return Object.freeze({ok:true});
        }),
      selection => assertOwnerSessionSelection(profile,selection));
  } catch {
    abortOwnerRevisionWrite(session);
    throw consentDomainFailure(503);
  }
}

function discardPassword(payload) {
  if (!payload || typeof payload !== 'object' || types.isProxy(payload)) return;
  const field = Object.getOwnPropertyDescriptor(payload,'password');
  if (field?.configurable) Reflect.deleteProperty(payload,'password');
  else if (field?.writable) payload.password = '';
}

async function runMutation(channel,session,client,input,run,operation,handle,admit) {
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
    // Refuse a profile for another selection before reading any credential.
    if (admit) {
      admit(selection);
      check();
    }
    watch = setInterval(() => {
      try { session.check(); }
      catch {
        clearInterval(watch);
        closeOperationalDomainChannel(channel);
      }
    },25);
    await run(channel,request => {
      try {
        if (used || request.operation !== operation) throw consentDomainFailure(503);
        used = true;
        return handle(session,client,pair,request);
      } finally {
        // The pinned login synchronously captures its own validated request
        // before its first await. Drop the original FD7 reference immediately.
        if (operation === 'auth.login') discardPassword(request.payload);
      }
    },check);
  } finally {
    clearInterval(watch);
    closeOperationalDomainChannel(channel);
  }
}
