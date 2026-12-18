// Pre-activation only. Both sealed SQLite files must already be under a
// continuous external writer fence. Never use immutable=1 on an active store.
import {createHash,randomBytes} from 'node:crypto';
import {inspectOwnerRevisionHead,verifyOwnerRevisionCatalogue,verifyOwnerSessionRecoveryCatalogue} from './owner-revision-catalogue.mjs';
import {campaignRevisionWriteOperation,captureCampaignRevisionWritePayload,campaignRevisionConflicts,
  encodeCampaignRevisionWriteReply} from '../campaign-revision-write-contract.mjs';
import {campaignRevisionRequestWindowEndInTransaction,executeCampaignRevisionReceiptInTransaction,
  inspectCampaignRevisionReceiptInTransaction} from '../campaign-revision-receipts.mjs';
import {operationalScheduleStore} from './operational-schedule-domain.mjs';
import {createOwnerRevisionRecoveryPermit,createOwnerRevisionRpcPermit} from './owner-revision-rpc-scope.mjs';
import {bindOwnerAuthRequest,bindOwnerRevisionRequest,bindOwnerSessionRequest} from './owner-revision-operation.mjs';
import {abortOwnerRevisionWrite,assertOwnerRevisionScope,beginOwnerRevisionScope,endOwnerRevisionScope} from './operational-owner-revision-scope.mjs';
import {dispatchOwnerRevisionRpc,inspectOperationalV2DispatchHandover} from './operational-v2-dispatch-client.mjs';
import {applyOperationalAuthRequest,discardOperationalAuthPassword,readOperationalLoginCandidate,
  verifyOperationalLoginPassword} from './operational-auth-domain.mjs';
import {authenticateOwnerRevisionJournalHead,closeFreshnessJournalVerifier,deriveOwnerRevisionJournalEntry,
  createMainCheckpointV2JournalHeadVerifier,deriveFreshnessJournalEntryCommitment} from './freshness-journal-verifier.mjs';
import {beginMainCheckpointV2Mutation,closeMainCheckpointV2Gateway,finishMainCheckpointV2Mutation,
  openMainCheckpointV2Gateway} from './main-checkpoint-v2-gateway.mjs';
