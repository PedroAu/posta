import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import {
  createIsolatedWitnessDurableObject,
  createIsolatedWitnessRouter,
} from "../infra/cloudflare/witness/src/isolated-witness-runtime.mjs";
import {
  administrativeWitnessSqliteSchema,
  administrativeWitnessSqliteTable,
  serializeAdministrativeWitnessState,
} from "../server/intake/experimental-administrative-witness-sqlite.mjs";
import { signedWitnessResponseBytes } from "../server/intake/experimental-signed-witness.mjs";
import {
  fixtureAdministrativeWitness,
  requestAdministrativeWitness,
} from "./fixtures/administrative-witness.mjs";

const previousNodeEnv = process.env.NODE_ENV;
const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
const witnessKeys = generateKeyPairSync("ed25519");
const wrongWitnessKeys = generateKeyPairSync("ed25519");
const accessKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const origin = "https://witness.example.test";
const objectId = "b".repeat(64);
const witnessId = "witness-fixture";
const issuer = "https://fixture.cloudflareaccess.com";
const audience = "fixture-application-audience";
const serviceTokenId = `${"a".repeat(32)}.access`;
const kid = "fixture-current-key";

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

class FixtureStorage {
  constructor(state, { provisioned = true } = {}) {
    this.value = state ? serializeAdministrativeWitnessState(state) : null;
    this.statements = [];
    this.schemaRows = provisioned ? [{ type: "table", name: administrativeWitnessSqliteTable,
      tbl_name: administrativeWitnessSqliteTable, sql: administrativeWitnessSqliteSchema }] : [];
    this.sql = { exec: (query, ...bindings) => this.exec(query, bindings) };
  }

  transactionSync(callback) {
    const previous = this.value;
    try {
      const result = callback();
      assert.equal(typeof result?.then, "undefined");
      return result;
    } catch (error) {
      this.value = previous;
      throw error;
    }
  }

  exec(query, bindings) {
    this.statements.push(query);
    if (query.startsWith("SELECT type, name")) {
      return { toArray: () => this.schemaRows, rowsWritten: 0 };
    }
    if (query.startsWith("SELECT state_json")) {
      const rows = this.value && JSON.parse(this.value).operationId === bindings[0]
        ? [{ state_json: this.value }]
        : [];
      return { toArray: () => rows, rowsWritten: 0 };
    }
    if (query.startsWith("UPDATE posta_administrative_witness_state")) {
      const [next, operationId, previous] = bindings;
      if (this.value !== previous || JSON.parse(previous).operationId !== operationId) {
        return { toArray: () => [], rowsWritten: 0 };
      }
      this.value = next;
      return { toArray: () => [], rowsWritten: 1 };
    }
    throw new Error("unexpected statement");
  }
}

