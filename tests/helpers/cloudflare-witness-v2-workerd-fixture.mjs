// Test-only Workerd composition for the unified v2 administrative witness.
// The deployable Worker configuration and operational v1 runtime never import
// this module.

import { DurableObject } from "cloudflare:workers";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { createExperimentalAdministrativeWitnessAdminSqlite } from "../../server/intake/experimental-administrative-witness-admin-sqlite.mjs";
import { createExperimentalAdministrativeWitnessV2Http } from "../../server/intake/experimental-administrative-witness-v2-http.mjs";
import { createExperimentalCloudflareAccessJwtVerifier } from "../../server/intake/experimental-cloudflare-access-jwt.mjs";
import { parseStrictJson } from "../../server/intake/strict-json.mjs";

const headers = Object.freeze({
	"cache-control": "no-store",
	"content-type": "application/json; charset=utf-8",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
});
const unavailable = () =>
	new Response('{"error":"unavailable"}', { status: 503, headers });
const objectIdPattern = /^[0-9a-f]{64}$/;

function activeFixture(env) {
	return (
		process.env.NODE_ENV === "test" &&
		env?.POSTA_FIXTURE_RUNTIME === "test" &&
		!process.env.AWS_LAMBDA_FUNCTION_NAME &&
		!process.env.AWS_LAMBDA_RUNTIME_API &&
		!process.env.LAMBDA_TASK_ROOT &&
		!env.AWS_LAMBDA_FUNCTION_NAME &&
		!env.AWS_LAMBDA_RUNTIME_API &&
		!env.LAMBDA_TASK_ROOT &&
		env.POSTA_FIXTURE_MODE === "workerd-v2-local-drill"
	);
}

function keyFromBase64(value, type) {
	if (
		typeof value !== "string" ||
		value.length < 4 ||
		!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
			value,
		)
	)
		throw new Error("fixture unavailable");
	const bytes = Buffer.from(value, "base64");
	if (
		bytes.length < 1 ||
		bytes.length > 4096 ||
		bytes.toString("base64") !== value
	)
		throw new Error("fixture unavailable");
	return type === "pkcs8"
		? createPrivateKey({ key: bytes, format: "der", type })
		: createPublicKey({ key: bytes, format: "der", type });
}

function jwks(env) {
	const value = parseStrictJson(
		Buffer.from(env.POSTA_ACCESS_JWKS_JSON, "utf8"),
		{
			maxBytes: 8192,
			maxDepth: 8,
		},
	);
	if (!Array.isArray(value)) throw new Error("fixture unavailable");
	return value;
}

function accessVerifier(env, capability) {
	const prefix = capability === "observe" ? "POSTA_OBSERVE" : "POSTA_ADMIN";
	return createExperimentalCloudflareAccessJwtVerifier({
		issuer: env.POSTA_ACCESS_ISSUER,
		audience: env[`${prefix}_ACCESS_AUDIENCE`],
		serviceTokenId: env[`${prefix}_ACCESS_SERVICE_TOKEN_ID`],
		jwks: jwks(env),
		clockSkewSeconds: 30,
	});
}

function storageFor(ctx) {
	return {
		transactionSync: (callback) => ctx.storage.transactionSync(callback),
		sql: {
			exec(query, ...bindings) {
				const cursor = ctx.storage.sql.exec(query, ...bindings);
				// Miniflare adds exactly this bookkeeping table for named DOs. Keep
				// the production validator strict and filter only the simulator row.
				if (query.includes("name NOT LIKE 'sqlite_%'")) {
					const rows = cursor
						.toArray()
						.filter(
							(row) =>
								!(
									row?.name === "__miniflare_do_name" &&
									row?.tbl_name === "__miniflare_do_name"
								),
						);
					return { toArray: () => rows, rowsWritten: cursor.rowsWritten };
				}
				return cursor;
			},
		},
	};
}

export class FixturePostaAdministrativeWitnessV2 extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		try {
			if (!activeFixture(env)) throw new Error("fixture unavailable");
			const witnessPrivateKey = keyFromBase64(
				env.POSTA_WITNESS_PRIVATE_KEY_PKCS8_B64,
				"pkcs8",
			);
			const witnessPublicKey = keyFromBase64(
				env.POSTA_WITNESS_PUBLIC_KEY_SPKI_B64,
				"spki",
			);
			const witness = createExperimentalAdministrativeWitnessAdminSqlite({
				storage: storageFor(ctx),
				adminPublicKey: keyFromBase64(
					env.POSTA_ADMIN_PUBLIC_KEY_SPKI_B64,
					"spki",
				),
				observerPublicKey: keyFromBase64(
					env.POSTA_OBSERVER_PUBLIC_KEY_SPKI_B64,
					"spki",
				),
				witnessPublicKey,
				expectedAuthorityDomainId: env.POSTA_AUTHORITY_DOMAIN_ID,
				expectedObjectId: env.POSTA_WITNESS_OBJECT_ID,
				expectedWitnessId: env.POSTA_WITNESS_ID,
				expectedAdminKeyId: env.POSTA_ADMIN_KEY_ID,
				expectedObserverKeyId: env.POSTA_OBSERVER_KEY_ID,
				maxValidityMs: 300_000,
				now: () => Number(env.POSTA_FIXTURE_NOW_MS),
				signReceipt: (bytes) =>
					sign(null, bytes, witnessPrivateKey).toString("base64url"),
				signObservation: (bytes) =>
					sign(null, bytes, witnessPrivateKey).toString("base64url"),
			});
			this.handler = createExperimentalAdministrativeWitnessV2Http({
				witness,
				observeAccessVerifier: accessVerifier(env, "observe"),
				adminAccessVerifier: accessVerifier(env, "admin"),
				expectedOrigin: env.POSTA_WITNESS_EXPECTED_ORIGIN,
				witnessPublicKey,
				maxBodyBytes: 16384,
				bodyTimeoutMs: 1000,
			});
		} catch {
			this.handler = null;
		}
	}

	fetch(request) {
		return this.handler ? this.handler.fetch(request) : unavailable();
	}
}

export default {
	async fetch(request, env) {
		try {
			if (
				!activeFixture(env) ||
				!objectIdPattern.test(env.POSTA_WITNESS_OBJECT_ID ?? "")
			)
				return unavailable();
			const inputUrl = new URL(request.url);
			const canonicalUrl = new URL(
				`${inputUrl.pathname}${inputUrl.search}`,
				env.POSTA_WITNESS_EXPECTED_ORIGIN,
			);
			const canonicalRequest = new Request(canonicalUrl, request);
			const route =
				canonicalUrl.pathname === "/v2/witness/observe"
					? "observe"
					: canonicalUrl.pathname === "/v2/witness/admin"
						? "admin"
						: null;
			if (
				!route ||
				canonicalUrl.search ||
				canonicalUrl.hash ||
				canonicalRequest.method !== "POST"
			)
				return unavailable();
			// The external layer authenticates before resolving the fixed DO name.
			accessVerifier(env, route).verify(
				canonicalRequest.headers.get("cf-access-jwt-assertion"),
			);
			const stub = env.POSTA_ADMINISTRATIVE_WITNESS_V2.getByName(
				env.POSTA_WITNESS_OBJECT_ID,
			);
			return await stub.fetch(canonicalRequest);
		} catch {
			return unavailable();
		}
	},
};
