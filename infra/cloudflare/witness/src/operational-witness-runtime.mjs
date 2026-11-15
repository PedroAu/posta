// Operational Cloudflare witness composition. It exposes only signed
// observation of an already provisioned state. Provisioning, reservation and
// resolution remain a separate administrative ceremony; this runtime never
// creates or mutates state and never grants Posta admission, ACK, SQS deletion
// or sending.
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { createOperationalAdministrativeWitnessHttp } from "../../../../server/intake/experimental-administrative-witness-http.mjs";
import { createOperationalAdministrativeWitnessSqlite } from "../../../../server/intake/experimental-administrative-witness-sqlite.mjs";
import { createOperationalCloudflareAccessJwtVerifier } from "../../../../server/intake/experimental-cloudflare-access-jwt.mjs";
import {
	createOperationalAdministrativeWitnessMode,
	isOperationalAdministrativeWitnessMode,
} from "../../../../server/intake/operational-administrative-witness-mode.mjs";
import { parseStrictJson } from "../../../../server/intake/strict-json.mjs";

const responseHeaders = Object.freeze({
	"cache-control": "no-store",
	"content-type": "application/json; charset=utf-8",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
});
const unavailable = () =>
	new Response('{"error":"unavailable"}', {
		status: 503,
		headers: responseHeaders,
	});
const objectIdPattern = /^[0-9a-f]{64}$/;
const witnessIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const serviceTokenIdPattern = /^[0-9a-f]{32}\.access$/;
const base64Pattern =
	/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function activeOperational(env, mode) {
	return (
		process.env.NODE_ENV === "production" &&
		!process.env.AWS_LAMBDA_FUNCTION_NAME &&
		env?.POSTA_WITNESS_MODE === "operational" &&
		isOperationalAdministrativeWitnessMode(mode)
	);
}

function strictOrigin(value) {
	if (typeof value !== "string")
		throw new Error("operational witness unavailable");
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("operational witness unavailable");
	}
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.port ||
		url.pathname !== "/" ||
		url.search ||
		url.hash ||
		url.origin !== value
	) {
		throw new Error("operational witness unavailable");
	}
	return value;
}

function canonicalDer(value, maxBytes) {
	if (
		typeof value !== "string" ||
		value.length < 4 ||
		value.length > maxBytes * 2 ||
		!base64Pattern.test(value)
	)
		throw new Error("operational witness unavailable");
	const bytes = Buffer.from(value, "base64");
	if (
		bytes.length < 1 ||
		bytes.length > maxBytes ||
		bytes.toString("base64") !== value
	) {
		throw new Error("operational witness unavailable");
	}
	return bytes;
}

function publicConfiguration(env, mode) {
	if (
		!activeOperational(env, mode) ||
		!objectIdPattern.test(env.POSTA_WITNESS_OBJECT_ID ?? "") ||
		!witnessIdPattern.test(env.POSTA_WITNESS_ID ?? "") ||
		!serviceTokenIdPattern.test(env.POSTA_ACCESS_SERVICE_TOKEN_ID ?? "")
	) {
		throw new Error("operational witness unavailable");
	}
	const origin = strictOrigin(env.POSTA_WITNESS_EXPECTED_ORIGIN);
	if (
		typeof env.POSTA_ACCESS_AUDIENCE !== "string" ||
		env.POSTA_ACCESS_AUDIENCE.length < 1 ||
		env.POSTA_ACCESS_AUDIENCE.length > 255 ||
		typeof env.POSTA_ACCESS_ISSUER !== "string" ||
		typeof env.POSTA_ACCESS_JWKS_JSON !== "string" ||
		Buffer.byteLength(env.POSTA_ACCESS_JWKS_JSON) > 16384
	) {
		throw new Error("operational witness unavailable");
	}
	let jwks;
	try {
		jwks = parseStrictJson(Buffer.from(env.POSTA_ACCESS_JWKS_JSON), {
			maxBytes: 16384,
			maxDepth: 8,
		});
	} catch {
		throw new Error("operational witness unavailable");
	}
	if (!Array.isArray(jwks)) throw new Error("operational witness unavailable");
	const accessVerifier = createOperationalCloudflareAccessJwtVerifier(mode, {
		issuer: env.POSTA_ACCESS_ISSUER,
		audience: env.POSTA_ACCESS_AUDIENCE,
		serviceTokenId: env.POSTA_ACCESS_SERVICE_TOKEN_ID,
		jwks,
		clockSkewSeconds: 30,
	});
	return Object.freeze({
		origin,
		objectId: env.POSTA_WITNESS_OBJECT_ID,
		witnessId: env.POSTA_WITNESS_ID,
		accessVerifier,
	});
}