function accessJwk() {
  return { ...accessKeys.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
}

function accessToken(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid, typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ type: "app", aud: [audience], exp: now + 300,
    iss: issuer, common_name: serviceTokenId, iat: now - 1, sub: "", ...overrides })).toString("base64url");
  const unsigned = `${header}.${payload}`;
  return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), accessKeys.privateKey).toString("base64url")}`;
}

function environment(overrides = {}) {
  return {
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
    POSTA_ACCESS_JWKS_JSON: JSON.stringify([accessJwk()]),
    ...overrides,
  };
}

function request(body, overrides = {}) {
  return new Request(overrides.url ?? `${origin}/v1/witness/exchange`, {
    method: overrides.method ?? "POST",
    headers: {
      "content-type": "application/json",
      "cf-access-jwt-assertion": overrides.token ?? accessToken(),
    },
    body: overrides.method === "GET" ? undefined : body,
  });
}

test("isolated Worker router uses the fixed object and composes the signed SQLite exchange", async () => {
  const { plan, state } = fixtureAdministrativeWitness();
  const storage = new FixtureStorage(state);
  const env = environment();
  const durable = createIsolatedWitnessDurableObject({ storage, id: { name: objectId } }, env);
  const names = [];
  env.POSTA_ADMINISTRATIVE_WITNESS = {
    getByName(name) {
      names.push(name);
      return { fetch: incoming => durable.fetch(incoming) };
    },
  };
  const router = createIsolatedWitnessRouter(env);
  const response = await router.fetch(request(JSON.stringify(requestAdministrativeWitness(plan, "reserve"))));
  assert.equal(response.status, 200);
  assert.deepEqual(names, [objectId]);
  const envelope = await response.json();
  assert.equal(envelope.response.state, "PREPARED");
  assert.equal(envelope.response.witnessVersion, "2");
  assert.equal(verify(null, signedWitnessResponseBytes(envelope.response), witnessKeys.publicKey,
    Buffer.from(envelope.signature, "base64url")), true);
  assert.equal(JSON.parse(storage.value).state, "PREPARED");
  assert.deepEqual(router.status(), { configured: true, production: false,
    admission: false, ack: false, deletePermitted: false, send: false });
  assert.deepEqual(durable.status(), { closed: false, busy: false, uncertain: false,
    administrativeRoute: false, production: false, admission: false, ack: false,
    send: false, objectIdentityPinned: true, deletePermitted: false });
});

test("router rejects alternate routes and invalid Access identity before resolving an object", async () => {
  let resolutions = 0;
  const env = environment({ POSTA_ADMINISTRATIVE_WITNESS: {
    getByName() {
      resolutions += 1;
      return { fetch: async () => new Response("unexpected") };
    },
  } });
  const router = createIsolatedWitnessRouter(env);
  const invalid = [
    request("{}", { url: `${origin}/v1/witness/provision` }),
    request("{}", { url: `${origin}/v1/witness/exchange?admin=1` }),
    request("{}", { method: "GET" }),
    request("{}", { token: accessToken({ common_name: `${"c".repeat(32)}.access` }) }),
  ];
  for (const incoming of invalid) {
    const response = await router.fetch(incoming);
    assert.equal(response.status, 503);
    assert.equal(await response.text(), '{"error":"unavailable"}');
  }
  assert.equal(resolutions, 0);
});

test("ordinary Worker traffic does not provision an empty Durable Object", async () => {
  const { plan } = fixtureAdministrativeWitness();
  const storage = new FixtureStorage(null, { provisioned: false });
  const env = environment();
  const durable = createIsolatedWitnessDurableObject({ storage, id: { name: objectId } }, env);
  const response = await durable.fetch(request(JSON.stringify(requestAdministrativeWitness(plan, "reserve"))));
  assert.equal(response.status, 503);
  assert.equal(storage.value, null);
  assert.equal(storage.statements.some(statement => /\b(?:CREATE|INSERT|DELETE)\b/i.test(statement)), false);
  assert.equal(durable.status().uncertain, true);
});

test("object identity, key pin and execution mode fail closed without exposing configuration", () => {
  const { state } = fixtureAdministrativeWitness();
  const storage = new FixtureStorage(state);
  assert.throws(() => createIsolatedWitnessDurableObject({ storage, id: { name: "wrong" } }, environment()),
    /witness drill unavailable/);
  const wrongPublic = wrongWitnessKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  assert.throws(() => createIsolatedWitnessDurableObject({ storage, id: { name: objectId } },
    environment({ POSTA_WITNESS_PUBLIC_KEY_SPKI_B64: wrongPublic })), /witness drill unavailable/);
  const closed = createIsolatedWitnessRouter(environment({ POSTA_WITNESS_MODE: "production" }));
  assert.deepEqual(closed.status(), { configured: false, production: false,
    admission: false, ack: false, deletePermitted: false, send: false });
});

test("Wrangler declaration is closed and uses declarative SQLite Durable Object exports", async () => {
  const source = await readFile(new URL("../infra/cloudflare/witness/wrangler.jsonc", import.meta.url), "utf8");
  const config = JSON.parse(source);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.main, "src/index.mjs");
  assert.equal(config.migrations, undefined);
  assert.deepEqual(config.exports, {
    PostaAdministrativeWitness: { type: "durable-object", storage: "sqlite" },
  });
  assert.deepEqual(config.durable_objects.bindings, [{
    name: "POSTA_ADMINISTRATIVE_WITNESS",
    class_name: "PostaAdministrativeWitness",
  }]);
  assert.deepEqual(Object.keys(config.vars).sort(), ["NODE_ENV", "POSTA_WITNESS_MODE"]);
  assert.equal(source.includes("PRIVATE_KEY"), false);
  assert.equal(source.includes("SERVICE_TOKEN"), false);
  assert.equal(source.includes("FIXTURE"), false);
});
