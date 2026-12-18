// The launcher selects a fixed entry point and owns the pinned MAIN files,
// provenance, FD25 and FD34. No request can select a different profile.
import {closeSync, fstatSync, readFileSync} from 'node:fs';
import {isDeepStrictEqual, types} from 'node:util';
import {capturePlainData} from '../plain-data.mjs';
import {consentDomainFailure} from './operational-consent-domain.mjs';
import {closeOperationalDomainChannel, loadOperationalDomainCoordinatorChannel} from './operational-domain-channel.mjs';
import {
  abortOwnerRevisionWrite, assertClosedOwnerRevisionLiveSelection,
  negotiateClosedOwnerRevisionLive, negotiateOwnerRevisionWrite,
} from './operational-owner-revision-scope.mjs';
import {loadOperationalV2CoordinatorWitnessSession} from './operational-v2-coordinator-witness-session.mjs';
import {
  assertOperationalV2DispatchClient, closeOperationalV2DispatchChannel,
  createOperationalV2DispatchClient, loadOperationalV2DispatchChannel,
} from './operational-v2-dispatch-client.mjs';
import {
  runPinnedOwnerLogin, runPinnedOwnerRevisionInspectionOnce, runPinnedOwnerRevisionWriteOnce,
  runPinnedOwnerSessionLogin, runPinnedOwnerSessionLogoutOnce, runPinnedOwnerSessionRevisionWriteOnce,
} from './owner-revision-coordinator.mjs';
import {captureOwnerRevisionLiveSelection} from './owner-revision-selection.mjs';
import {closeOwnerSessionProfile, openOwnerSessionProfile} from './owner-session-profile.mjs';
import {parseStrictJson} from './strict-json.mjs';

let claimed = false;
const fail = () => { throw consentDomainFailure(503); };

function production() {
  if (claimed || process.platform !== 'linux' || process.argv.length !== 1 ||
      process.env.NODE_ENV !== 'production' || process.env.POSTA_TEST_SLICE !== undefined ||
      process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.POSTA_INTAKE_ROLE !== 'coordinator' ||
      process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
      !/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? '') ||
      process.env.POSTA_AUTHORITY_V2_CHANNEL !== '1' || process.env.POSTA_WITNESS_OBSERVE_FD !== '24' ||
      process.env.POSTA_COORDINATOR_ANCHOR_FD !== '25' ||
      process.env.CREDENTIALS_DIRECTORY !== '/run/credentials/posta-intake-coordinator.service' ||
      process.getuid() <= 0 || process.getgid() <= 0 ||
      process.getuid() !== process.geteuid() || process.getgid() !== process.getegid()) fail();
}

function socket(fd) {
  const stat = fstatSync(fd,{bigint:true});
  const flags = /^flags:\s+([0-7]+)$/m.exec(readFileSync('/proc/self/fdinfo/'+fd,'ascii'));
  if (!stat.isSocket() || !flags || !(Number.parseInt(flags[1],8) & 0o4000)) fail();
  return stat;
}

function exact(value,fields) {
  const data = capturePlainData(value,fields);
  if (Object.keys(data).length !== fields.length) fail();
  return data;
}

// Snapshot all mutable launcher material before the first await. The existing
// pinned verifier authenticates the bytes and rechecks each descriptor/path.
// V5 carries the two session keys the launcher read from its credentials and
// has no authFingerprintKey. The keys never enter the pinned verifier input.
// Only an entry with a V5 handler accepts them; the anchor must still match.
function snapshot(input,selection,buffers,keyed) {
  const base = ['active','target','source','selection','provenance','finalizationBytes'];
  const v5 = keyed && Object.hasOwn(capturePlainData(input),'issueKey');
  const data = exact(input,v5 ? [...base,'issueKey','lookupKey'] : [...base,'authFingerprintKey']);
  if (!isDeepStrictEqual(selection,captureOwnerRevisionLiveSelection(data.selection))) fail();
  const provenance = exact(data.provenance,['link','seal']);
  const descriptors = new Set([6,7,23,24,25,34]);
  function copy(value,minimum = 32,maximum = minimum) {
    if (types.isProxy(value) || !Buffer.isBuffer(value) || value.length < minimum || value.length > maximum) fail();
    // Never place a key on the shared Node allocation pool.
    const bytes = Buffer.alloc(value.length);
    bytes.set(value);
    buffers.push(bytes);
    return bytes;
  }
  function file(input, archive = false) {
    const fields = archive ? ['fd','path','anchorBytes','integrityKey'] : ['fd','path'];
    const item = exact(input,fields);
    if (!Number.isSafeInteger(item.fd) || item.fd < 3 || descriptors.has(item.fd) ||
        typeof item.path !== 'string' || !item.path.startsWith('/') || item.path.includes('\0')) fail();
    descriptors.add(item.fd);
    if (!archive) return item;
    return Object.freeze({...item, anchorBytes:copy(item.anchorBytes,1,16384), integrityKey:copy(item.integrityKey)});
  }
  const pair = {
    selection, active:file(data.active), target:file(data.target,true), source:file(data.source,true),
    provenance:Object.freeze({link:file(provenance.link), seal:file(provenance.seal)}),
    finalizationBytes:copy(data.finalizationBytes,1,65536),
  };
  if (!v5) return {pair:{...pair, authFingerprintKey:copy(data.authFingerprintKey)}};
  return {pair, v5, issueKey:copy(data.issueKey), lookupKey:copy(data.lookupKey)};
}

