// Closed point-in-time observation only. The caller owns pinned connections, host
// artifacts and continuous exclusion. No reservation or recovery is attempted.
import { capturePlainData } from '../plain-data.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';
import { inspectOperationalV2DispatchHandover } from './operational-v2-dispatch-client.mjs';
import { assertClosedOwnerRevisionSelection, assertClosedOwnerRevisionLiveSelection } from './operational-owner-revision-scope.mjs';
import { captureOwnerRevisionLiveSelection } from './owner-revision-selection.mjs';
import { captureOwnerRevisionSelection, verifyClosedOwnerRevisionCatalogue, inspectOwnerRevisionHead } from './owner-revision-catalogue.mjs';

const message = 'Origem da revisão do titular indisponível.';
const fail = () => { throw new Error(message); };
const fields = ['selection', 'source', 'target', 'verifiedHandover', 'finalizationBytes', 'assertFence'];
const snapshotFields = ['db', 'anchorBytes', 'integrityKey', 'mainDev', 'mainIno'];

function exact(input, keys) {
  const value = capturePlainData(input, keys);
  if (Object.keys(value).length !== keys.length) fail();
  return value;
}

function version(db) {
  if (db.isTransaction !== false || db.prepare('PRAGMA query_only').get().query_only !== 1) fail();
  return [db.prepare('PRAGMA main.data_version').get().data_version,
    db.prepare('SELECT total_changes() AS n').get().n].join('/');
}

// The V2 client authenticates a new request UUID, body digest, identity and
// reply for each RPC. Never accept a caller-provided result or reuse a report.
export async function verifyClosedOwnerRevisionOrigin(session, client, input) {
  return observeOrigin(session, client, input, false);
}

// Internal logical audit only. The caller checks the active DB handle, sidecars
// and authentication key, and must hold the same fence across both RPCs.
export async function verifyClosedOwnerRevisionLiveOrigin(session, client, input) {
  return observeOrigin(session, client, input, true);
}

export function verifyOwnerSessionOrigin(session,client,input,profile) {
  if (!profile) fail();
  return observeOrigin(session,client,input,true,profile);
}

async function observeOrigin(session, client, input, live, profile) {
  try {
    const {activeDb, authKey, ...data} = exact(input, live ? [...fields, 'activeDb', 'authKey'] : fields);
    const liveSelection = live && captureOwnerRevisionLiveSelection(data.selection);
    const selection = live ? liveSelection.archive : captureOwnerRevisionSelection(data.selection);
    const source = exact(data.source, snapshotFields), target = exact(data.target, snapshotFields);
    const catalogue = {...data, selection, source, target};
    const check = () => {
      requireSynchronousGuard(data.assertFence(), message, false);
      if (live) assertClosedOwnerRevisionLiveSelection(session, liveSelection);
      else assertClosedOwnerRevisionSelection(session, selection);
      const handover = inspectOperationalV2DispatchHandover(client, 'host');
      const status = client.status();
      if (handover !== data.verifiedHandover || handover.digest !== selection.originSha256 ||
          status.busy || status.uncertain || status.closed || status.channelBroken) fail();
    };
    check();
    const databases = [source.db, target.db];
    if (live) databases.push(activeDb);
    const before = databases.map(version);
    const stable = () => {
      check();
      if (databases.some((db, i) => version(db) !== before[i])) fail();
    };
    // This audit authenticates the physical journal at the signed genesis.
    // No SQLite transaction spans a dispatch await.
    verifyClosedOwnerRevisionCatalogue(session, catalogue, profile);
    stable();
    const auditLive = () => inspectOwnerRevisionHead(target, activeDb, session, liveSelection, authKey, () => {
      requireSynchronousGuard(data.assertFence(), message, false);
      assertClosedOwnerRevisionLiveSelection(session, liveSelection);
      return true;
    },false,profile);
    const head = live ? await auditLive() : data.verifiedHandover.payload.newGenesis;
    stable();
    const payload = {expectedVersion:head.version, previousPosition:head.position, previousCommitment:head.commitment};
    for (const observe of [client.observeHead, client.observeFinalization]) {
      const outcome = await observe(payload);
      stable();
      if (outcome.transport !== 'RESPONSE_RECEIVED' || outcome.remoteState !== 'CONFIRMED') fail();
    }
    const report = verifyClosedOwnerRevisionCatalogue(session, catalogue, profile);
    stable();
    if (live) {
      const current = await auditLive();
      stable();
      if (['version','position','commitment','snapshot'].some(field => current[field] !== head[field])) fail();
    }
    // Point-in-time observations do not grant ongoing authority or admission.
    const observed = {...report, authorityHeadObserved:true, finalizationObserved:true};
    return Object.freeze(live ? {...observed, genesisOnly:false, headPosition:head.position, headVersion:head.version} : observed);
  } catch { fail(); }
}
