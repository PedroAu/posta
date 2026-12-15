import {createHash} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync} from 'node:fs';
import {parseStrictJson} from './strict-json.mjs';
import {captureOwnerSesConfig} from './owner-ses-contract.mjs';

const unavailable = () => new Error('owner SES material unavailable');
const same = (a,b) => ['dev','ino','uid','gid','mode','nlink','size','mtimeNs','ctimeNs'].every(key => a[key] === b[key]);
let loaded = false;

function read(directory, name, maximum) {
  const path = directory+'/'+name;
  let fd, bytes;
  try {
    fd = openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK|constants.O_CLOEXEC);
    const before = fstatSync(fd,{bigint:true});
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.geteuid()) ||
        ![0n,BigInt(process.getegid())].includes(before.gid) || (before.mode & 0o7777n) !== 0o400n ||
        before.size <= 0n || before.size > BigInt(maximum)) throw unavailable();
    bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd,bytes,offset,bytes.length-offset,offset);
      if (count <= 0) throw unavailable();
      offset += count;
    }
    if (!same(before,fstatSync(fd,{bigint:true})) || !same(before,lstatSync(path,{bigint:true}))) throw unavailable();
    return bytes;
  } catch {
    bytes?.fill(0);
    throw unavailable();
  } finally { if (fd !== undefined) closeSync(fd); }
}

// The coordinator receives only the pinned, public binding. Its unit must
// never receive the sender's temporary credentials or the diagnostics keys.
export function loadOwnerSesMaterial(...unexpected) {
  const role = process.env.POSTA_INTAKE_ROLE;
  const directory = role === 'owner-ses' ? '/run/credentials/posta-owner-ses.service' :
    role === 'coordinator' ? '/run/credentials/posta-intake-coordinator.service' : null;
  if (unexpected.length || loaded || !directory || process.env.CREDENTIALS_DIRECTORY !== directory ||
      process.platform !== 'linux' || process.env.NODE_ENV !== 'production' || process.env.POSTA_TEST_SLICE !== undefined ||
      process.env.SYSTEMD_EXEC_PID !== String(process.pid) || process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined ||
      !/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? '') || process.argv.length !== 1 ||
      process.getuid() <= 0 || process.getuid() !== process.geteuid() || process.getgid() !== process.getegid()) throw unavailable();
  loaded = true;
  try {
    const parent = lstatSync(directory,{bigint:true});
    if (!parent.isDirectory() || parent.uid !== BigInt(process.geteuid()) ||
        ![0n,BigInt(process.getegid())].includes(parent.gid) || ![0o500n,0o700n].includes(parent.mode & 0o7777n)) throw unavailable();
    const bytes = read(directory,'posta-owner-ses-config',16384);
    const pin = read(directory,'posta-owner-ses-config-sha256',65);
    if (!pin.equals(Buffer.from(createHash('sha256').update(bytes).digest('hex')+'\n'))) throw unavailable();
    const config = captureOwnerSesConfig(parseStrictJson(bytes,{maxBytes:16384,maxDepth:3}));
    if (role === 'coordinator') {
      if (!same(parent,lstatSync(directory,{bigint:true}))) throw unavailable();
      return Object.freeze({config});
    }
    const secret = read(directory,'posta-owner-ses-credentials',16384);
    try {
      if (!same(parent,lstatSync(directory,{bigint:true}))) throw unavailable();
      const credentials = parseStrictJson(secret,{maxBytes:16384,maxDepth:2});
      return Object.freeze({config,credentials:Object.freeze(credentials)});
    } finally { secret.fill(0); }
  } catch { throw unavailable(); }
}
