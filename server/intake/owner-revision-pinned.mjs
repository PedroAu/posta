// Pre-activation only. Both sealed SQLite files must already be under a
// continuous external writer fence. Never use immutable=1 on an active store.
import {createHash} from 'node:crypto';
import {fstatSync,lstatSync,readFileSync,readdirSync,realpathSync} from 'node:fs';
import {dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {capturePlainData} from '../plain-data.mjs';
import {requireSynchronousGuard} from './guard-result.mjs';
import {assertMainCheckpointV2AnchorBinding,canonicalMainCheckpointV2AnchorBytes,
  parseMainCheckpointAnchor} from './main-checkpoint-v2-anchor.mjs';
import {assertClosedOwnerRevisionSelection} from './operational-owner-revision-scope.mjs';
import {captureOwnerRevisionSelection} from './owner-revision-selection.mjs';
import {verifyClosedOwnerRevisionOrigin} from './owner-revision-origin.mjs';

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

function pin(input, keys) {
  const {fd,path,anchorBytes,integrityKey} = exact(input,['fd','path','anchorBytes','integrityKey']);
  if (!Number.isSafeInteger(fd) || fd < 3 || typeof path !== 'string' || realpathSync(path) !== path ||
      !Buffer.isBuffer(anchorBytes) || anchorBytes.length > 16384 ||
      !Buffer.isBuffer(integrityKey) || integrityKey.length !== 32) fail();
  const key = Buffer.from(integrityKey);
  keys.push(key);
  const bytes = Buffer.from(anchorBytes);
  const anchor = parseMainCheckpointAnchor(bytes);
  const file = fstatSync(fd,big);
  const directory = dirname(path);
  const parent = lstatSync(directory,big);
  const owner = BigInt(process.geteuid());
  if (!parent.isDirectory() || ![owner,0n].includes(parent.uid) || (parent.mode & 0o022n) !== 0n ||
      !file.isFile() || file.size === 0n || file.nlink !== 1n || ![owner,0n].includes(file.uid) ||
      ![0o400n,0o440n].includes(file.mode & 0o7777n) ||
      (file.mode & 0o040n && file.gid !== BigInt(process.getegid())) ||
      !canonicalMainCheckpointV2AnchorBytes(anchor).equals(bytes)) fail();
  const snapshot = {integrityKey:key,anchorBytes:bytes,mainDev:String(file.dev),mainIno:String(file.ino)};
  assertMainCheckpointV2AnchorBinding(anchor,snapshot);
  readOnly(fd);
  function check() {
    if (!same(file,fstatSync(fd,big)) || !same(file,lstatSync(path,big)) ||
        !same(parent,lstatSync(directory,big))) fail();
    if (sqliteFd !== undefined && !same(file,fstatSync(sqliteFd,big))) fail();
  }
  let sqliteFd;
  function inspect() {
    check();
    if (realpathSync(path) !== path) fail();
    for (const suffix of ['-wal','-shm','-journal']) {
      if (lstatSync(path+suffix,{throwIfNoEntry:false})) fail();
    }
    readOnly(fd);
    if (sqliteFd !== undefined) readOnly(sqliteFd);
  }
  // SQLite may resolve /proc/self/fd/N to a pathname before reopening it.
  // Require exactly one additional kernel descriptor to this same inode.
  function copies() {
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
  function open(databases) {
    inspect();
    if (copies().length !== 0) fail();
    const db = new DatabaseSync('file:/proc/self/fd/'+fd+'?mode=ro&immutable=1',{readOnly:true});
    databases.push(db);
    const found = copies();
    if (found.length !== 1) fail();
    sqliteFd = found[0];
    inspect();
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0');
    const files = db.prepare('PRAGMA database_list').all();
    if (files.length !== 1 || files[0].name !== 'main' || files[0].file !== path) fail();
    return {...snapshot,db};
  }
  return {check,inspect,open,snapshot};
}

// Borrow caller descriptors without exposing a DB handle or retaining a key.
// Only the closed origin verifier can run while the pinned connections exist.
export async function verifyPinnedOwnerRevisionOrigin(session, client, input) {
  const databases = [], keys = [];
  try {
    if (process.platform !== 'linux') fail();
    const data = exact(input,['selection','source','target','verifiedHandover','finalizationBytes','assertFence']);
    const selection = captureOwnerRevisionSelection(data.selection);
    const guard = () => {
      requireSynchronousGuard(data.assertFence(),message,false);
      assertClosedOwnerRevisionSelection(session,selection);
    };
    guard();
    const source = pin(data.source,keys), target = pin(data.target,keys);
    if (source.snapshot.mainDev === target.snapshot.mainDev && source.snapshot.mainIno === target.snapshot.mainIno) fail();
    if (selection.mainDev !== target.snapshot.mainDev || selection.mainIno !== target.snapshot.mainIno ||
        selection.anchorSha256 !== createHash('sha256').update(target.snapshot.anchorBytes).digest('hex')) fail();
    function assertFence() {
      guard();
      source.check();
      target.check();
      return true;
    }
    assertFence();
    const audit = {...data,selection,assertFence,source:source.open(databases),target:target.open(databases)};
    assertFence();
    const report = await verifyClosedOwnerRevisionOrigin(session,client,audit);
    assertFence();
    source.inspect();
    target.inspect();
    return Object.freeze({...report,descriptorsVerified:true});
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
