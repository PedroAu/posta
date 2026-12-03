// Closed diagnostic for a coordinator-only systemd credential. This proves
// only that the delivered private key matches the client certificate already
// accepted by the public-binding preflight. It does not establish freshness,
// revocation, host fencing, AWS authority or permission to process work.
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import {
  createPrivateKey,
  createPublicKey,
  timingSafeEqual,
  X509Certificate,
} from "node:crypto";
import { join } from "node:path";
import { capturePlainData } from "../plain-data.mjs";
import { verifyBoundDlqPublicBinding } from "./bound-dlq-public-binding.mjs";
import { loadProtectedDlqPublicFiles } from "./protected-dlq-source.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const diagnosticUnit = "posta-coordinator-credential-check.service";
const credentialDirectory = `/run/credentials/${diagnosticUnit}`;
const credentialNames = Object.freeze({
  privateKey: "posta-dlq-client-key",
  trust: "posta-dlq-trust",
});
const inputFields = ["publicFiles", "trust", "privateKeyBytes"];
const trustFields = ["trustedPins", "expectedOrigin", "expectedServerCaSha256"];
const privateKeyLimit = 16384;
const trustLimit = 16384;
const pemPattern = /^-----BEGIN PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PRIVATE KEY-----\r?\n?$/;

const unavailable = () => new Error("protected coordinator credential unavailable");

function readCredential(name, limit) {
  const directoryBefore = lstatSync(credentialDirectory);
  const allowedOwner = typeof process.getuid === "function" ? process.getuid() : -1;
  if (!directoryBefore.isDirectory() || ![0, allowedOwner].includes(directoryBefore.uid) ||
      (directoryBefore.mode & 0o022) !== 0 || realpathSync(credentialDirectory) !== credentialDirectory) {
    throw unavailable();
  }
  const path = join(credentialDirectory, name);
  if (realpathSync(path) !== path) throw unavailable();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || ![0, allowedOwner].includes(before.uid) || before.nlink !== 1 ||
        (before.mode & 0o222) !== 0 || before.size < 1 || before.size > limit) throw unavailable();
    const bytes = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw unavailable();
      offset += count;
    }
    const after = fstatSync(fd);
    const current = lstatSync(path);
    const directoryAfter = lstatSync(credentialDirectory);
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
        current.dev !== before.dev || current.ino !== before.ino ||
        directoryAfter.dev !== directoryBefore.dev || directoryAfter.ino !== directoryBefore.ino) throw unavailable();
    return bytes;
  } finally {
    closeSync(fd);
  }
}
function loadFixedSystemdCredentials() {
  if (process.platform !== "linux" || process.env.NODE_ENV !== "test" || process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.CREDENTIALS_DIRECTORY !== credentialDirectory ||
      process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
      !/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "")) throw unavailable();
  return Object.freeze({
    privateKeyBytes: readCredential(credentialNames.privateKey, privateKeyLimit),
    trustBytes: readCredential(credentialNames.trust, trustLimit),
  });
}

export function inspectProtectedCoordinatorCredential(input) {
  let captured, loaded, certificate, privateKeyBytes, privateKey;
  try {
    captured = capturePlainData(input, inputFields);
    if (Object.keys(captured).length !== inputFields.length || !Buffer.isBuffer(captured.privateKeyBytes)) throw unavailable();
    loaded = verifyBoundDlqPublicBinding(captured.publicFiles, captured.trust);
    certificate = new X509Certificate(captured.publicFiles.certificatePem);
    privateKeyBytes = Buffer.from(captured.privateKeyBytes);
    if (!privateKeyBytes.length || privateKeyBytes.length > privateKeyLimit ||
        !pemPattern.test(new TextDecoder("utf-8", { fatal: true }).decode(privateKeyBytes))) throw unavailable();
    privateKey = createPrivateKey(privateKeyBytes);
    const actual = createPublicKey(privateKey).export({ type: "spki", format: "der" });
    const expected = certificate.publicKey.export({ type: "spki", format: "der" });
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw unavailable();
  } catch {
    throw unavailable();
  } finally {
    privateKeyBytes?.fill(0);
  }
  return Object.freeze({
    installationId: loaded.binding.installationId,
    generationId: loaded.binding.generationId,
    epochId: loaded.binding.epochId,
    sessionId: loaded.binding.sessionId,
    apiId: loaded.binding.apiId,
    certificateSha256: loaded.binding.certificateSha256,
    rootVersion: loaded.binding.rootVersion,
    bindingDigest: loaded.expectedBindingDigest,
    systemdCredentialObserved: true,
    credentialKeyMatchesCertificate: true,
    freshnessProved: false,
    admission: false,
    ack: false,
    deletePermitted: false,
    send: false,
  });
}

export function runProtectedCoordinatorCredentialCheck() {
  let credentials;
  try {
    credentials = loadFixedSystemdCredentials();
    const trust = parseStrictJson(credentials.trustBytes, { maxBytes: trustLimit });
    const independent = capturePlainData(trust, trustFields);
    if (Object.keys(independent).length !== trustFields.length) throw unavailable();
    return inspectProtectedCoordinatorCredential({
      publicFiles: loadProtectedDlqPublicFiles(),
      trust: independent,
      privateKeyBytes: credentials.privateKeyBytes,
    });
  } catch {
    throw unavailable();
  } finally {
    credentials?.privateKeyBytes.fill(0);
    credentials?.trustBytes.fill(0);
  }
}
