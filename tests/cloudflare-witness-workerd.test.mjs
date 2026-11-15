import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { createTestHarness } from "wrangler";
import {
  administrativeWitnessProvisioningBytes,
  administrativeWitnessProvisioningReceiptBytes,
} from "../server/intake/experimental-administrative-witness-provisioning.mjs";
import { signedWitnessResponseBytes } from "../server/intake/experimental-signed-witness.mjs";
import {
  fixtureAdministrativeWitness,
  requestAdministrativeWitness,
} from "./fixtures/administrative-witness.mjs";

const origin = "https://witness.example.test";
const objectId = "b".repeat(64);
const witnessId = "witness-fixture";
const authorityDomainId = "fixture-authority";
const issuer = "https://fixture.cloudflareaccess.com";
const audience = "fixture-application-audience";
const serviceTokenId = `${"a".repeat(32)}.access`;
const accessKid = "fixture-current-key";
const fixtureToken = "fixture-token-that-never-enters-the-deployable-config";
const scriptPath = fileURLToPath(new URL(
  "./helpers/cloudflare-witness-workerd-fixture.mjs",
  import.meta.url,
));
const modulesRoot = fileURLToPath(new URL("../", import.meta.url));
const previousNodeEnv = process.env.NODE_ENV;
const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;

before(() => {
  process.env.NODE_ENV = "test";
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
});

after(() => {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
});

