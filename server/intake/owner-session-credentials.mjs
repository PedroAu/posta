// Reader for the V5 owner-session keys delivered as systemd credentials
// (LoadCredential names under $CREDENTIALS_DIRECTORY). Fails closed: every
// refusal is the same generic error, with no path, byte or errno detail.
// The caller passes the expected uid explicitly and must zero the returned keys.
import {createHash,timingSafeEqual} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync} from 'node:fs';
import {join} from 'node:path';

export const OWNER_SESSION_ISSUE_CREDENTIAL = 'posta-owner-session-issue-key';
export const OWNER_SESSION_LOOKUP_CREDENTIAL = 'posta-owner-session-lookup-key';
const KEY_BYTES = 32;
const refuse = () => new Error('Credenciais de sessão indisponíveis.');
const sha256 = bytes => createHash('sha256').update(bytes).digest();

function readOne(directory,name,uid) {
  let fd;
  const scratch = Buffer.alloc(KEY_BYTES + 1), key = Buffer.alloc(KEY_BYTES);
  let ok = false;
  try {
    const info = fstatSync(fd = openSync(join(directory,name),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o7777) !== 0o400 ||
        info.nlink !== 1 || info.size !== KEY_BYTES) throw refuse();
    if (readSync(fd,scratch,0,KEY_BYTES + 1,0) !== KEY_BYTES) throw refuse();
    scratch.copy(key,0,0,KEY_BYTES);
    ok = true;
    return key;
  } catch { throw refuse(); } finally {
    scratch.fill(0);
    if (!ok) key.fill(0);
    if (fd !== undefined) closeSync(fd);
  }
}

const MAX_UID = 0xFFFFFFFF;
const MAX_ANCHOR_BYTES = 16384;
// Node has no openat: the directory is pinned by an O_DIRECTORY|O_NOFOLLOW fd
// whose dev/ino must match the lstat, and is re-lstat'ed after the reads. Files
// are still opened by path, so a swap between those checks is only detected, not
// prevented (residual: a swapped directory's keys are discarded, never returned).
function readKeyFiles({directory,expectedUid}) {
  if (typeof directory !== 'string' || !directory || !Number.isInteger(expectedUid) || expectedUid < 0 || expectedUid > MAX_UID) throw refuse();
  let issueKey,lookupKey,dirFd;
  try {
    const before = lstatSync(directory);
    dirFd = openSync(directory,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const info = fstatSync(dirFd);
    if (!before.isDirectory() || !info.isDirectory() || info.dev !== before.dev || info.ino !== before.ino ||
        ![0,expectedUid].includes(info.uid) || info.mode & 0o022) throw refuse();
    issueKey = readOne(directory,OWNER_SESSION_ISSUE_CREDENTIAL,expectedUid);
    lookupKey = readOne(directory,OWNER_SESSION_LOOKUP_CREDENTIAL,expectedUid);
    const after = lstatSync(directory);
    if (after.dev !== info.dev || after.ino !== info.ino || !after.isDirectory() || issueKey.equals(lookupKey)) throw refuse();
    return {issueKey,lookupKey};
  } catch {
    issueKey?.fill(0); lookupKey?.fill(0);
    throw refuse();
  } finally { if (dirFd !== undefined) closeSync(dirFd); }
}
// Test-only: structure without the anchor digest. Never call from production.
export const __testOnlyReadKeyFilesWithoutDigest = readKeyFiles;

// Production entry: also checks both digests against the pinned anchor.
export function readOwnerSessionCredentials({directory,expectedUid,anchorBytes}) {
  if (!Buffer.isBuffer(anchorBytes) || anchorBytes.length > MAX_ANCHOR_BYTES) throw refuse();
  const keys = readKeyFiles({directory,expectedUid});
  try {
    const anchor = JSON.parse(anchorBytes);
    const expected = [anchor.issueKeySha256,anchor.lookupKeySha256].map(value => {
      if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw refuse();
      return Buffer.from(value,'hex');
    });
    if (!timingSafeEqual(sha256(keys.issueKey),expected[0]) || !timingSafeEqual(sha256(keys.lookupKey),expected[1])) throw refuse();
    return keys;
  } catch {
    keys.issueKey.fill(0); keys.lookupKey.fill(0);
    throw refuse();
  }
}
