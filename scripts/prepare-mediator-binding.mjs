// Run on the trusted administrative issuer, not the Posta application host.
// This prepares signed configuration; it does not provision AWS or establish
// an independent current root, fence, credential isolation, or permission.
import { constants as fsConstants, closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash, createPrivateKey, createPublicKey, sign, X509Certificate } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authorityAnchorSigningBytes } from '../server/intake/signed-authority-anchor.mjs';
import { mediatorBindingBytes } from '../server/intake/mediator-composition-candidate.mjs';
import { dlqMediatorBindingBytes } from '../server/intake/dlq-mediator-composition.mjs';
import { parseStrictJson } from '../server/intake/strict-json.mjs';

function readRegular(path, limit, privateFile = false) {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  const parts = [];
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size < 1 || before.size > limit || (privateFile && (before.uid !== process.getuid() || (before.mode & 0o077) !== 0 || before.nlink !== 1))) throw new Error('issuer input unavailable');
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(4096, limit + 1 - total));
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (!count) break;
      parts.push(chunk.subarray(0, count)); total += count;
      if (total > limit) throw new Error('issuer input unavailable');
    }
    const after = fstatSync(fd), fields = ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs'];
    if (total !== before.size || fields.some(field => before[field] !== after[field])) throw new Error('issuer input unavailable');
    return Buffer.concat(parts, total);
  } finally {
    if (privateFile) for (const part of parts) part.fill(0);
    closeSync(fd);
  }
}

function cert(path) {
  return new X509Certificate(readRegular(path, 16384));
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
      if (!Buffer.isBuffer(chunk) || total + chunk.length > 1024) { if (Buffer.isBuffer(chunk)) chunk.fill(0); finish(new Error('passphrase unavailable')); return; }
      total += chunk.length; chunks.push(chunk);
    };
    const end = () => finish(total ? undefined : new Error('passphrase unavailable'));
    const fail = () => finish(new Error('passphrase unavailable'));
    const timer = setTimeout(fail, 10000);
    process.stdin.on('data', data); process.stdin.once('end', end); process.stdin.once('error', fail); process.stdin.resume();
  });
}

export function prepareBinding({ config, clientCertificate, issuerCertificate, privateKey }) {
  const fields = ['installationId', 'storeId', 'generationId', 'epochId', 'apiId', 'rootVersion', 'table'];
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.keys(config).length !== fields.length || fields.some(k => !Object.hasOwn(config, k)) || !privateKey || privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw new Error('binding unavailable');
  const now = Date.now();
  const valid = c => Number.isFinite(Date.parse(c.validFrom)) && Number.isFinite(Date.parse(c.validTo)) && now >= Date.parse(c.validFrom) && now < Date.parse(c.validTo);
  if (!(clientCertificate instanceof X509Certificate) || !(issuerCertificate instanceof X509Certificate) || !valid(clientCertificate) || !valid(issuerCertificate) || clientCertificate.ca || !issuerCertificate.ca || !clientCertificate.checkIssued(issuerCertificate) || !clientCertificate.verify(issuerCertificate.publicKey) || !clientCertificate.keyUsage?.includes('1.3.6.1.5.5.7.3.2') || clientCertificate.publicKey.asymmetricKeyType !== 'rsa' || (clientCertificate.publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 || (clientCertificate.publicKey.asymmetricKeyDetails?.modulusLength ?? 0) > 4096) throw new Error('certificate unavailable');
  if (config.table?.account !== '620444453976' || config.table?.region !== 'us-east-2') throw new Error('authority target unavailable');
  const payload = { format: 1, installationId: config.installationId, storeId: config.storeId, rootVersion: config.rootVersion, table: config.table };
  const anchorBytes = authorityAnchorSigningBytes(payload);
  const anchorDigest = createHash('sha256').update(anchorBytes).digest('hex');
  const binding = { installationId: config.installationId, storeId: config.storeId, generationId: config.generationId, epochId: config.epochId, apiId: config.apiId, certificateSha256: clientCertificate.fingerprint256.replaceAll(':', '').toLowerCase(), anchorDigest, rootVersion: config.rootVersion };
  const bytes = mediatorBindingBytes(binding);
  return Object.freeze({ envelope: { payload, signature: sign(null, anchorBytes, privateKey).toString('base64url') }, binding, bindingSignature: sign(null, bytes, privateKey).toString('base64url'), expectedAnchorDigest: anchorDigest, expectedBindingDigest: createHash('sha256').update(bytes).digest('hex'), expectedRootVersion: config.rootVersion, publicKeyPem: createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }) });
}

