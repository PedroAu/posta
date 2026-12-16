// Pre-activation only. Both sealed SQLite files must already be under a
// continuous external writer fence. Never use immutable=1 on an active store.
import {createHash} from 'node:crypto';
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
import {verifyClosedOwnerRevisionOrigin,verifyClosedOwnerRevisionLiveOrigin} from './owner-revision-origin.mjs';

const message = 'Cópias de revisão indisponíveis.';
const fail = () => { throw new Error(message); };
const exact = (input,fields) => {
  const data = capturePlainData(input,fields);
  if (Object.keys(data).length !== fields.length) fail();
  return data;
};
const big = {bigint:true};
const fileFields = ['dev','ino','nlink','uid','gid','mode','size','ctimeNs','mtimeNs'];
const same = (a,b) => fileFields.every(k => a[k] === b[k]);

function readOnly(fd) {
  const flags = /^flags:\s+([0-7]+)$/m.exec(readFileSync('/proc/self/fdinfo/'+fd,'ascii'));
  // Exclude writable access and O_PATH descriptors.
  if (!flags || (Number.parseInt(flags[1],8) & 0o10000003) !== 0) fail();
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
    readOnly(fd);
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
function openActive(input, selection, databases) {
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
  readOnly(fd);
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
  function check() {
    if (!same(file,fstatSync(fd,big)) || !same(current,lstatSync(parent,big))) fail();
    const now = sidecars();
    for (const [i,entry] of opened.entries()) {
      const matches = i === 2 ? identity : same;
      if (!now[i] || !matches(entry,now[i]) || !matches(entry,fstatSync(handles[i],big))) fail();
    }
  }
  function inspect() {
    check();
    readOnly(fd);
    readOnly(handles[0]);
    if (realpathSync(path) !== path || opened.some(entry => copies(entry,fd).length !== 1)) fail();
  }
  inspect();
  return {file,check,inspect,db};
}

function pin(input, keys) {
  const {fd,path,anchorBytes,integrityKey} = exact(input,['fd','path','anchorBytes','integrityKey']);
  if (!Buffer.isBuffer(anchorBytes) || anchorBytes.length > 16384 ||
      !Buffer.isBuffer(integrityKey) || integrityKey.length !== 32) fail();
  const key = Buffer.from(integrityKey);
  keys.push(key);
  const bytes = Buffer.from(anchorBytes);
  const anchor = parseMainCheckpointAnchor(bytes);
  if (!canonicalMainCheckpointV2AnchorBytes(anchor).equals(bytes)) fail();
  const pinned = pinFile({fd,path}), {file} = pinned;
  const snapshot = {integrityKey:key,anchorBytes:bytes,mainDev:String(file.dev),mainIno:String(file.ino)};
  assertMainCheckpointV2AnchorBinding(anchor,snapshot);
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
    if (sqliteFd !== undefined) readOnly(sqliteFd);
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
  return verifyPinned(session, client, input, true, inspection);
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
    outcome = await verifyPinned(session,client,input,true,inspection,revision);
  } catch { throw consentDomainFailure(503); }
  if (outcome.status !== 200) throw consentDomainFailure(outcome.status);
  return outcome.result;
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
    const fingerprint = createHash('sha256').update(JSON.stringify(['posta/login-request/v1',anchor.ownerEmail])).digest('hex');
    const login = db.prepare(`SELECT o.operation_id FROM main.login_operations o
      JOIN main.sessions s ON s.token=o.session_token AND s.user=o.user_id AND s.expires=o.expires
      WHERE o.state='active' AND o.session_token=? AND o.user_id=? AND o.tenant=?
      AND typeof(o.operation_id)='text' AND typeof(s.expires)='integer' AND typeof(o.expires)='integer'
      AND o.request_fingerprint=?`)
      .get(inspection.session,selection.actor,selection.tenantId,fingerprint);
    if (!login || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(login.operation_id)) fail();
    const id = operationalAuthAuthorityId(anchor,{operation:'auth.login',operationId:login.operation_id});
    if (!db.prepare("SELECT 1 FROM main.posta_freshness_log WHERE operation_type='auth-session' AND operation_id=?").get(id)) fail();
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

async function verifyPinned(session, client, input, live, inspection, revision) {
  const databases = [], keys = [];
  try {
    if (process.platform !== 'linux') fail();
    const fields = ['selection','source','target','verifiedHandover','finalizationBytes','assertFence','provenance'];
    const data = exact(input,live ? [...fields,'active','authFingerprintKey'] : fields);
    const provenance = exact(data.provenance,['link','seal']);
    if (!Buffer.isBuffer(data.finalizationBytes) || data.finalizationBytes.length > 65536) fail();
    const finalizationBytes = Buffer.from(data.finalizationBytes);
    const verifiedHandover = data.verifiedHandover;
    const liveSelection = live && captureOwnerRevisionLiveSelection(data.selection);
    const selection = live ? liveSelection.archive : captureOwnerRevisionSelection(data.selection);
    const guard = () => {
      requireSynchronousGuard(data.assertFence(),message,false);
      if (live) assertClosedOwnerRevisionLiveSelection(session,liveSelection);
      else assertClosedOwnerRevisionSelection(session,selection);
    };
    guard();
    const source = pin(data.source,keys), target = pin(data.target,keys);
    const link = pinFile(provenance.link), seal = pinFile(provenance.seal);
    const pinned = [source,target,link,seal];
    if (new Set(pinned.map(({file}) => String(file.dev)+'/'+String(file.ino))).size !== pinned.length) fail();
    if (selection.mainDev !== target.snapshot.mainDev || selection.mainIno !== target.snapshot.mainIno ||
        selection.anchorSha256 !== createHash('sha256').update(target.snapshot.anchorBytes).digest('hex')) fail();
    function assertFence() {
      guard();
      for (const pin of pinned) pin.check();
      return true;
    }
    assertFence();
    assertOwnerRevisionMigrationFiles({source,target,link,seal,selection,verifiedHandover,finalizationBytes,assertFence});
    const audit = {verifiedHandover,finalizationBytes,selection,assertFence,source:source.open(databases),target:target.open(databases)};
    assertFence();
    let report, outcome;
    if (live) {
      const key = data.authFingerprintKey;
      if (!Buffer.isBuffer(key) || key.length !== 32 ||
          createHash('sha256').update(key).digest('hex') !== target.anchor.authFingerprintKeySha256 ||
          key.equals(source.snapshot.integrityKey) || key.equals(target.snapshot.integrityKey)) fail();
      const authKey = Buffer.from(key);
      keys.push(authKey);
      const active = openActive(data.active,liveSelection,databases);
      pinned.push(active);
      assertFence();
      const version = active.db.prepare('PRAGMA main.data_version').get().data_version;
      report = await verifyClosedOwnerRevisionLiveOrigin(session,client,
        {...audit,selection:liveSelection,activeDb:active.db,authKey});
      report = {...report,activeWalVerified:true};
      if (inspection) {
        assertFence();
        outcome = verifyLogin(active.db,target.anchor,selection,inspection,version,revision);
        report.ownerSessionVerified = true;
      }
    } else report = await verifyClosedOwnerRevisionOrigin(session,client,audit);
    assertFence();
    for (const pin of pinned) pin.inspect();
    if (revision) return outcome;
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