function signingConfiguration(env) {
	const privateKey = createPrivateKey({
		key: canonicalDer(env.POSTA_WITNESS_PRIVATE_KEY_PKCS8_B64, 4096),
		format: "der",
		type: "pkcs8",
	});
	const publicKey = createPublicKey({
		key: canonicalDer(env.POSTA_WITNESS_PUBLIC_KEY_SPKI_B64, 4096),
		format: "der",
		type: "spki",
	});
	if (
		privateKey.type !== "private" ||
		privateKey.asymmetricKeyType !== "ed25519" ||
		publicKey.type !== "public" ||
		publicKey.asymmetricKeyType !== "ed25519"
	) {
		throw new Error("operational witness unavailable");
	}
	const derived = createPublicKey(privateKey).export({
		type: "spki",
		format: "der",
	});
	const pinned = publicKey.export({ type: "spki", format: "der" });
	if (!Buffer.from(derived).equals(Buffer.from(pinned))) {
		throw new Error("operational witness unavailable");
	}
	return Object.freeze({ privateKey, publicKey });
}

function exactExchangeRequest(request, origin) {
	if (!(request instanceof Request)) return false;
	let url;
	try {
		url = new URL(request.url);
	} catch {
		return false;
	}
	return (
		request.method === "POST" &&
		url.origin === origin &&
		url.pathname === "/v1/witness/exchange" &&
		!url.search &&
		!url.hash &&
		!url.username &&
		!url.password
	);
}

function closedRouter() {
	return Object.freeze({
		fetch: async () => unavailable(),
		status: () =>
			Object.freeze({
				configured: false,
				production: true,
				admission: false,
				ack: false,
				deletePermitted: false,
				send: false,
			}),
	});
}

export function createOperationalWitnessRouter(env) {
	let mode, configuration;
	try {
		mode = createOperationalAdministrativeWitnessMode(env);
		configuration = publicConfiguration(env, mode);
	} catch {
		return closedRouter();
	}
	const namespace = env.POSTA_ADMINISTRATIVE_WITNESS;
	if (!namespace || typeof namespace.getByName !== "function")
		return closedRouter();
	return Object.freeze({
		async fetch(request) {
			try {
				if (
					!activeOperational(env, mode) ||
					!exactExchangeRequest(request, configuration.origin)
				)
					return unavailable();
				configuration.accessVerifier.verify(
					request.headers.get("cf-access-jwt-assertion"),
				);
				const stub = namespace.getByName(configuration.objectId);
				if (!stub || typeof stub.fetch !== "function") return unavailable();
				const response = await stub.fetch(request);
				return response instanceof Response ? response : unavailable();
			} catch {
				return unavailable();
			}
		},
		status: () =>
			Object.freeze({
				configured: true,
				production: true,
				admission: false,
				ack: false,
				deletePermitted: false,
				send: false,
			}),
	});
}

export function createOperationalWitnessDurableObject(ctx, env) {
	const mode = createOperationalAdministrativeWitnessMode(env);
	const configuration = publicConfiguration(env, mode);
	if (
		!ctx ||
		typeof ctx !== "object" ||
		!ctx.storage ||
		ctx.id?.name !== configuration.objectId
	) {
		throw new Error("operational witness unavailable");
	}
	const keys = signingConfiguration(env);
	const witness = createOperationalAdministrativeWitnessSqlite(mode, {
		storage: ctx.storage,
		signResponse: (bytes) =>
			sign(null, bytes, keys.privateKey).toString("base64url"),
		expectedWitnessId: configuration.witnessId,
	});
	const http = createOperationalAdministrativeWitnessHttp(mode, {
		witness,
		accessVerifier: configuration.accessVerifier,
		expectedOrigin: configuration.origin,
		witnessPublicKey: keys.publicKey,
		maxBodyBytes: 8192,
		bodyTimeoutMs: 2000,
	});
	return Object.freeze({
		fetch: (request) => http.fetch(request),
		status: () =>
			Object.freeze({
				...http.status(),
				objectIdentityPinned: true,
				production: true,
				admission: false,
				ack: false,
				deletePermitted: false,
				send: false,
			}),
		close: () => http.close(),
	});
}