function accessToken(keys) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: accessKid, typ: "JWT" }))
    .toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    type: "app",
    aud: [audience],
    exp: now + 300,
    iss: issuer,
    common_name: serviceTokenId,
    iat: now - 1,
    sub: "",
  })).toString("base64url");
  const unsigned = `${header}.${payload}`;
  return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), keys.privateKey)
    .toString("base64url")}`;
}

function exchangeRequest(token, body) {
  return {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  };
}

function options({ witnessKeys, adminKeys, accessKeys }) {
  const accessJwk = {
    ...accessKeys.publicKey.export({ format: "jwk" }),
    kid: accessKid,
    alg: "RS256",
    use: "sig",
  };
  return {
    root: modulesRoot,
    workers: [{
      config: {
        name: "posta-witness-workerd-fixture",
        main: scriptPath,
        compatibility_date: "2026-11-14",
        compatibility_flags: ["nodejs_compat"],
        workers_dev: false,
        preview_urls: false,
        vars: {
          NODE_ENV: "test",
          POSTA_WITNESS_MODE: "isolated-drill",
          POSTA_WITNESS_EXPECTED_ORIGIN: origin,
          POSTA_WITNESS_OBJECT_ID: objectId,
          POSTA_WITNESS_ID: witnessId,
          POSTA_WITNESS_PRIVATE_KEY_PKCS8_B64: witnessKeys.privateKey.export({
            type: "pkcs8",
            format: "der",
          }).toString("base64"),
          POSTA_WITNESS_PUBLIC_KEY_SPKI_B64: witnessKeys.publicKey.export({
            type: "spki",
            format: "der",
          }).toString("base64"),
          POSTA_ACCESS_ISSUER: issuer,
          POSTA_ACCESS_AUDIENCE: audience,
          POSTA_ACCESS_SERVICE_TOKEN_ID: serviceTokenId,
          POSTA_ACCESS_JWKS_JSON: JSON.stringify([accessJwk]),
          POSTA_FIXTURE_MODE: "workerd-local-drill",
          POSTA_FIXTURE_TOKEN: fixtureToken,
          POSTA_FIXTURE_AUTHORITY_DOMAIN_ID: authorityDomainId,
          POSTA_FIXTURE_ADMIN_PUBLIC_KEY_SPKI_B64: adminKeys.publicKey.export({
            type: "spki",
            format: "der",
          }).toString("base64"),
        },
        durable_objects: {
          bindings: [{
            name: "POSTA_ADMINISTRATIVE_WITNESS",
            class_name: "FixturePostaAdministrativeWitness",
          }],
        },
        exports: {
          FixturePostaAdministrativeWitness: {
            type: "durable-object",
            storage: "sqlite",
          },
        },
      },
    }],
  };
}

test("Workerd persists the provisioned witness and monotonic exchange across restarts", {
  timeout: 30000,
}, async t => {
  const witnessKeys = generateKeyPairSync("ed25519");
  const adminKeys = generateKeyPairSync("ed25519");
  const accessKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const configuration = { witnessKeys, adminKeys, accessKeys };
  const { plan } = fixtureAdministrativeWitness();
  const witnessPublicKeySha256 = createHash("sha256").update(witnessKeys.publicKey.export({
    type: "spki",
    format: "der",
  })).digest("hex");
  const authorization = {
    format: 1,
    authorityDomainId,
    objectId,
    witnessId,
    witnessPublicKeySha256,
    plan,
  };
  const envelope = {
    authorization,
    signature: sign(null, administrativeWitnessProvisioningBytes(authorization), adminKeys.privateKey)
      .toString("base64url"),
  };
  const token = accessToken(accessKeys);
  const runtime = createTestHarness(options(configuration));
  t.after(() => runtime.close());
  await runtime.listen();

  const beforeProvisioning = await runtime.fetch(
    `${origin}/v1/witness/exchange`,
    exchangeRequest(token, requestAdministrativeWitness(plan, "reserve")),
  );
  assert.equal(beforeProvisioning.status, 503);

  const rejectedProvisioning = await runtime.fetch(`${origin}/__posta_fixture/provision`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-posta-fixture-token": "wrong" },
    body: JSON.stringify(envelope),
  });
  assert.equal(rejectedProvisioning.status, 503);

  const provisioned = await runtime.fetch(`${origin}/__posta_fixture/provision`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-posta-fixture-token": fixtureToken },
    body: JSON.stringify(envelope),
  });
  assert.equal(provisioned.status, 200, JSON.stringify(runtime.getLogs()));
  const receiptEnvelope = await provisioned.json();
  assert.equal(receiptEnvelope.receipt.witnessId, witnessId);
  assert.equal(verify(
    null,
    administrativeWitnessProvisioningReceiptBytes(receiptEnvelope.receipt),
    witnessKeys.publicKey,
    Buffer.from(receiptEnvelope.signature, "base64url"),
  ), true);

  const reserved = await runtime.fetch(
    `${origin}/v1/witness/exchange`,
    exchangeRequest(token, requestAdministrativeWitness(plan, "reserve")),
  );
  assert.equal(reserved.status, 200);
  const reservedEnvelope = await reserved.json();
  assert.equal(reservedEnvelope.response.state, "PREPARED");
  assert.equal(reservedEnvelope.response.witnessVersion, "2");
  assert.equal(verify(null, signedWitnessResponseBytes(reservedEnvelope.response), witnessKeys.publicKey,
    Buffer.from(reservedEnvelope.signature, "base64url")), true);

  await runtime.getWorker().evictDurableObject("POSTA_ADMINISTRATIVE_WITNESS", {
    name: objectId,
  });
  const observed = await runtime.fetch(
    `${origin}/v1/witness/exchange`,
    exchangeRequest(token, requestAdministrativeWitness(plan, "observe", {
      challenge: Buffer.alloc(32, 8).toString("base64url"),
    })),
  );
  assert.equal(observed.status, 200);
  const observedEnvelope = await observed.json();
  assert.equal(observedEnvelope.response.state, "PREPARED");
  assert.equal(observedEnvelope.response.witnessVersion, "2");

  const resolved = await runtime.fetch(
    `${origin}/v1/witness/exchange`,
    exchangeRequest(token, requestAdministrativeWitness(plan, "resolve", {
      challenge: Buffer.alloc(32, 9).toString("base64url"),
    })),
  );
  assert.equal(resolved.status, 200);
  const resolvedEnvelope = await resolved.json();
  assert.equal(resolvedEnvelope.response.state, "RESOLVED");
  assert.equal(resolvedEnvelope.response.winner, "PENDING");
  assert.equal(resolvedEnvelope.response.witnessVersion, "3");

  await runtime.getWorker().evictDurableObject("POSTA_ADMINISTRATIVE_WITNESS", {
    name: objectId,
  });
  const finalObservation = await runtime.fetch(
    `${origin}/v1/witness/exchange`,
    exchangeRequest(token, requestAdministrativeWitness(plan, "observe", {
      challenge: Buffer.alloc(32, 10).toString("base64url"),
    })),
  );
  assert.equal(finalObservation.status, 200);
  const finalEnvelope = await finalObservation.json();
  assert.equal(finalEnvelope.response.state, "RESOLVED");
  assert.equal(finalEnvelope.response.winner, "PENDING");
  assert.equal(finalEnvelope.response.witnessVersion, "3");
});