// A V5 anchor never runs a V4 writer or the V2 reader. Only a parsable anchor
// can be classified here; anything else is left to the pinned verifier.
function v5Anchor(bytes) {
  let anchor;
  try { anchor = parseStrictJson(bytes,{maxBytes:16384,maxDepth:4}); }
  catch { return false; }
  return !!anchor && typeof anchor === 'object' &&
    (Object.hasOwn(anchor,'sessionProfile') || anchor.protocol === 'POSTA_INTAKE_MAIN_ANCHOR_V5');
}

async function run(handoff,materials,negotiate,serve,serveV5) {
  const write = negotiate === negotiateOwnerRevisionWrite;
  const buffers = [];
  let watch, scope, session, witness, transport, client, domain, closing, profile;
  let failed = true;
  function assertFence() {
    if (closing) fail();
    session.check();
    if (client) assertOperationalV2DispatchClient(client,'host');
    return true;
  }
  function revoke() {
    if (!scope) return;
    if (write && session) return abortOwnerRevisionWrite(session);
    // V2 has no write capability to abort. Only close the original FD6,
    // including during a failed negotiation before a session was returned.
    const current = fstatSync(6,{bigint:true});
    if (current.isSocket() && current.dev === scope.dev && current.ino === scope.ino) closeSync(6);
  }
  function stop() {
    closing ??= Promise.allSettled([
      (async () => { if (domain) closeOperationalDomainChannel(domain); })(),
      (async () => revoke())(),
      (async () => {
        if (client) await client.closeAndWait();
        else if (transport) await closeOperationalV2DispatchChannel(transport);
      })(),
      (async () => { if (witness) await witness.close(); })(),
    ]);
    return closing;
  }
  try {
    production();
    const fields = ['identity','selection','launcherRequestId','launcherSha256'];
    const launcher = exact(handoff,write ? [...fields,'mode','recoveryRequestSha256'] : fields);
    if (write && (launcher.mode !== 'normal' || launcher.recoveryRequestSha256 !== null)) fail();
    const identity = capturePlainData(launcher.identity);
    const selection = captureOwnerRevisionLiveSelection(launcher.selection);
    const {pair:data,v5,issueKey,lookupKey} = snapshot(materials,selection,buffers,!!serveV5);
    // A V5-only entry (logout) has no V4 writer, and V4 material under a V5
    // anchor never selects the V4 writer: refuse both before FD6 is claimed.
    if (!v5 && (!serve || v5Anchor(data.target.anchorBytes))) fail();
    // The profile is derived from the pinned anchor and the credential keys,
    // never from the caller. It checks both key digests against the anchor.
    if (v5) profile = openOwnerSessionProfile({anchorBytes:data.target.anchorBytes,selection,issueKey,lookupKey});
    const fd = socket(6);
    if (identity.scopeInode !== Number(fd.ino) || identity.coordinatorInvocationId !== process.env.INVOCATION_ID ||
        identity.bootId !== readFileSync('/proc/sys/kernel/random/boot_id','ascii').trim()) fail();
    claimed = true;
    scope = fd;
    process.once('SIGTERM',stop);
    process.once('SIGINT',stop);
    session = await negotiate({...launcher,identity,selection});
    assertFence();
    if (session.report.mode !== (write ? 'normal' : 'closed')) fail();
    assertClosedOwnerRevisionLiveSelection(session,selection);
    witness = loadOperationalV2CoordinatorWitnessSession();
    // A lost scope also cancels outstanding reads on FD24 and FD23,
    // including the inspection audit before the first domain request.
    watch = setInterval(() => {
      try { session.check(); } catch { stop(); }
    },25);
    const bindings = await witness.resolveBindings();
    assertFence();
    const {verifiedHandover} = witness.artifacts;
    transport = loadOperationalV2DispatchChannel();
    client = createOperationalV2DispatchClient({bindings,verifiedHandover,channel:transport});
    assertFence();
    socket(7);
    domain = loadOperationalDomainCoordinatorChannel();
    await (v5 ? serveV5 : serve)(domain,session,client,Object.freeze({...data,assertFence,verifiedHandover}),profile);
    assertFence();
    failed = false;
  } catch {
    // Never propagate a launcher, credential, authority or domain diagnostic.
  } finally {
    clearInterval(watch);
    const results = await stop();
    process.off('SIGTERM',stop);
    process.off('SIGINT',stop);
    if (profile) closeOwnerSessionProfile(profile);
    for (const bytes of buffers) bytes.fill(0);
    if (results.some(item => item.status === 'rejected')) failed = true;
  }
  if (failed) fail();
}

export async function runOwnerLoginRuntime(handoff,materials,...unexpected) {
  if (unexpected.length) fail();
  await run(handoff,materials,negotiateOwnerRevisionWrite,runPinnedOwnerLogin,runPinnedOwnerSessionLogin);
}

// V4 or V5 review/approval. V5 is chosen only by credential keys whose digests
// match the pinned anchor, never by the handoff or the FD7 request.
export async function runOwnerReviewRuntime(handoff,materials,...unexpected) {
  if (unexpected.length) fail();
  await run(handoff,materials,negotiateOwnerRevisionWrite,runPinnedOwnerRevisionWriteOnce,
    runPinnedOwnerSessionRevisionWriteOnce);
}

// V5 only: a V4 anchor or V4 materials are refused before FD6 is claimed.
export async function runOwnerLogoutRuntime(handoff,materials,...unexpected) {
  if (unexpected.length) fail();
  await run(handoff,materials,negotiateOwnerRevisionWrite,null,runPinnedOwnerSessionLogoutOnce);
}

export async function runOwnerInspectionRuntime(handoff,materials,...unexpected) {
  if (unexpected.length) fail();
  await run(handoff,materials,negotiateClosedOwnerRevisionLive,runPinnedOwnerRevisionInspectionOnce);
}
