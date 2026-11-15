// Fixed Linux host source for public mediator files. Private key and pins must
// arrive separately from trusted authorities. Local files do not prove freshness
// or prevent a joint rollback; callers must keep production admission closed.
import { constants, closeSync, fstatSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parseStrictJson } from './strict-json.mjs';

const script = '/opt/posta-supervisor/lib/posta_protected_mediator_source.py';
const unavailable = () => new Error('protected mediator source unavailable');

export function loadProtectedDlqPublicFiles() {
  if (process.platform !== 'linux') throw unavailable();
  for (const path of ['/', '/opt', '/opt/posta-supervisor', '/opt/posta-supervisor/lib']) {
    const info = lstatSync(path);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) throw unavailable();
  }
  if (realpathSync(script) !== script) throw unavailable();
  const fd = openSync(script, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC);
  try {
    const info = fstatSync(fd), current = lstatSync(script);
    if (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o022) !== 0 || info.dev !== current.dev || info.ino !== current.ino) throw unavailable();
    // Execute the descriptor, not a second pathname lookup. Python reads only
    // the fixed root-owned public files; no keys or caller paths cross argv.
    const child = spawnSync('/usr/bin/python3', ['-I', '-B', '/proc/self/fd/3'], { stdio: ['ignore', 'pipe', 'pipe', fd], timeout: 5000, maxBuffer: 180000, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
    if (child.error || child.status !== 0 || !Buffer.isBuffer(child.stdout)) throw unavailable();
    const raw = parseStrictJson(child.stdout, { maxBytes: 180000 });
    const fields = ['bundle', 'endpoint', 'serverCa', 'certificate'];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== fields.length || fields.some(key => typeof raw[key] !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw[key]))) throw unavailable();
    const decode = key => { const bytes = Buffer.from(raw[key], 'base64'); if (bytes.toString('base64') !== raw[key]) throw unavailable(); return bytes; };
    const bundleBytes = decode('bundle');
    const endpoint = parseStrictJson(decode('endpoint'), { maxBytes: 4096 });
    if (!endpoint || typeof endpoint !== 'object' || Array.isArray(endpoint) || Object.keys(endpoint).sort().join(',') !== 'endpointSignature,expectedOrigin,expectedServerCaSha256,origin') throw unavailable();
    return Object.freeze({ bundleBytes, ...endpoint, serverCaPem: new TextDecoder('utf-8', { fatal: true }).decode(decode('serverCa')), certificatePem: new TextDecoder('utf-8', { fatal: true }).decode(decode('certificate')) });
  } finally { closeSync(fd); }
}
