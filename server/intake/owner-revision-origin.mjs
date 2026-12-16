// Closed genesis observation only. The caller owns pinned connections, host
// artifacts and continuous exclusion. No reservation or recovery is attempted.
import { capturePlainData } from '../plain-data.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';
import { inspectOperationalV2DispatchHandover } from './operational-v2-dispatch-client.mjs';
import { assertClosedOwnerRevisionSelection } from './operational-owner-revision-scope.mjs';
import { captureOwnerRevisionSelection, verifyClosedOwnerRevisionCatalogue } from './owner-revision-catalogue.mjs';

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
  try {
    const data = exact(input, fields);
    const selection = captureOwnerRevisionSelection(data.selection);
    const source = exact(data.source, snapshotFields), target = exact(data.target, snapshotFields);
    const catalogue = {...data, selection, source, target};
    const check = () => {
      requireSynchronousGuard(data.assertFence(), message, false);
      assertClosedOwnerRevisionSelection(session, selection);
      const handover = inspectOperationalV2DispatchHandover(client, 'host');
      const status = client.status();
      if (handover !== data.verifiedHandover || handover.digest !== selection.originSha256 ||
          status.busy || status.uncertain || status.closed || status.channelBroken) fail();
    };
    check();
    const before = [version(source.db), version(target.db)];
    const stable = () => {
      check();
      if (version(source.db) !== before[0] || version(target.db) !== before[1]) fail();
    };
    // This audit authenticates the physical journal at the signed genesis.
    // No SQLite transaction spans a dispatch await.
    verifyClosedOwnerRevisionCatalogue(session, catalogue);
    stable();
    const head = data.verifiedHandover.payload.newGenesis;
    const payload = {expectedVersion:head.version, previousPosition:head.position, previousCommitment:head.commitment};
    for (const observe of [client.observeHead, client.observeFinalization]) {
      const outcome = await observe(payload);
      stable();
      if (outcome.transport !== 'RESPONSE_RECEIVED' || outcome.remoteState !== 'CONFIRMED') fail();
    }
    const report = verifyClosedOwnerRevisionCatalogue(session, catalogue);
    stable();
    // Point-in-time observations do not grant ongoing authority or admission.
    return Object.freeze({...report, authorityHeadObserved:true, finalizationObserved:true});
  } catch { fail(); }
}
