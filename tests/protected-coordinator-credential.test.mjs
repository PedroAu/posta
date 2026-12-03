import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareDlqBinding } from "../scripts/prepare-mediator-binding.mjs";
import { prepareDlqEndpoint } from "../scripts/prepare-dlq-endpoint.mjs";
import {
  inspectProtectedCoordinatorCredential,
  runProtectedCoordinatorCredentialCheck,
} from "../server/intake/protected-coordinator-credential.mjs";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "posta-coordinator-credential-"));
  const caKey = join(directory, "ca.key");
  const caPath = join(directory, "ca.crt");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", caKey, "-out", caPath, "-days", "30", "-subj", "/CN=fixture", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"], { stdio: "ignore" });
  chmodSync(caKey, 0o600);
  const issued = join(directory, "client");
  execFileSync("python3", ["scripts/issue-mediator-client-cert.py", "--ca-cert", caPath, "--ca-key", caKey, "--output-dir", issued, "--generation", "generation-a", "--days", "7"], { stdio: "ignore" });
  const signer = generateKeyPairSync("ed25519");
  const certificatePem = readFileSync(join(issued, "client.crt"), "utf8");
  const privateKeyBytes = readFileSync(join(issued, "client.key"));
  const serverCaPem = readFileSync(caPath, "utf8");
  const config = { installationId: "install-a", storeId: "dlq", generationId: "generation-a", epochId: "epoch-a", sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", apiId: "abcde", rootVersion: "1", table: { account: "620444453976", region: "us-east-2", tableName: "posta-fixture", tableId: "01234567-89ab-cdef-0123-456789abcdef" } };
  const bundle = prepareDlqBinding({ config, clientCertificate: new X509Certificate(certificatePem), issuerCertificate: new X509Certificate(serverCaPem), privateKey: signer.privateKey });
  const bundleBytes = Buffer.from(JSON.stringify(bundle));
  const trustedPins = { publicKeyPem: signer.publicKey.export({ type: "spki", format: "pem" }), rootVersion: "1", anchorDigest: bundle.expectedAnchorDigest, bindingDigest: bundle.expectedBindingDigest, installationId: config.installationId, generationId: config.generationId, epochId: config.epochId, sessionId: config.sessionId };
  const origin = "https://mediator.invalid";
  const endpoint = prepareDlqEndpoint({ bundleBytes, trustedPins, origin, serverCaPem, privateKey: signer.privateKey });
  return {
    directory,
    input: {
      publicFiles: { bundleBytes, ...endpoint, serverCaPem, certificatePem },
      trust: { trustedPins, expectedOrigin: origin, expectedServerCaSha256: createHash("sha256").update(serverCaPem).digest("hex") },
      privateKeyBytes,
    },
  };
}

test("closed credential diagnostic binds the systemd key without exposing it", () => {
  const f = fixture();
  try {
    const original = Buffer.from(f.input.privateKeyBytes);
    const result = inspectProtectedCoordinatorCredential(f.input);
    assert.deepEqual(result, {
      installationId: "install-a",
      generationId: "generation-a",
      epochId: "epoch-a",
      sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      apiId: "abcde",
      certificateSha256: new X509Certificate(f.input.publicFiles.certificatePem).fingerprint256.replaceAll(":", "").toLowerCase(),
      rootVersion: "1",
      bindingDigest: f.input.trust.trustedPins.bindingDigest,
      systemdCredentialObserved: true,
      credentialKeyMatchesCertificate: true,
      freshnessProved: false,
      admission: false,
      ack: false,
      deletePermitted: false,
      send: false,
    });
    assert.equal(Object.isFrozen(result), true);
    assert.equal(JSON.stringify(result).includes("PRIVATE KEY"), false);
    assert.deepEqual(f.input.privateKeyBytes, original);
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});
test("credential diagnostic rejects a different, malformed or encrypted key", () => {
  const f = fixture();
  try {
    const wrong = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
    for (const privateKeyBytes of [Buffer.from(wrong), Buffer.from("not a key"), Buffer.from("-----BEGIN ENCRYPTED PRIVATE KEY-----\nAA==\n-----END ENCRYPTED PRIVATE KEY-----\n"), Buffer.alloc(16385, 65)]) {
      assert.throws(() => inspectProtectedCoordinatorCredential({ ...f.input, privateKeyBytes }), /credential unavailable/);
    }
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("credential diagnostic rejects extra fields, accessors and changed public trust", () => {
  const f = fixture();
  try {
    assert.throws(() => inspectProtectedCoordinatorCredential({ ...f.input, path: "/tmp/key" }), /credential unavailable/);
    assert.throws(() => inspectProtectedCoordinatorCredential({ ...f.input, trust: { ...f.input.trust, expectedOrigin: "https://other.invalid" } }), /credential unavailable/);
    assert.throws(() => inspectProtectedCoordinatorCredential({
      publicFiles: f.input.publicFiles,
      trust: f.input.trust,
      get privateKeyBytes() { throw new Error("getter executed"); },
    }), /credential unavailable/);
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("fixed systemd credential source fails closed outside its diagnostic unit", () => {
  assert.throws(() => runProtectedCoordinatorCredentialCheck(), /credential unavailable/);
});

test("candidate unit is one-shot, isolated and cannot be enabled", () => {
  const unit = readFileSync("infra/aws/candidates/posta-coordinator-credential-check.service", "utf8");
  for (const line of [
    "Type=oneshot",
    "User=posta-coordinator",
    "Group=posta-channel",
    "Environment=NODE_ENV=test",
    "LoadCredentialEncrypted=posta-dlq-client-key:/etc/posta/credentials/posta-dlq-client-key.cred",
    "LoadCredential=posta-dlq-trust:/etc/posta/credentials/posta-dlq-trust.json",
    "PrivateNetwork=yes",
    "IPAddressDeny=any",
  ]) assert.equal(unit.includes(line), true, line);
  const directives = unit.split(/\r?\n/).filter(line => line && !line.startsWith("#")).join("\n");
  assert.equal(directives.includes("[Install]"), false);
  assert.equal(/SEND_ENABLED|TEST_SEND_ENABLED|AWS_|SQS|DynamoDB/.test(directives), false);
});