// A separate signed domain binds the DLQ session to the same certificate and
// installation. It does not initialize the authority or prove current pins.
export function prepareDlqBinding({ config, clientCertificate, issuerCertificate, privateKey }) {
  const fields = ['installationId', 'storeId', 'generationId', 'epochId', 'sessionId', 'apiId', 'rootVersion', 'table'];
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.keys(config).length !== fields.length || fields.some(k => !Object.hasOwn(config, k)) || config.storeId !== 'dlq') throw new Error('binding unavailable');
  const { sessionId, ...regularConfig } = config;
  const regular = prepareBinding({ config: regularConfig, clientCertificate, issuerCertificate, privateKey });
  const binding = { installationId: config.installationId, generationId: config.generationId, epochId: config.epochId, sessionId, apiId: config.apiId, certificateSha256: regular.binding.certificateSha256, anchorDigest: regular.expectedAnchorDigest, rootVersion: config.rootVersion };
  const bytes = dlqMediatorBindingBytes(binding);
  return Object.freeze({ envelope: regular.envelope, binding, bindingSignature: sign(null, bytes, privateKey).toString('base64url'), expectedAnchorDigest: regular.expectedAnchorDigest, expectedBindingDigest: createHash('sha256').update(bytes).digest('hex'), expectedRootVersion: config.rootVersion, publicKeyPem: regular.publicKeyPem });
}

async function main(args) {
  if (![5, 6].includes(args.length) || (args.length === 6 && args[5] !== '--passphrase-stdin')) throw new Error('expected config, client certificate, issuer certificate, signing key and new output directory');
  const [configPath, clientPath, issuerPath, keyPath, output] = args;
  const config = parseStrictJson(readRegular(configPath, 16384), { maxBytes: 16384 });
  const keyBytes = readRegular(keyPath, 65536, true);
  let privateKey, passphrase;
  try {
    passphrase = args.length === 6 ? await readPassphrase() : undefined;
    privateKey = createPrivateKey({ key: keyBytes, ...(passphrase ? { passphrase } : {}) });
  } finally { keyBytes.fill(0); passphrase?.fill(0); }
  const prepare = Object.hasOwn(config ?? {}, 'sessionId') ? prepareDlqBinding : prepareBinding;
  const bundle = prepare({ config, clientCertificate: cert(clientPath), issuerCertificate: cert(issuerPath), privateKey });
  const directory = resolve(output);
  mkdirSync(directory, { mode: 0o700 });
  // Failure after creation leaves evidence in place; it never reports an
  // emitted bundle as durable if a required sync fails.
  const file = openSync(resolve(directory, 'binding.json'), fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try { writeFileSync(file, `${JSON.stringify(bundle, null, 2)}\n`); fsyncSync(file); }
  finally { closeSync(file); }
  for (const path of [directory, realpathSync(dirname(directory))]) {
    const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  process.stdout.write(`${JSON.stringify({ expectedAnchorDigest: bundle.expectedAnchorDigest, expectedBindingDigest: bundle.expectedBindingDigest, expectedRootVersion: bundle.expectedRootVersion, certificateSha256: bundle.binding.certificateSha256 })}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try { await main(process.argv.slice(2)); } catch { process.stderr.write('Mediator binding preparation failed; inspect inputs and any newly created output directory.\n'); process.exitCode = 1; }
}