import {fstatSync,lstatSync,readFileSync,readdirSync,realpathSync} from 'node:fs';
import {dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {capturePlainData} from '../plain-data.mjs';
import {captureOperationalAuthRequest,inspectOperationalAuthRequest,operationalAuthAuthorityId} from './operational-auth-domain.mjs';
import {campaignRevisionInspectOperation} from '../campaign-approval-inspection-contract.mjs';
import {consentDomainFailure} from './operational-consent-domain.mjs';
import {captureOperationalQueueRequest,inspectOperationalQueueRequest} from './operational-queue-domain.mjs';
import {requireSynchronousGuard} from './guard-result.mjs';
import {assertMainCheckpointV2AnchorBinding,canonicalMainCheckpointV2AnchorBytes,
  parseMainCheckpointAnchor} from './main-checkpoint-v2-anchor.mjs';
import {assertClosedOwnerRevisionSelection,assertClosedOwnerRevisionLiveSelection} from './operational-owner-revision-scope.mjs';
import {captureOwnerRevisionSelection,captureOwnerRevisionLiveSelection} from './owner-revision-selection.mjs';
import {assertOwnerRevisionMigrationFiles} from './owner-revision-provenance.mjs';
import {ownerSessionMarker,ownerSessionReference} from './owner-session-profile.mjs';
import {assertOwnerSessionSelection,bindOwnerSessionSnapshot} from './owner-session-snapshot.mjs';
import {applyOwnerLogin,applyOwnerLogout,discardPreparedOwnerLogin,inspectOwnerLogout,
  inspectPreparedOwnerLogin,ownerSessionExpiry,prepareOwnerLogin,requireOwnerSession} from './owner-session-domain.mjs';
import {verifyClosedOwnerRevisionOrigin,verifyClosedOwnerRevisionLiveOrigin,verifyOwnerSessionOrigin} from './owner-revision-origin.mjs';

const message = 'Cópias de revisão indisponíveis.';
const fail = () => { throw new Error(message); };
// Terminal V5 refusals decided under the trusted scope before any authority
// RPC or local effect. The scope ends normally; nothing is left to reconcile,
// so the caller gets 401 (invalid, expired or revoked session) or 409 (UUID
// already bound to another request) instead of a retryable 503.
const sessionRefused = Object.freeze({refused:401});
const requestRefused = Object.freeze({refused:409});
const terminalRefusal = outcome => outcome === sessionRefused || outcome === requestRefused;

// Time-independent V5 refusals read before any FD6 scope is opened, so a
// client that retries a revoked cookie or a reused UUID never takes a grant.
function earlySessionRefusal(db,profile,token,logoutId) {
  const reference = ownerSessionReference(profile,token);
  db.exec('BEGIN');
  try {
    if (logoutId !== undefined) {
      if (db.prepare('SELECT 1 FROM main.login_operations WHERE operation_id=?').get(logoutId)) return requestRefused;
      const prior = db.prepare('SELECT request_fingerprint FROM main.logout_operations WHERE operation_id=?').get(logoutId);
      // Same UUID and same cookie is a replay: the scoped path answers it.
      if (prior) return prior.request_fingerprint === reference ? null : requestRefused;
    }
    // A cookie already revoked by a logout can never authenticate again.
    if (db.prepare('SELECT 1 FROM main.logout_operations WHERE request_fingerprint=?').get(reference)) return sessionRefused;
    return null;
  } finally { db.exec('ROLLBACK'); }
}
const exact = (input,fields) => {
  const data = capturePlainData(input,fields);
  if (Object.keys(data).length !== fields.length) fail();
  return data;
};
const big = {bigint:true};
const fileFields = ['dev','ino','nlink','uid','gid','mode','size','ctimeNs','mtimeNs'];
const same = (a,b) => fileFields.every(k => a[k] === b[k]);

function checkAccess(fd,write = false) {
  const flags = /^flags:\s+([0-7]+)$/m.exec(readFileSync('/proc/self/fdinfo/'+fd,'ascii'));
  // Reject O_PATH and implicit read-to-write upgrades.
  if (!flags || (Number.parseInt(flags[1],8) & 0o10000003) !== (write ? 2 : 0)) fail();
}

function pinFile(input) {
  const {fd,path} = exact(input,['fd','path']);
  if (!Number.isSafeInteger(fd) || fd < 3 || typeof path !== 'string' || realpathSync(path) !== path) fail();
  const file = fstatSync(fd,big);
  const directory = dirname(path);
  const parent = lstatSync(directory,big);
  const owner = BigInt(process.geteuid());
  if (!parent.isDirectory() || ![owner,0n].includes(parent.uid) || (parent.mode & 0o022n) !== 0n ||
      !file.isFile() || file.size === 0n || file.nlink !== 1n || ![owner,0n].includes(file.uid) ||
      ![0o400n,0o440n].includes(file.mode & 0o7777n) ||
      (file.mode & 0o040n && file.gid !== BigInt(process.getegid())) ||
      file.size > BigInt(Number.MAX_SAFE_INTEGER)) fail();
  function check() {
    if (!same(file,fstatSync(fd,big)) || !same(file,lstatSync(path,big)) ||
        !same(parent,lstatSync(directory,big))) fail();
  }
  function inspect() {
    check();
    if (realpathSync(path) !== path) fail();
    checkAccess(fd);
  }
  inspect();
  return {check,inspect,fd,size:Number(file.size),file};
}

function copies(file,fd) {
  const result = [];
  for (const name of readdirSync('/proc/self/fd')) {
    const n = Number(name);
    if (n === fd) continue;
    try {
      const stat = fstatSync(n,big);
      if (stat.dev === file.dev && stat.ino === file.ino) result.push(n);
    } catch (error) {
      if (error.code !== 'EBADF') throw error;
    }
  }
  return result;
}

// The live file has a private directory and a different FD6 identity. SQLite
// must replay a real WAL, never use the sealed immutable-file shortcut. Even
// read-only WAL access can initialize sidecar files or update SHM read marks.
function openActive(input, selection, databases, write = false) {
  const {fd,path} = exact(input,['fd','path']);
  if (!Number.isSafeInteger(fd) || fd < 3 || typeof path !== 'string' || realpathSync(path) !== path) fail();
  const owner = BigInt(process.geteuid());
  const parent = dirname(path);
  const directory = lstatSync(parent,big);
  if (!directory.isDirectory() || directory.uid !== owner || (directory.mode & 0o7777n) !== 0o700n) fail();
  function sidecars() {
    if (lstatSync(path+'-journal',{throwIfNoEntry:false})) fail();
    const files = ['','-wal','-shm'].map(suffix => {
      const file = lstatSync(path+suffix,{...big,throwIfNoEntry:false});
      if (file && (!file.isFile() || file.nlink !== 1n || file.uid !== owner || (file.mode & 0o7777n) !== 0o600n)) fail();
      return file;
    });
    if (!files[0] || files[0].size === 0n || !!files[1] !== !!files[2]) fail();
    return files;
  }
  const before = sidecars(), file = before[0];
  checkAccess(fd,write);
  if (String(file.dev) !== selection.activeMainDev || String(file.ino) !== selection.activeMainIno ||
      !same(file,fstatSync(fd,big)) || before.some(entry => entry && copies(entry,fd).length)) fail();
  const db = new DatabaseSync('file:/proc/self/fd/'+fd+'?mode=ro',{readOnly:true});
  databases.push(db);
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0');
  const list = db.prepare('PRAGMA database_list').all();
  if (list.length !== 1 || list[0].name !== 'main' || list[0].file !== path ||
      db.prepare('PRAGMA main.journal_mode').get().journal_mode !== 'wal') fail();
  const opened = sidecars(), current = lstatSync(parent,big);
  const identity = (a,b) => ['dev','ino','nlink','uid','gid','mode'].every(k => a[k] === b[k]);
  if (!identity(directory,current) || !opened[1] || !same(file,opened[0]) ||
      (before[1] && (!same(before[1],opened[1]) || !identity(before[2],opened[2])))) fail();
  const handles = opened.map(entry => {
    const found = copies(entry,fd);
    if (found.length !== 1) fail();
    return found[0];
  });
  let committing = false, writer, writerHandles;
  function check() {
    if (!same(file,fstatSync(fd,big)) || !same(current,lstatSync(parent,big))) fail();
    const now = sidecars();
    for (const [i,entry] of opened.entries()) {
      const matches = i === 2 || (i === 1 && committing) ? identity : same;
      if (!now[i] || !matches(entry,now[i]) || !matches(entry,fstatSync(handles[i],big))) fail();
    }
  }
  function inspect() {
    check();
    checkAccess(fd,write);
    checkAccess(handles[0]);
    if (realpathSync(path) !== path) fail();
    for (const [i,entry] of opened.entries()) {
      const other = copies(entry,fd).filter(n => n !== handles[i]);
      const extra = writerHandles?.[i];
      if (extra === undefined ? other.length : other.length !== 1 || other[0] !== extra) fail();
      if (extra !== undefined && i === 0) checkAccess(extra,true);
    }
  }
  inspect();
  // Hold a read transaction while closing the writer to prevent a checkpoint
  // on last writer close. Open RW only after a confirmed reservation.
  function startWrite() {
    if (!write || writer || db.isTransaction) fail();
    inspect();
    db.exec('BEGIN');
    db.prepare('SELECT singleton FROM main.posta_freshness_head').get();
    writer = new DatabaseSync('file:/proc/self/fd/'+fd+'?mode=rw');
    writer.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA busy_timeout=0; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=FULL');
    if (writer.prepare('PRAGMA main.journal_mode').get().journal_mode !== 'wal' ||
        writer.prepare('PRAGMA synchronous').get().synchronous !== 2 ||
        writer.prepare('PRAGMA database_list').get().file !== path) fail();
    writerHandles = opened.map((entry,i) => copies(entry,fd).find(n => n !== handles[i]));
    if (writerHandles[0] === undefined || writerHandles[1] === undefined) fail();
    inspect();
    writer.exec('BEGIN IMMEDIATE');
    return writer;
  }
  function stopWrite() {
    if (!writer) return;
    try {
      if (writer.isTransaction) writer.exec('ROLLBACK');
    } finally {
      writer.close();
      writer = undefined;
      if (db.isTransaction) db.exec('ROLLBACK');
      // SQLite on Unix can retain this exact MAIN fd until the last shared
      // lock is released. Never accept any other duplicate or sidecar.
      const retained = writerHandles?.[0];
      writerHandles = retained !== undefined && copies(file,fd).includes(retained) ? [retained] : undefined;
    }
    inspect();
  }
  // Only the local synchronous transaction can advance the WAL. Preserve
  // the descriptor and inode checks across COMMIT, then pin its new metadata.
  function commit(beforeCommit) {
    if (!write || !db.isTransaction || !writer?.isTransaction || committing) fail();
    inspect();
    beforeCommit?.();
    committing = true;
    writer.exec('COMMIT');
    inspect();
    opened[1] = fstatSync(handles[1],big);
    committing = false;
    inspect();
  }
  return {file,check,inspect,db,commit,startWrite,stopWrite};
}

function pin(input, keys, profile) {
  const {fd,path,anchorBytes,integrityKey} = exact(input,['fd','path','anchorBytes','integrityKey']);
  if (!Buffer.isBuffer(anchorBytes) || anchorBytes.length > 16384 ||
      !Buffer.isBuffer(integrityKey) || integrityKey.length !== 32) fail();
  const key = Buffer.from(integrityKey);
  keys.push(key);
  const bytes = Buffer.from(anchorBytes);
  const pinned = pinFile({fd,path}), {file} = pinned;
  const snapshot = {integrityKey:key,anchorBytes:bytes,mainDev:String(file.dev),mainIno:String(file.ino)};
  const anchor = profile ? bindOwnerSessionSnapshot(profile,bytes,snapshot) : parseMainCheckpointAnchor(bytes);
  if (!profile) {
    if (!canonicalMainCheckpointV2AnchorBytes(anchor).equals(bytes)) fail();
    assertMainCheckpointV2AnchorBinding(anchor,snapshot);
  }
  let sqliteFd;
  function check() {
    pinned.check();
    if (sqliteFd !== undefined && !same(file,fstatSync(sqliteFd,big))) fail();
  }
  function inspect() {
    pinned.inspect();
    check();
    for (const suffix of ['-wal','-shm','-journal']) {
      if (lstatSync(path+suffix,{throwIfNoEntry:false})) fail();
    }
    if (sqliteFd !== undefined) checkAccess(sqliteFd);
  }
  // SQLite may resolve /proc/self/fd/N to a pathname before reopening it.
  // Require exactly one additional kernel descriptor to this same inode.
  function open(databases) {
    inspect();
    if (copies(file,fd).length !== 0) fail();
    const db = new DatabaseSync('file:/proc/self/fd/'+fd+'?mode=ro&immutable=1',{readOnly:true});
    databases.push(db);
    const found = copies(file,fd);
    if (found.length !== 1) fail();
    sqliteFd = found[0];
    inspect();
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0');
    const files = db.prepare('PRAGMA database_list').all();
    if (files.length !== 1 || files[0].name !== 'main' || files[0].file !== path) fail();
    return {...snapshot,db};
  }
  return {...pinned,check,inspect,open,snapshot,anchor};
}

// Borrow caller descriptors without exposing a DB handle or retaining a key.
// Only the closed origin verifier can run while the pinned connections exist.
export async function verifyPinnedOwnerRevisionOrigin(session, client, input) {
  return verifyPinned(session, client, input, false);
}

export async function verifyPinnedOwnerRevisionLive(session, client, input) {
  return verifyPinned(session, client, input, true);
}

// Never reopen by pathname to authenticate a cookie after a successful audit.
// An archived login, a bare session row or a report cannot stand in for a
// confirmed auth.login operation in the journal of this generation.
export async function verifyPinnedOwnerRevisionSession(session, client, input, request) {
  let inspection;
  try {
    inspection = captureOperationalAuthRequest(request);
    if (inspection.operation !== 'auth.inspect' || !/^[0-9a-f]{64}$/.test(inspection.session)) fail();
  } catch { fail(); }
  return verifyPinned(session, client, input, true, {inspection});
}

// Only a completed, authenticated observation may release a projection or a
// scoped 401/403/404. Never forward status or text from a caller-supplied guard.
export async function inspectPinnedOwnerRevision(session, client, input, request) {
  let revision;
  try { revision = captureOperationalQueueRequest(request); }
  catch { throw consentDomainFailure(400); }
  if (revision.operation !== campaignRevisionInspectOperation) throw consentDomainFailure(403);
  if (!/^[0-9a-f]{64}$/.test(revision.session)) throw consentDomainFailure(401);
  const inspection = captureOperationalAuthRequest({
    operation:'auth.inspect',session:revision.session,operationId:revision.operationId,payload:{},
  });
  let outcome;
  try {
    outcome = await verifyPinned(session,client,input,true,{inspection,revision});
  } catch { throw consentDomainFailure(503); }
  if (outcome.status !== 200) throw consentDomainFailure(outcome.status);
  return outcome.result;
}

function requireJournalLogin(db,anchor,selection,token) {
    const fingerprint = createHash('sha256').update(JSON.stringify(['posta/login-request/v1',anchor.ownerEmail])).digest('hex');
    const login = db.prepare(`SELECT o.operation_id FROM main.login_operations o
      JOIN main.sessions s ON s.token=o.session_token AND s.user=o.user_id AND s.expires=o.expires
      WHERE o.state='active' AND o.session_token=? AND o.user_id=? AND o.tenant=?
      AND typeof(o.operation_id)='text' AND typeof(s.expires)='integer' AND typeof(o.expires)='integer'
      AND o.request_fingerprint=?`)
      .get(token,selection.actor,selection.tenantId,fingerprint);
    if (!login || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(login.operation_id)) fail();
    const id = operationalAuthAuthorityId(anchor,{operation:'auth.login',operationId:login.operation_id});
    if (!db.prepare("SELECT 1 FROM main.posta_freshness_log WHERE operation_type='auth-session' AND operation_id=?").get(id)) fail();
}

function verifyLogin(db,anchor,selection,inspection,version,revision) {
  db.exec('BEGIN');
  try {
    if (db.prepare('PRAGMA main.data_version').get().data_version !== version) fail();
    let user;
    try { ({user} = inspectOperationalAuthRequest(db,anchor,inspection)); }
    catch (error) {
      if (revision && error.status === 403) return {status:403};
      fail();
    }
    if (!user && revision) return {status:401};
    if (!user || user.id !== selection.actor || user.tenant !== selection.tenantId || user.demo) fail();
    requireJournalLogin(db,anchor,selection,inspection.session);
    if (!revision) return;
    if (revision.payload.campaign !== selection.campaign) return {status:403};
    try {
      const result = inspectOperationalQueueRequest(db,anchor,revision);
      return {status:200,result:Object.freeze(result)};
    } catch (error) {
      if ([401,403,404].includes(error.status)) return {status:error.status};
      fail();
    }
  } finally { db.exec('ROLLBACK'); }
}

// Distinct read-only entry. No capability or write path is issued here.
export function verifyPinnedOwnerSessionLive(session,client,input,profile,token) {
  return verifyPinned(session,client,input,true,{references:{profile,token}});
}

async function verifyPinned(session,client,input,live,{inspection,revision,login,recovery,write,references} = {}) {
  const databases = [], keys = [];
  try {
    if (process.platform !== 'linux') fail();
    const fields = ['selection','source','target','verifiedHandover','finalizationBytes','assertFence','provenance'];
    const profile = references?.profile;
    if (references && (!profile || !live || inspection || revision)) fail();
    const data = exact(input,profile ? [...fields,'active'] : live ? [...fields,'active','authFingerprintKey'] : fields);
    const provenance = exact(data.provenance,['link','seal']);
    if (!Buffer.isBuffer(data.finalizationBytes) || data.finalizationBytes.length > 65536) fail();
    const finalizationBytes = Buffer.from(data.finalizationBytes);
    const verifiedHandover = data.verifiedHandover;
    const liveSelection = live && captureOwnerRevisionLiveSelection(data.selection);
    const selection = live ? liveSelection.archive : captureOwnerRevisionSelection(data.selection);
    const guard = () => {
      if (profile) assertOwnerSessionSelection(profile,liveSelection);
      requireSynchronousGuard(data.assertFence(),message,false);
      if (recovery) {
        if (assertOwnerRevisionScope(session,recovery.scope,liveSelection,recovery.operationPins) !== null) fail();
      } else if (live) assertClosedOwnerRevisionLiveSelection(session,liveSelection);
      else assertClosedOwnerRevisionSelection(session,selection);
    };
    guard();
    const source = pin(data.source,keys), target = pin(data.target,keys,profile);
    const link = pinFile(provenance.link), seal = pinFile(provenance.seal);
    const pinned = [source,target,link,seal];
    if (new Set(pinned.map(({file}) => String(file.dev)+'/'+String(file.ino))).size !== pinned.length) fail();
    if (selection.mainDev !== target.snapshot.mainDev || selection.mainIno !== target.snapshot.mainIno ||
        selection.anchorSha256 !== createHash('sha256').update(target.snapshot.anchorBytes).digest('hex')) fail();
    function independentFence() {
      if (profile) assertOwnerSessionSelection(profile,liveSelection);
      requireSynchronousGuard(data.assertFence(),message,false);
      for (const pin of pinned) pin.check();
      return true;
    }
    function assertFence() {
      guard();
      for (const pin of pinned) pin.check();
      return true;
    }
    assertFence();
    assertOwnerRevisionMigrationFiles({source,target,link,seal,selection,verifiedHandover,finalizationBytes,assertFence},profile);
    const audit = {verifiedHandover,finalizationBytes,selection,assertFence,source:source.open(databases),target:target.open(databases)};
    assertFence();
    let report, outcome;
    if (live) {
      let authKey;
      if (!profile) {
        const key = data.authFingerprintKey;
        if (!Buffer.isBuffer(key) || key.length !== 32 ||
            createHash('sha256').update(key).digest('hex') !== target.anchor.authFingerprintKeySha256 ||
            key.equals(source.snapshot.integrityKey) || key.equals(target.snapshot.integrityKey)) fail();
        authKey = Buffer.from(key);
        keys.push(authKey);
      }
      const active = openActive(data.active,liveSelection,databases,!!login || !!write || recovery?.mode === 'cancel');
      pinned.push(active);
      assertFence();
      const version = active.db.prepare('PRAGMA main.data_version').get().data_version;
      if (recovery) {
        const result = await recoverOwnerOperation(session,client,audit,target.anchor,active,version,liveSelection,authKey,recovery,profile);
        assertFence();
        for (const pin of pinned) pin.inspect();
        return result;
      }
      const liveAudit = {...audit,selection:liveSelection,activeDb:active.db,authKey};
      report = profile ? await verifyOwnerSessionOrigin(session,client,liveAudit,profile) :
        await verifyClosedOwnerRevisionLiveOrigin(session,client,liveAudit);
      if (profile && !login && !write) {
        assertFence();
        active.db.exec('BEGIN');
        try {
          if (active.db.prepare('PRAGMA main.data_version').get().data_version !== version) fail();
          if (references.token !== undefined) requireOwnerSession(profile,active.db,references.token,Date.now());
        } finally { active.db.exec('ROLLBACK'); }
        report = {...report,ownerSessionVerified:references.token !== undefined};
      }
      report = {...report,activeWalVerified:true};
      if (login) {
        assertFence();
        outcome = await commitLogin(session,client,verifiedHandover,liveSelection,target,active,version,independentFence,login,profile);
      }
      if (write) {
        assertFence();
        outcome = await commitRevision(session,client,verifiedHandover,liveSelection,target,active,version,independentFence,write,profile);
      }
      if (inspection) {
        assertFence();
        outcome = verifyLogin(active.db,target.anchor,selection,inspection,version,revision);
        report.ownerSessionVerified = true;
      }
    } else report = await verifyClosedOwnerRevisionOrigin(session,client,audit);
    assertFence();
    for (const pin of pinned) pin.inspect();
    if (revision || login || write) return outcome;
    return Object.freeze({...report,descriptorsVerified:true,migrationMaterialsVerified:true});
  } catch { fail(); }
  finally {
    let failed = false;
    for (const db of databases.reverse()) {
      try { db.close(); } catch { failed = true; }
    }
    for (const key of keys) key.fill(0);
    if (failed) fail();
  }
}

// Dedicated login entry. The ordinary launcher cannot select this writer.
// A mutation consumes the dispatch client. An uncertain result requires
// reconciliation with a fresh client, never a second reservation here.
export async function loginPinnedOwnerRevision(session,client,input,request) {
  try {
    const login = captureOperationalAuthRequest(request);
    if (login.operation !== 'auth.login' || login.session !== '' || session.report.mode !== 'normal') fail();
    return await verifyPinned(session,client,input,true,{login});
  } catch {
    abortOwnerRevisionWrite(session);
    throw consentDomainFailure(503);
  }
}

// Keep V5 behind explicit entry points. The launcher must supply the verified
// profile, never a field on a request or a fallback from the earlier writer.
export function loginPinnedOwnerSession(session,client,input,profile,request) {
  return mutateSession(session,client,input,profile,request,'auth.login');
}

export function logoutPinnedOwnerSession(session,client,input,profile,request) {
  return mutateSession(session,client,input,profile,request,'auth.logout');
}

async function mutateSession(session,client,input,profile,request,operation) {
  let outcome;
  try {
    const login = captureOperationalAuthRequest(request);
    if (login.operation !== operation || session.report.mode !== 'normal' ||
        (operation === 'auth.login' ? login.session !== '' : !/^[0-9a-f]{64}$/.test(login.session))) fail();
    outcome = await verifyPinned(session,client,input,true,{login,references:{profile}});
    if (!terminalRefusal(outcome)) return outcome;
  } catch {
    abortOwnerRevisionWrite(session);
    throw consentDomainFailure(503);
  }
  throw consentDomainFailure(outcome.refused);
}

function nextCounter(value,step) {
  const next = BigInt(value)+step;
  if (next > 18446744073709551615n) fail();
  return String(next);
}

function journalConfig(anchor,db,integrityKey,check) {
  const fields = ['installationId','generationId','epochId','storeId','policyVersion','genesis','maxRows','maxBytes','maxJournalEntries'];
  return {...Object.fromEntries(fields.map(k => [k,anchor[k]])),db,integrityKey,
    assertFence:check,resourceKind:'main',orderedSpool:false};
}

function appendJournal(tx,verifier,head,operationId,operationType,position,nextVersion,snapshot,permit) {
  const entry = {
    previousCommitment:head.commitment,operationId,operationType,
    position,version:nextVersion,snapshot,
  };
  const commitment = permit ? deriveOwnerRevisionJournalEntry(verifier,permit,entry) :
    deriveFreshnessJournalEntryCommitment(verifier,entry);
  const inserted = tx.prepare('INSERT INTO main.posta_freshness_log VALUES(?,?,?,?,?,?,?)')
    .run(position,nextVersion,operationId,operationType,head.commitment,snapshot,commitment);
  const updated = tx.prepare(`UPDATE main.posta_freshness_head SET position=?,version=?,commitment=?,snapshot=?
    WHERE singleton=1 AND position=? AND version=? AND commitment=? AND snapshot=?`)
    .run(position,nextVersion,commitment,snapshot,head.position,head.version,head.commitment,head.snapshot);
  if (inserted.changes !== 1 || updated.changes !== 1) fail();
  return commitment;
}

async function commitLogin(session,client,handover,selection,target,active,version,fence,raw,profile) {
  const {db} = active, {anchor} = target;
  const logout = raw.operation === 'auth.logout';
  if (logout && !profile) fail();
  let verifier,gateway,candidate,scope,operationPins,prepared;
  const earliest = () => Number(now().lower/1000000n);
  const latest = () => Number((now().upper+999999n)/1000000n);
  const now = () => assertOwnerRevisionScope(session,scope,selection,operationPins);
  function check() {
    fence();
    if (!scope) assertClosedOwnerRevisionLiveSelection(session,selection);
    else if (!now()) fail();
    active.inspect();
    if (inspectOperationalV2DispatchHandover(client,'host') !== handover ||
        db.prepare('PRAGMA main.data_version').get().data_version !== version) fail();
    return true;
  }
  const config = journalConfig(anchor,db,target.snapshot.integrityKey,check);
  async function rpc(method,payload,state) {
    check();
    const response = await client[method](payload);
    check();
    if (response.transport !== 'RESPONSE_RECEIVED' || response.remoteState !== state) fail();
  }
  try {
    check();
    verifier = createMainCheckpointV2JournalHeadVerifier(config);
    db.exec('BEGIN');
    const head = authenticateOwnerRevisionJournalHead(verifier,session,selection);
    if (!profile) candidate = readOperationalLoginCandidate(db,anchor,raw);
    db.exec('ROLLBACK');
    const request = logout ? raw : discardOperationalAuthPassword(raw);
    if (profile) {
      operationPins = bindOwnerSessionRequest(profile,request);
    } else {
      const valid = await verifyOperationalLoginPassword(raw,candidate);
      check();
      if (!valid || candidate.id !== selection.archive.actor) fail();
      operationPins = bindOwnerAuthRequest(selection,anchor,request);
    }
    const operation = Object.freeze({operationId:operationPins.operationId,operationType:operationPins.operationKind,
      expectedVersion:head.version,previousCommitment:head.commitment,previousPosition:head.position});
    if (logout) {
      const early = earlySessionRefusal(db,profile,request.session,request.operationId);
      check();
      if (early) return early;
    }
    scope = await beginOwnerRevisionScope(session,selection,operationPins);
    check();
    // The supervisor supplies the clock. No SQLite transaction spans either KDF.
    if (profile && !logout) {
      const existing = db.prepare('SELECT operation_type FROM main.posta_freshness_log WHERE operation_id=?')
        .get(operationPins.operationId);
      if (existing && existing.operation_type !== 'auth-session') fail();
      prepared = await prepareOwnerLogin(profile,db,raw,earliest,check);
    }
    raw = null;
    check();
    db.exec('BEGIN');
    let previous, refusal;
    try {
      previous = !profile ? inspectOperationalAuthRequest(db,anchor,request,candidate,undefined,latest()) :
        logout ? inspectOwnerLogout(profile,db,request,latest()) : inspectPreparedOwnerLogin(profile,db,prepared,latest());
    } catch (error) {
      // Only a V5 logout refused by the domain, before any RPC, is terminal.
      if (!logout || ![401,409].includes(error?.status)) throw error;
      const bound = ['login_operations','logout_operations','logout_operation_keys'].some(table =>
        db.prepare(`SELECT 1 FROM main.${table} WHERE operation_id=?`).get(request.operationId));
      refusal = bound ? requestRefused : sessionRefused;
    }
    const logged = db.prepare('SELECT operation_type FROM main.posta_freshness_log WHERE operation_id=?').get(operationPins.operationId);
    db.exec('ROLLBACK');
    if (refusal) {
      if (logged && refusal === sessionRefused) fail();
      check();
      await endOwnerRevisionScope(session,scope,selection,operationPins);
      scope = null;
      check();
      return refusal;
    }
    if (previous !== null) {
      if (logged?.operation_type !== 'auth-session') fail();
      check();
      await endOwnerRevisionScope(session,scope,selection,operationPins,logout ? undefined : previous.cookie.expiresAt);
      scope = null;
      check();
      return previous;
    }
    if (logged || head.count >= anchor.maxJournalEntries) fail();
    const position = nextCounter(head.position,1n), nextVersion = nextCounter(head.version,2n);
    await rpc('reserve',operation,'UNCERTAIN');
    await rpc('observe',operation,'PREPARED');
    const tx = active.startWrite();
    check();
    const current = tx.prepare('SELECT * FROM main.posta_freshness_head WHERE singleton=1').get();
    if (['position','version','commitment','snapshot'].some(key => current[key] !== head[key])) fail();
    gateway = openMainCheckpointV2Gateway({...config,db:tx,expectedRoot:head.snapshot});
    beginMainCheckpointV2Mutation(gateway,head.snapshot);
    let result,logoutExpiry;
    if (profile) {
      if (logout) logoutExpiry = ownerSessionExpiry(profile,tx,request.session,latest());
      result = logout ? applyOwnerLogout(profile,tx,request,earliest()) : applyOwnerLogin(profile,tx,prepared,earliest());
      if (result.replayed !== false) fail();
    } else {
      const material = {token:randomBytes(32).toString('hex'),expiresAt:earliest()+7*86400000};
      result = applyOperationalAuthRequest(tx,anchor,request,candidate,material);
      if (result.cookie.token !== material.token || result.cookie.expiresAt !== material.expiresAt) fail();
    }
    const snapshot = finishMainCheckpointV2Mutation(gateway).commitment;
    const commitment = appendJournal(tx,verifier,head,operationPins.operationId,operationPins.operationKind,position,nextVersion,snapshot);
    check();
    active.commit(profile ? () => {
      check();
      if (logout) {
        const cutoff = latest();
        if (logoutExpiry <= cutoff || !inspectOwnerLogout(profile,tx,request,cutoff)?.replayed) fail();
      } else requireOwnerSession(profile,tx,result.cookie.token,latest());
    } : undefined);
    closeMainCheckpointV2Gateway(gateway);
    gateway = undefined;
    active.stopWrite();
    const changed = db.prepare('PRAGMA main.data_version').get().data_version;
    if (changed === version) fail();
    version = changed;
    const saved = db.prepare('SELECT * FROM main.posta_freshness_head WHERE singleton=1').get();
    if (saved.position !== position || saved.version !== nextVersion || saved.commitment !== commitment ||
        saved.snapshot !== snapshot) fail();
    const confirmation = Object.freeze({...operation,position,nextCommitment:commitment});
    await rpc('confirm',confirmation,'UNCERTAIN');
    await rpc('observe',confirmation,'CONFIRMED');
    check();
    if (!logout && BigInt(result.cookie.expiresAt)*1000000n <= now().upper) fail();
    await endOwnerRevisionScope(session,scope,selection,operationPins,logout ? undefined : result.cookie.expiresAt);
    scope = null;
    check();
    return result;
  } finally {
    if (prepared) discardPreparedOwnerLogin(prepared);
    candidate?.password_bytes.fill(0);
    try {
      active.stopWrite();
      if (db.isTransaction) db.exec('ROLLBACK');
    } finally {
      if (gateway) closeMainCheckpointV2Gateway(gateway);
      if (verifier) closeFreshnessJournalVerifier(verifier);
    }
  }
}

// One-shot repair of a locally committed login at the tip of the journal.
// No password, cookie or caller-provided "success" is part of the repair.
// A prepared operation without this local effect needs a different protocol.
export async function reconcilePinnedOwnerLogin(session,client,input,operation) {
  return runOwnerRecovery(session,client,input,operation,'confirm');
}

// Separate entry: a committed-login repair can never fall back to cancellation.
export async function cancelPinnedOwnerLogin(session,client,input,operation) {
  return runOwnerRecovery(session,client,input,operation,'cancel');
}

// A terminal dispatch may already have taken effect. Never discover, claim,
// confirm or cancel on this path. Require a read-only descriptor even when
// observing a cancellation. The supervisor verifies the original dispatch.
export async function observePinnedOwnerLoginTerminal(session,client,input,operation) {
  return runOwnerRecovery(session,client,input,operation,'terminal');
}

// Reconciliation is authorized by a new supervisor grant for the original
// operation. It never accepts a browser session or a fresh campaign payload.
export async function reconcilePinnedOwnerRevision(session,client,input,operation) {
  return runOwnerRecovery(session,client,input,operation,'confirm',true);
}

export async function observePinnedOwnerRevisionTerminal(session,client,input,operation) {
  return runOwnerRecovery(session,client,input,operation,'terminal',true);
}

// Only the signed UUID and request digest are transported on recovery.
// The operation ID separates login from logout even though both use auth-session.
export function reconcilePinnedOwnerSession(session,client,input,profile,operation) {
  return runOwnerRecovery(session,client,input,operation,'confirm',false,{profile});
}

export function observePinnedOwnerSessionTerminal(session,client,input,profile,operation) {
  return runOwnerRecovery(session,client,input,operation,'terminal',false,{profile});
}

export function cancelPinnedOwnerSessionLogin(session,client,input,profile,operation) {
  return runOwnerRecovery(session,client,input,operation,'cancel',false,{profile,cancelLogout:false});
}

export function cancelPinnedOwnerSessionLogout(session,client,input,profile,operation) {
  return runOwnerRecovery(session,client,input,operation,'cancel',false,{profile,cancelLogout:true});
}

export function reconcilePinnedOwnerSessionRevision(session,client,input,profile,operation) {
  return runOwnerRecovery(session,client,input,operation,'confirm',true,{profile});
}

export function observePinnedOwnerSessionRevisionTerminal(session,client,input,profile,operation) {
  return runOwnerRecovery(session,client,input,operation,'terminal',true,{profile});
}

async function runOwnerRecovery(session,client,input,operation,mode,campaign=false,references) {
  try {
    const intent = exact(operation,['operationUuid','operationId','requestDigest','operationKind']);
    const cancel = mode === 'terminal' ? intent.operationKind === 'reconcile-uncommitted' : mode === 'cancel';
    const kind = cancel ? 'reconcile-uncommitted' : 'reconcile-committed';
    if ((campaign && cancel) || intent.operationKind !== kind || session.report.mode !== 'recovery') fail();
    const operationPins = Object.freeze({...intent,action:'reconcile'});
    const selection = captureOwnerRevisionLiveSelection(capturePlainData(input).selection);
    if (references) {
      const anchor = assertOwnerSessionSelection(references.profile,selection);
      if (mode === 'cancel') {
        const operation = references.cancelLogout ? 'auth.logout' : 'auth.login';
        if (intent.operationId !== operationalAuthAuthorityId(anchor,{operation,operationId:intent.operationUuid})) fail();
      }
    }
    const scope = await beginOwnerRevisionScope(session,selection,operationPins);
    const result = await verifyPinned(session,client,input,true,{references,recovery:{scope,operationPins,cancel,mode,campaign}});
    await endOwnerRevisionScope(session,scope,selection,operationPins);
    session.check();
    return result;
  } catch {
    abortOwnerRevisionWrite(session);
    throw consentDomainFailure(503);
  }
}

async function recoverOwnerOperation(session,client,audit,anchor,active,version,selection,authKey,{scope,operationPins,cancel,mode,campaign},profile) {
  const {db} = active;
  const {operationId,operationUuid,requestDigest} = operationPins;
  const operationType = campaign ? 'campaign-revision' : 'auth-session';
  const logout = !campaign && !!profile && operationId === operationalAuthAuthorityId(anchor,
    {operation:'auth.logout',operationId:operationUuid});
  if (!campaign && !logout) {
    const login = {operation:'auth.login',operationId:operationUuid,session:'',payload:{email:anchor.ownerEmail}};
    const expected = profile ? bindOwnerSessionRequest(profile,login) : bindOwnerAuthRequest(selection,anchor,login);
    if (expected.operationId !== operationId || expected.requestDigest !== requestDigest) fail();
  }
  // A logout digest derives from the session reference, which this process
  // cannot recompute without the cookie. It is trusted only because the
  // supervisor seal binds it to the original reserve (posta_supervisor_owner_
  // binding.py) and the receipt below must carry the same request_fingerprint.
  const fence = () => {
    audit.assertFence();
    active.inspect();
    if (inspectOperationalV2DispatchHandover(client,'host') !== audit.verifiedHandover) fail();
    return true;
  };
  const check = () => {
    fence();
    const status = client.status();
    if (status.busy || status.closed || status.channelBroken || db.isTransaction ||
        db.prepare('PRAGMA query_only').get().query_only !== 1 ||
        db.prepare('PRAGMA main.data_version').get().data_version !== version) fail();
  };
  check();
  if (client.status().uncertain) fail();
  if (profile) verifyOwnerSessionRecoveryCatalogue(audit,profile);
  else verifyOwnerRevisionCatalogue(audit);
  async function inspect() {
    check();
    const head = await inspectOwnerRevisionHead(audit.target,db,scope,selection,authKey,audit.assertFence,true,profile);
    check();
    if (!head.snapshotVerified || !head.journalVerified) fail();
    if (cancel) {
      if (db.prepare('SELECT 1 FROM main.login_operations WHERE operation_id=?').get(operationUuid)) fail();
      if (profile && db.prepare('SELECT 1 FROM main.logout_operations WHERE operation_id=?').get(operationUuid)) fail();
      if (logout) {
        // An expired session can still have an abandoned logout reservation.
        // Require the original active marker, with no revocation, but never
        // treat its presence or the recovery grant as permission to sign in.
        const marker = ownerSessionMarker(requestDigest);
        if (!db.prepare(`SELECT 1 FROM main.login_operations
            WHERE state='active' AND session_token=? AND user_id=? AND tenant=?`)
          .get(marker,selection.archive.actor,selection.archive.tenantId) ||
            db.prepare('SELECT 1 FROM main.logout_operations WHERE request_fingerprint=?').get(requestDigest)) fail();
      }
      const seen = db.prepare('SELECT operation_type FROM main.posta_freshness_log WHERE operation_id=?').get(operationId);
      if (seen && (seen.operation_type !== 'cancel-auth-session' || head.last?.operation_id !== operationId)) fail();
      if (mode !== 'terminal') {
        check();
        return head;
      }
      if (!seen) fail();
    }
    const last = head.last;
    if (!last || last.operation_type !== (cancel ? 'cancel-auth-session' : operationType) ||
        last.operation_id !== operationId ||
        last.position !== head.position ||
        last.version !== head.version || last.commitment !== head.commitment || last.snapshot !== head.snapshot ||
        BigInt(head.position) < 1n || BigInt(head.version) < 2n) fail();
    if (cancel) {
      check();
      return head;
    }
    if (campaign) {
      const {actor,tenantId} = selection.archive;
      const receipt = db.prepare(`SELECT action FROM main.campaign_revision_receipts
        WHERE tenant=? AND actor=? AND campaign=? AND operation_id=? AND authority_id=? AND request_digest=?`)
        .get(tenantId,actor,selection.archive.campaign,operationUuid,operationId,requestDigest);
      if (!receipt || !['review','approve'].includes(receipt.action)) fail();
      check();
      return head;
    }
    if (profile) {
      // Full replay above already checked the exact marker, F, the trigger,
      // ownership and lifetime at the historical position. Never ask for T.
      const {actor,tenantId} = selection.archive;
      const receipt = logout ? db.prepare(`SELECT 1 FROM main.logout_operations o
        JOIN main.logout_operation_keys k ON k.operation_id=o.operation_id
        WHERE o.operation_id=? AND o.request_fingerprint=? AND o.user_id=? AND o.tenant=?
          AND k.key_id=? AND k.state='confirmed'`).get(operationUuid,requestDigest,actor,tenantId,anchor.lookupKeyId) :
        db.prepare(`SELECT 1 FROM main.login_operations WHERE operation_id=? AND user_id=? AND tenant=?
          AND state='active'`).get(operationUuid,actor,tenantId);
      if (!receipt) fail();
      check();
      return head;
    }
    const row = db.prepare(`SELECT 1 FROM main.login_operations o JOIN main.sessions s
      ON o.session_token=s.token AND o.user_id=s.user AND o.expires=s.expires
      WHERE o.operation_id=? AND o.request_fingerprint=? AND o.state='active' AND o.user_id=? AND o.tenant=?`)
      .get(operationUuid,requestDigest,selection.archive.actor,selection.archive.tenantId);
    if (!row) fail();
    check();
    return head;
  }
  const head = await inspect();
  // Auth cancellation also calls rpc() before returning.
  // Initialize its dispatch context before either branch can run.
  const permit = campaign ? createOwnerRevisionRecoveryPermit(session,scope,selection,operationPins,
    {position:String(BigInt(head.position)-1n),version:String(BigInt(head.version)-2n),commitment:head.last.prior_commitment},
    {position:head.position,version:head.version,commitment:head.commitment},mode === 'terminal') : undefined;
  if (mode === 'cancel') return cancelUncommittedAuth({active,anchor,operationId,integrityKey:audit.target.integrityKey,
    check,fence,inspect,rpc,head,advanceVersion() {
      const current = db.prepare('PRAGMA main.data_version').get().data_version;
      if (current === version) fail();
      version = current;
    }});
  const base = Object.freeze({operationId,operationType,expectedVersion:String(BigInt(head.version)-2n),
    previousCommitment:head.last.prior_commitment,previousPosition:String(BigInt(head.position)-1n)});
  const committed = Object.freeze({...base,position:head.position,nextCommitment:head.commitment});
  const successor = Object.freeze({expectedVersion:head.version,previousPosition:head.position,previousCommitment:head.commitment});
  async function rpc(method,payload,state) {
    check();
    const observation = permit && method !== 'observeHead' && method !== 'observeFinalization'
      ? await dispatchOwnerRevisionRpc(client,permit,method,payload) : await client[method](payload);
    check();
    const states = Array.isArray(state) ? state : [state];
    if (observation.transport !== 'RESPONSE_RECEIVED' || !states.includes(observation.remoteState)) fail();
    return observation;
  }
  const sameHead = async () => {
    const current = await inspect();
    if (['version','position','commitment','snapshot'].some(k => current[k] !== head[k])) fail();
  };
  if (mode !== 'terminal') {
    const {operation} = await rpc('discoverPrepared',{},'PREPARED');
    if (!operation || Object.keys(base).some(field => operation[field] !== base[field])) fail();
    await rpc('observe',base,'PREPARED');
    await rpc('observeFinalizationPrepared',committed,'PREPARED');
    await sameHead();
    await rpc('confirm',committed,'UNCERTAIN');
  }
  await rpc('observe',committed,cancel ? 'CANCELLED' : 'CONFIRMED');
  await rpc('observeHead',successor,'CONFIRMED');
  await rpc('observeFinalization',successor,'CONFIRMED');
  await sameHead();
  return Object.freeze({reconciled:true,operationId,...(cancel ? {cancelled:true} : {}),
    ack:false,send:false,admission:false});
}

// Both the authority reservation and the selected local predecessor must
// agree. A cancellation is one journal advance with an unchanged data root.
async function cancelUncommittedAuth({active,anchor,operationId,integrityKey,check,fence,inspect,rpc,head,advanceVersion}) {
  const {db} = active;
  const resumed = head.last?.operation_id === operationId;
  if (resumed && head.last.operation_type !== 'cancel-auth-session') fail();
  if (!resumed && head.count >= anchor.maxJournalEntries) fail();
  const base = Object.freeze({operationId,operationType:'auth-session',
    expectedVersion:resumed ? String(BigInt(head.version)-2n) : head.version,
    previousCommitment:resumed ? head.last.prior_commitment : head.commitment,
    previousPosition:resumed ? String(BigInt(head.position)-1n) : head.position});
  const position = nextCounter(base.previousPosition,1n);
  const version = nextCounter(base.expectedVersion,2n);
  const found = await rpc('discoverPrepared',{},['PREPARED','CANCELLING']);
  if (!found.operation || Object.keys(base).some(k => found.operation[k] !== base[k])) fail();
  if (found.remoteState === 'PREPARED') {
    if (resumed) fail();
    await rpc('observe',base,'PREPARED');
    await rpc('claimCancellation',base,'UNCERTAIN');
  }
  await rpc('observe',base,'CANCELLING');
  const before = await inspect();
  if (['version','position','commitment','snapshot','count'].some(k => before[k] !== head[k])) fail();
  let commitment = head.commitment;
  if (!resumed) {
    const verifier = createMainCheckpointV2JournalHeadVerifier(journalConfig(anchor,db,integrityKey,fence));
    try {
      check();
      const tx = active.startWrite();
      fence();
      const current = tx.prepare('SELECT * FROM main.posta_freshness_head WHERE singleton=1').get();
      if (['version','position','commitment','snapshot'].some(k => current[k] !== head[k]) ||
          tx.prepare('SELECT 1 FROM main.posta_freshness_log WHERE operation_id=?').get(operationId)) fail();
      commitment = appendJournal(tx,verifier,head,operationId,'cancel-auth-session',position,version,head.snapshot);
      fence();
      active.commit();
    } finally {
      try { active.stopWrite(); }
      finally { closeFreshnessJournalVerifier(verifier); }
    }
    advanceVersion();
  }
  async function verifyCancellation() {
    const current = await inspect();
    if (current.count !== head.count+(resumed ? 0 : 1) || current.snapshot !== head.snapshot ||
        current.position !== position || current.version !== version || current.commitment !== commitment ||
        current.last?.operation_type !== 'cancel-auth-session' || current.last.operation_id !== operationId ||
        current.last.prior_commitment !== base.previousCommitment) fail();
  }
  await verifyCancellation();
  const terminal = Object.freeze({...base,position,nextCommitment:commitment});
  await rpc('finalizeCancellation',terminal,'UNCERTAIN');
  await rpc('observe',terminal,'CANCELLED');
  const successor = Object.freeze({expectedVersion:version,previousPosition:position,previousCommitment:commitment});
  await rpc('observeHead',successor,'CONFIRMED');
  await rpc('observeFinalization',successor,'CONFIRMED');
  await verifyCancellation();
  return Object.freeze({reconciled:true,cancelled:true,operationId,ack:false,send:false,admission:false});
}

// One private FD7 write. No HTTP configuration or request field can choose the
// selected installation, actor, signing material or dispatcher.
export function writePinnedOwnerRevision(session,client,input,raw) {
  return writeOwnerRevision(session,client,input,raw);
}

export function writePinnedOwnerSessionRevision(session,client,input,profile,raw) {
  return writeOwnerRevision(session,client,input,raw,{profile});
}

async function writeOwnerRevision(session,client,input,raw,references) {
  let write;
  try {
    const request = exact(raw,['operation','operationId','session','payload']);
    if (request.operation !== campaignRevisionWriteOperation) fail();
    const {campaign,request:body} = exact(request.payload,['campaign','request']);
    write = Object.freeze({operationId:request.operationId,session:request.session,campaign,
      payload:captureCampaignRevisionWritePayload(body)});
  } catch { throw consentDomainFailure(400); }
  if (typeof write.session !== 'string' || !/^[0-9a-f]{64}$/.test(write.session)) throw consentDomainFailure(401);
  let result;
  try {
    if (session.report.mode !== 'normal') fail();
    result = await verifyPinned(session,client,input,true,{write,references});
    if (!terminalRefusal(result)) return encodeCampaignRevisionWriteReply(result,write.payload);
  } catch {
    abortOwnerRevisionWrite(session);
    throw consentDomainFailure(503);
  }
  throw consentDomainFailure(result.refused);
}

async function commitRevision(session,client,handover,selection,target,active,version,fence,write,profile) {
  const {archive} = selection, {db} = active, {anchor} = target;
  const {campaign,operationId,payload} = write;
  const args = Object.freeze({installationId:archive.installationId,storeId:archive.storeId,
    tenant:archive.tenantId,actor:archive.actor,campaign,operationId,payload});
  const inspection = captureOperationalAuthRequest({operation:'auth.inspect',session:write.session,operationId,payload:{}});
  const operationPins = bindOwnerRevisionRequest(selection,args);
  let scope,verifier,gateway,permit,committed;
  const now = () => assertOwnerRevisionScope(session,scope,selection,operationPins);
  function check() {
    fence();
    if (scope) now();
    else assertClosedOwnerRevisionLiveSelection(session,selection);
    active.inspect();
    if (inspectOperationalV2DispatchHandover(client,'host') !== handover ||
        db.prepare('PRAGMA main.data_version').get().data_version !== version) fail();
    return true;
  }
  function authorize(connection) {
    if (!connection.isTransaction) fail();
    const bounds = now();
    if (profile) {
      // Full history was replayed against the same FD and data_version before this scope.
      requireOwnerSession(profile,connection,write.session,Number(bounds.lower/1000000n));
      requireOwnerSession(profile,connection,write.session,Number((bounds.upper+999999n)/1000000n));
      return;
    }
    const {user} = inspectOperationalAuthRequest(connection,anchor,inspection,undefined,undefined,
      Number((bounds.upper+999999n)/1000000n));
    if (!user || user.demo || user.id !== archive.actor || user.tenant !== archive.tenantId) fail();
    requireJournalLogin(connection,anchor,archive,write.session);
  }
  function timestamp(end) {
    const {lower,upper} = now();
    if (end !== null) {
      const expiry = BigInt(Date.parse(end))*1000000n;
      if (lower < expiry && upper >= expiry) fail();
    }
    return Number(lower/1000000n);
  }
  async function rpc(method,value,expected) {
    check();
    const result = await dispatchOwnerRevisionRpc(client,permit,method,value);
    check();
    if (result.transport !== 'RESPONSE_RECEIVED' || result.remoteState !== expected) fail();
  }
  async function finish(result) {
    check();
    await endOwnerRevisionScope(session,scope,selection,operationPins);
    scope = undefined;
    check();
    return result;
  }
  try {
    check();
    const config = journalConfig(anchor,db,target.snapshot.integrityKey,check);
    verifier = createMainCheckpointV2JournalHeadVerifier(config);
    db.exec('BEGIN');
    const head = authenticateOwnerRevisionJournalHead(verifier,session,selection);
    db.exec('ROLLBACK');
    if (profile) {
      const early = earlySessionRefusal(db,profile,write.session);
      check();
      if (early) return early;
    }
    scope = await beginOwnerRevisionScope(session,selection,operationPins);
    check();
    db.exec('BEGIN');
    try { authorize(db); }
    catch (error) {
      // V5 only: an unknown, expired or revoked cookie is refused before any
      // RPC or effect. End the scope normally and report a terminal 401.
      if (!profile || ![401,409].includes(error?.status)) throw error;
      db.exec('ROLLBACK');
      await finish(null);
      return sessionRefused;
    }
    const store = operationalScheduleStore(db);
    let prior;
    try {
      prior = inspectCampaignRevisionReceiptInTransaction(store,args).result;
    } catch (error) {
      if (error?.status !== 409 || error.reason !== 'request_conflict') fail();
      prior = {status:409,body:campaignRevisionConflicts.request_conflict};
    }
    if (!prior) timestamp(campaignRevisionRequestWindowEndInTransaction(store,args));
    db.exec('ROLLBACK');
    if (prior) return await finish(prior);
    if (head.count >= anchor.maxJournalEntries) fail();
    const position = nextCounter(head.position,1n), versionAfter = nextCounter(head.version,2n);
    const operation = Object.freeze({operationId:operationPins.operationId,operationType:operationPins.operationKind,
      expectedVersion:head.version,previousCommitment:head.commitment,previousPosition:head.position});
    permit = createOwnerRevisionRpcPermit(session,scope,selection,operationPins,
      {version:head.version,position:head.position,commitment:head.commitment},() => committed);
    await rpc('reserve',operation,'UNCERTAIN');
    await rpc('observe',operation,'PREPARED');
    const tx = active.startWrite();
    check();
    const current = tx.prepare('SELECT * FROM main.posta_freshness_head WHERE singleton=1').get();
    if (['position','version','commitment','snapshot'].some(k => current[k] !== head[k])) fail();
    authorize(tx);
    const writer = operationalScheduleStore(tx);
    if (inspectCampaignRevisionReceiptInTransaction(writer,args).result) fail();
    gateway = openMainCheckpointV2Gateway({...config,db:tx,expectedRoot:head.snapshot});
    beginMainCheckpointV2Mutation(gateway,head.snapshot);
    const windowEnd = campaignRevisionRequestWindowEndInTransaction(writer,args);
    const result = executeCampaignRevisionReceiptInTransaction(writer,args,timestamp(windowEnd));
    const snapshot = finishMainCheckpointV2Mutation(gateway).commitment;
    const commitment = appendJournal(tx,verifier,head,operationPins.operationId,operationPins.operationKind,
      position,versionAfter,snapshot,permit);
    check();
    active.commit(() => {
      authorize(tx);
      // Window data comes from the pre-effect transaction. Recheck the
      // latest plausible instant after computing the root and journal.
      if (result.status === 200 || result.status === 201) {
        if (windowEnd === null || now().upper >= BigInt(Date.parse(windowEnd))*1000000n) fail();
      }
    });
    closeMainCheckpointV2Gateway(gateway);
    gateway = undefined;
    active.stopWrite();
    const changed = db.prepare('PRAGMA main.data_version').get().data_version;
    if (changed === version) fail();
    version = changed;
    const saved = db.prepare('SELECT * FROM main.posta_freshness_head WHERE singleton=1').get();
    if (saved.version !== versionAfter || saved.position !== position || saved.commitment !== commitment ||
        saved.snapshot !== snapshot) fail();
    db.exec('BEGIN');
    authorize(db);
    const readback = inspectCampaignRevisionReceiptInTransaction(store,args).result;
    db.exec('ROLLBACK');
    if (!readback || JSON.stringify(readback) !== JSON.stringify(result)) fail();
    committed = saved.commitment;
    const confirmation = Object.freeze({...operation,position,nextCommitment:commitment});
    await rpc('confirm',confirmation,'UNCERTAIN');
    await rpc('observe',confirmation,'CONFIRMED');
    db.exec('BEGIN');
    authorize(db);
    const stored = inspectCampaignRevisionReceiptInTransaction(store,args).result;
    db.exec('ROLLBACK');
    if (!stored || JSON.stringify(stored) !== JSON.stringify(result)) fail();
    return await finish(stored);
  } finally {
    try {
      active.stopWrite();
      if (db.isTransaction) db.exec('ROLLBACK');
    } finally {
      if (gateway) closeMainCheckpointV2Gateway(gateway);
      if (verifier) closeFreshnessJournalVerifier(verifier);
    }
  }
}
