// Offline administrative issuer. This signs endpoint configuration only; it
// does not establish current pins, host fencing, AWS permissions or admission.
import { constants, closeSync, fstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { createHash, createPrivateKey, createPublicKey, sign, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDlqMediatorBinding } from '../server/intake/dlq-mediator-binding-loader.mjs';
import { loadMediatorBinding } from '../server/intake/mediator-binding-loader.mjs';
import { dlqMediatorEndpointSigningBytes, validateDlqServerCaPem } from '../server/intake/bound-dlq-mediator-client.mjs';
import { mainMediatorEndpointSigningBytes } from '../server/intake/bound-main-mediator-client.mjs';
import { parseStrictJson } from '../server/intake/strict-json.mjs';

export function prepareDlqEndpoint({ bundleBytes, trustedPins, origin, serverCaPem, privateKey }) {
  return prepareEndpoint({ bundleBytes, trustedPins, origin, serverCaPem, privateKey }, loadDlqMediatorBinding, dlqMediatorEndpointSigningBytes);
}

export function prepareMainEndpoint({ bundleBytes, trustedPins, origin, serverCaPem, privateKey }) {
  return prepareEndpoint({ bundleBytes, trustedPins, origin, serverCaPem, privateKey }, loadMediatorBinding, mainMediatorEndpointSigningBytes);
}

function prepareEndpoint({ bundleBytes, trustedPins, origin, serverCaPem, privateKey }, loadBinding, signingBytes) {
  if (!Buffer.isBuffer(bundleBytes) || typeof serverCaPem !== 'string' || !serverCaPem || Buffer.byteLength(serverCaPem) > 65536 || !privateKey || privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw new Error('endpoint unavailable');
  const loaded = loadBinding(bundleBytes, trustedPins);
  validateDlqServerCaPem(serverCaPem);
  const expected = loaded.publicKey.export({ type: 'spki', format: 'der' });
  const actual = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('endpoint unavailable');
  const expectedServerCaSha256 = createHash('sha256').update(serverCaPem).digest('hex');
  const bytes = signingBytes({ bindingDigest: loaded.expectedBindingDigest, origin, serverCaSha256: expectedServerCaSha256 });
  return Object.freeze({ origin, expectedOrigin: origin, expectedServerCaSha256, endpointSignature: sign(null, bytes, privateKey).toString('base64url') });
}

function readRegular(path, limit, privateFile = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const parts = [];
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size < 1 || before.size > limit || (privateFile && (before.uid !== process.getuid() || (before.mode & 0o077) !== 0 || before.nlink !== 1))) throw new Error('endpoint unavailable');
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(4096, limit + 1 - total));
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (!count) break;
      parts.push(chunk.subarray(0, count)); total += count;
      if (total > limit) throw new Error('endpoint unavailable');
    }
    const after = fstatSync(fd);
    const fields = ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs'];
    if (total !== before.size || fields.some(field => before[field] !== after[field])) throw new Error('endpoint unavailable');
    return Buffer.concat(parts, total);
  } finally {
    if (privateFile) for (const part of parts) part.fill(0);
    closeSync(fd);
  }
}

async function readPassphrase() {
  return new Promise((resolve, reject) => {
    const chunks = []; let total = 0, done = false;
    const finish = error => {
      if (done) return; done = true;
      clearTimeout(timer);
      process.stdin.off('data', data); process.stdin.off('end', end); process.stdin.off('error', fail);
      process.stdin.pause();
      if (error) { for (const chunk of chunks) chunk.fill(0); reject(error); }
      else { const result = Buffer.concat(chunks, total); for (const chunk of chunks) chunk.fill(0); resolve(result); }
    };
    const data = chunk => {
      if (!Buffer.isBuffer(chunk) || total + chunk.length > 1024) { if (Buffer.isBuffer(chunk)) chunk.fill(0); finish(new Error('endpoint unavailable')); return; }
      total += chunk.length; chunks.push(chunk);
    };
    const end = () => finish(total ? undefined : new Error('endpoint unavailable'));
    const fail = () => finish(new Error('endpoint unavailable'));
    const timer = setTimeout(fail, 10000);
    process.stdin.on('data', data); process.stdin.once('end', end); process.stdin.once('error', fail); process.stdin.resume();
  });
}

async function main(args) {
  const mainBinding = args[0] === '--main';
  if (mainBinding) args = args.slice(1);
  if (![6, 7].includes(args.length) || (args.length === 7 && args[6] !== '--passphrase-stdin')) throw new Error('endpoint unavailable');
  const [bundlePath, pinsPath, origin, caPath, keyPath, outputPath] = args;
  const bundleBytes = readRegular(bundlePath, 16384);
  const trustedPins = parseStrictJson(readRegular(pinsPath, 16384), { maxBytes: 16384 });
  const serverCaPem = readRegular(caPath, 65536).toString('utf8');
  validateDlqServerCaPem(serverCaPem);
  const bytes = readRegular(keyPath, 65536, true);
  let password;
  try {
    password = args.length === 7 ? await readPassphrase() : undefined;
    const privateKey = createPrivateKey({ key: bytes, ...(password ? { passphrase: password } : {}) });
    const endpoint = (mainBinding ? prepareMainEndpoint : prepareDlqEndpoint)({ bundleBytes, trustedPins, origin, serverCaPem, privateKey });
    writeFileSync(outputPath, `${JSON.stringify(endpoint)}\n`, { flag: 'wx', mode: 0o600 });
  } finally { bytes.fill(0); password?.fill(0); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try { await main(process.argv.slice(2)); } catch { process.stderr.write('DLQ endpoint preparation failed.\n'); process.exitCode = 1; }
}
