// Test-only Workerd entrypoint for exercising the separately authenticated
// provisioning ceremony against real Durable Object SQLite storage. The
// deployable Worker configuration never references this module.
import {
  createPrivateKey,
  createPublicKey,
  sign,
} from "node:crypto";
import { DurableObject } from "cloudflare:workers";
import {
  createIsolatedWitnessDurableObject,
  createIsolatedWitnessRouter,
} from "../../infra/cloudflare/witness/src/isolated-witness-runtime.mjs";
import {
  provisionExperimentalAdministrativeWitnessSqlite,
} from "../../server/intake/experimental-administrative-witness-provisioning.mjs";
import { parseStrictJson } from "../../server/intake/strict-json.mjs";

const headers = Object.freeze({
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
});
const unavailable = () => new Response('{"error":"unavailable"}', {
  status: 503,
  headers,
});
const objectIdPattern = /^[0-9a-f]{64}$/;
const fixturePath = "/__posta_fixture/provision";

function activeFixture(env) {
  return process.env.NODE_ENV === "test" &&
    !process.env.AWS_LAMBDA_FUNCTION_NAME &&
    env?.POSTA_WITNESS_MODE === "isolated-drill" &&
    env?.POSTA_FIXTURE_MODE === "workerd-local-drill";
}

function keyFromBase64(value, type) {
  if (typeof value !== "string" || value.length < 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("fixture unavailable");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length < 1 || bytes.length > 4096 || bytes.toString("base64") !== value) {
    throw new Error("fixture unavailable");
  }
  return type === "pkcs8"
    ? createPrivateKey({ key: bytes, format: "der", type })
    : createPublicKey({ key: bytes, format: "der", type });
}

function exactFixtureRequest(request, env) {
  if (!activeFixture(env) || request.method !== "POST" ||
      request.headers.get("x-posta-fixture-token") !== env.POSTA_FIXTURE_TOKEN) return false;
  const url = new URL(request.url);
  return url.origin === env.POSTA_WITNESS_EXPECTED_ORIGIN &&
    url.pathname === fixturePath && !url.search && !url.hash;
}

export class FixturePostaAdministrativeWitness extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    try {
      this.runtime = createIsolatedWitnessDurableObject(ctx, env);
    } catch {
      this.runtime = null;
    }
  }

  async fetch(request) {
    if (!exactFixtureRequest(request, this.env)) {
      return this.runtime ? this.runtime.fetch(request) : unavailable();
    }
    try {
      const body = Buffer.from(await request.arrayBuffer());
      if (body.length < 2 || body.length > 16384) return unavailable();
      const envelope = parseStrictJson(body, { maxBytes: 16384, maxDepth: 32 });
      const witnessPrivateKey = keyFromBase64(
        this.env.POSTA_WITNESS_PRIVATE_KEY_PKCS8_B64,
        "pkcs8",
      );
      const witnessPublicKey = keyFromBase64(
        this.env.POSTA_WITNESS_PUBLIC_KEY_SPKI_B64,
        "spki",
      );
      const adminPublicKey = keyFromBase64(
        this.env.POSTA_FIXTURE_ADMIN_PUBLIC_KEY_SPKI_B64,
        "spki",
      );
      const storage = {
        transactionSync: callback => this.ctx.storage.transactionSync(callback),
        sql: {
          exec: (query, ...bindings) => {
            const cursor = this.ctx.storage.sql.exec(query, ...bindings);
            // Miniflare adds one bookkeeping table for named Durable Objects.
            // Filter exactly that simulator-owned row; production code remains
            // strict and this fixture still exposes every other catalog object.
            if (query.includes("name NOT LIKE 'sqlite_%'")) {
              const rows = cursor.toArray().filter(row =>
                !(row?.name === "__miniflare_do_name" &&
                  row?.tbl_name === "__miniflare_do_name"));
              return { toArray: () => rows, rowsWritten: cursor.rowsWritten };
            }
            return cursor;
          },
        },
      };
      const result = await provisionExperimentalAdministrativeWitnessSqlite({
        storage,
        envelope,
        adminPublicKey,
        witnessPublicKey,
        expectedAuthorityDomainId: this.env.POSTA_FIXTURE_AUTHORITY_DOMAIN_ID,
        expectedObjectId: this.env.POSTA_WITNESS_OBJECT_ID,
        expectedWitnessId: this.env.POSTA_WITNESS_ID,
        signReceipt: bytes => sign(null, bytes, witnessPrivateKey).toString("base64url"),
      });
      return new Response(JSON.stringify(result), { status: 200, headers });
    } catch {
      return unavailable();
    }
  }
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const canonicalUrl = new URL(`${url.pathname}${url.search}`, env.POSTA_WITNESS_EXPECTED_ORIGIN);
      const canonicalRequest = new Request(canonicalUrl, request);
      if (url.pathname === fixturePath) {
        if (!exactFixtureRequest(canonicalRequest, env) ||
            !objectIdPattern.test(env.POSTA_WITNESS_OBJECT_ID ?? "")) {
          return unavailable();
        }
        const stub = env.POSTA_ADMINISTRATIVE_WITNESS.getByName(env.POSTA_WITNESS_OBJECT_ID);
        return await stub.fetch(canonicalRequest);
      }
      return await createIsolatedWitnessRouter(env).fetch(canonicalRequest);
    } catch {
      return unavailable();
    }
  },
};
