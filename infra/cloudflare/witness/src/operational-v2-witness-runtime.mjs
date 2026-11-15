// Closed operational candidate for the v2 administrative witness. It exposes
// only the two fixed Access-authenticated routes and keeps every Posta gate
// false. Deployment policy, hostname and secrets are intentionally external.
import {
	createHash,
	createPrivateKey,
	createPublicKey,
	sign,
} from "node:crypto";
import { createOperationalV2AdministrativeWitnessAdminSqlite } from "../../../../server/intake/experimental-administrative-witness-admin-sqlite.mjs";
import { createOperationalAdministrativeWitnessV2Http } from "../../../../server/intake/experimental-administrative-witness-v2-http.mjs";
import {
	assertDistinctOperationalV2CloudflareAccessJwtVerifiers,
	createOperationalV2CloudflareAccessJwtVerifier,
} from "../../../../server/intake/experimental-cloudflare-access-jwt.mjs";
import {
	createOperationalAdministrativeWitnessV2Mode,
	isOperationalAdministrativeWitnessV2Mode,
} from "../../../../server/intake/operational-administrative-witness-v2-mode.mjs";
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
const hashPattern = /^[0-9a-f]{64}$/;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const serviceTokenIdPattern = /^[0-9a-f]{32}\.access$/;
const base64Pattern =
	/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function activeOperational(env, mode) {
	return (
		env?.POSTA_WITNESS_MODE === "operational-v2-closed" &&
		isOperationalAdministrativeWitnessV2Mode(mode)
	);
}

function strictOrigin(value) {
	if (typeof value !== "string")
		throw new Error("operational witness v2 unavailable");
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("operational witness v2 unavailable");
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
	)
		throw new Error("operational witness v2 unavailable");
	return value;
}

function canonicalDer(value) {
	if (
		typeof value !== "string" ||
		value.length < 4 ||
		value.length > 8192 ||
		!base64Pattern.test(value)
	)
		throw new Error("operational witness v2 unavailable");
	const bytes = Buffer.from(value, "base64");
	if (
		bytes.length < 1 ||
		bytes.length > 4096 ||
		bytes.toString("base64") !== value
	)
		throw new Error("operational witness v2 unavailable");
	return bytes;
}

function publicKey(value) {
	const key = createPublicKey({
		key: canonicalDer(value),
		format: "der",
		type: "spki",
	});
	if (key.type !== "public" || key.asymmetricKeyType !== "ed25519")
		throw new Error("operational witness v2 unavailable");
	return key;
}

function keyId(key) {
	return createHash("sha256")
		.update(key.export({ type: "spki", format: "der" }))
		.digest("hex");
}

function parseJwks(env) {
	if (
		typeof env.POSTA_ACCESS_JWKS_JSON !== "string" ||
		Buffer.byteLength(env.POSTA_ACCESS_JWKS_JSON) > 16384
	)
		throw new Error("operational witness v2 unavailable");
	const value = parseStrictJson(Buffer.from(env.POSTA_ACCESS_JWKS_JSON), {
		maxBytes: 16384,
		maxDepth: 8,
	});
	if (!Array.isArray(value))
		throw new Error("operational witness v2 unavailable");
	return value;
}

function publicConfiguration(env, mode) {
	if (
		!activeOperational(env, mode) ||
		!objectIdPattern.test(env.POSTA_WITNESS_OBJECT_ID ?? "") ||
		!idPattern.test(env.POSTA_WITNESS_ID ?? "") ||
		!idPattern.test(env.POSTA_AUTHORITY_DOMAIN_ID ?? "") ||
		!hashPattern.test(env.POSTA_ADMIN_KEY_ID ?? "") ||
		!hashPattern.test(env.POSTA_OBSERVER_KEY_ID ?? "") ||
		env.POSTA_ADMIN_KEY_ID === env.POSTA_OBSERVER_KEY_ID ||
		!serviceTokenIdPattern.test(
			env.POSTA_OBSERVE_ACCESS_SERVICE_TOKEN_ID ?? "",
		) ||
		!serviceTokenIdPattern.test(env.POSTA_ADMIN_ACCESS_SERVICE_TOKEN_ID ?? "")
	)
		throw new Error("operational witness v2 unavailable");
	const origin = strictOrigin(env.POSTA_WITNESS_EXPECTED_ORIGIN);
	const jwks = parseJwks(env);
	const verifier = (audience, serviceTokenId) =>
		createOperationalV2CloudflareAccessJwtVerifier(mode, {
			issuer: env.POSTA_ACCESS_ISSUER,
			audience,
			serviceTokenId,
			jwks,
			clockSkewSeconds: 30,
		});
	const access = assertDistinctOperationalV2CloudflareAccessJwtVerifiers(
		mode,
		verifier(
			env.POSTA_OBSERVE_ACCESS_AUDIENCE,
			env.POSTA_OBSERVE_ACCESS_SERVICE_TOKEN_ID,
		),
		verifier(
			env.POSTA_ADMIN_ACCESS_AUDIENCE,
			env.POSTA_ADMIN_ACCESS_SERVICE_TOKEN_ID,
		),
	);
	return Object.freeze({
		origin,
		objectId: env.POSTA_WITNESS_OBJECT_ID,
		witnessId: env.POSTA_WITNESS_ID,
		authorityDomainId: env.POSTA_AUTHORITY_DOMAIN_ID,
		adminKeyId: env.POSTA_ADMIN_KEY_ID,
		observerKeyId: env.POSTA_OBSERVER_KEY_ID,
		access,
	});
}

function keyConfiguration(env, configuration) {
	const privateKey = createPrivateKey({
		key: canonicalDer(env.POSTA_WITNESS_PRIVATE_KEY_PKCS8_B64),
		format: "der",
		type: "pkcs8",
	});
	const witnessPublicKey = publicKey(env.POSTA_WITNESS_PUBLIC_KEY_SPKI_B64);
	if (
		privateKey.type !== "private" ||
		privateKey.asymmetricKeyType !== "ed25519" ||
		!Buffer.from(
			createPublicKey(privateKey).export({ type: "spki", format: "der" }),
		).equals(
			Buffer.from(witnessPublicKey.export({ type: "spki", format: "der" })),
		)
	)
		throw new Error("operational witness v2 unavailable");
	const adminPublicKey = publicKey(env.POSTA_ADMIN_PUBLIC_KEY_SPKI_B64);
	const observerPublicKey = publicKey(env.POSTA_OBSERVER_PUBLIC_KEY_SPKI_B64);
	if (
		adminPublicKey === observerPublicKey ||
		keyId(adminPublicKey) !== configuration.adminKeyId ||
		keyId(observerPublicKey) !== configuration.observerKeyId
	)
		throw new Error("operational witness v2 unavailable");
	return Object.freeze({
		privateKey,
		witnessPublicKey,
		adminPublicKey,
		observerPublicKey,
	});
}

function routeFor(request, origin) {
	if (!(request instanceof Request) || request.method !== "POST") return null;
	let url;
	try {
		url = new URL(request.url);
	} catch {
		return null;
	}
	if (
		url.origin !== origin ||
		url.search ||
		url.hash ||
		url.username ||
		url.password
	)
		return null;
	if (url.pathname === "/v2/witness/observe") return "observe";
	if (url.pathname === "/v2/witness/admin") return "admin";
	return null;
}

function closedRouter() {
	return Object.freeze({
		fetch: async () => unavailable(),
		status: () =>
			Object.freeze({
				configured: false,
				production: false,
				clean: false,
				admission: false,
				ack: false,
				deletePermitted: false,
				send: false,
			}),
	});
}

export function createOperationalV2WitnessRouter(env) {
	let mode, configuration;
	try {
		mode = createOperationalAdministrativeWitnessV2Mode(env);
		configuration = publicConfiguration(env, mode);
	} catch {
		return closedRouter();
	}
	const namespace = env.POSTA_ADMINISTRATIVE_WITNESS_V2;
	if (!namespace || typeof namespace.getByName !== "function")
		return closedRouter();
	return Object.freeze({
		async fetch(request) {
			try {
				const route = routeFor(request, configuration.origin);
				if (!activeOperational(env, mode) || !route) return unavailable();
				const accessVerifier =
					route === "observe"
						? configuration.access.observeVerifier
						: configuration.access.adminVerifier;
				accessVerifier.verify(request.headers.get("cf-access-jwt-assertion"));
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
				production: false,
				clean: false,
				admission: false,
				ack: false,
				deletePermitted: false,
				send: false,
			}),
	});
}

export function createOperationalV2WitnessDurableObject(ctx, env) {
	const mode = createOperationalAdministrativeWitnessV2Mode(env);
	const configuration = publicConfiguration(env, mode);
	if (
		!ctx ||
		typeof ctx !== "object" ||
		!ctx.storage ||
		ctx.id?.name !== configuration.objectId
	)
		throw new Error("operational witness v2 unavailable");
	const keys = keyConfiguration(env, configuration);
	const witness = createOperationalV2AdministrativeWitnessAdminSqlite(mode, {
		storage: ctx.storage,
		adminPublicKey: keys.adminPublicKey,
		observerPublicKey: keys.observerPublicKey,
		witnessPublicKey: keys.witnessPublicKey,
		expectedAuthorityDomainId: configuration.authorityDomainId,
		expectedObjectId: configuration.objectId,
		expectedWitnessId: configuration.witnessId,
		expectedAdminKeyId: configuration.adminKeyId,
		expectedObserverKeyId: configuration.observerKeyId,
		maxValidityMs: 300_000,
		now: () => Date.now(),
		signReceipt: (bytes) =>
			sign(null, bytes, keys.privateKey).toString("base64url"),
		signObservation: (bytes) =>
			sign(null, bytes, keys.privateKey).toString("base64url"),
	});
	const http = createOperationalAdministrativeWitnessV2Http(mode, {
		witness,
		observeAccessVerifier: configuration.access.observeVerifier,
		adminAccessVerifier: configuration.access.adminVerifier,
		expectedOrigin: configuration.origin,
		witnessPublicKey: keys.witnessPublicKey,
		maxBodyBytes: 16384,
		bodyTimeoutMs: 2000,
	});
	return Object.freeze({
		fetch: (request) => http.fetch(request),
		status: () =>
			Object.freeze({
				...http.status(),
				objectIdentityPinned: true,
				production: false,
				clean: false,
				admission: false,
				ack: false,
				deletePermitted: false,
				send: false,
			}),
		close: () => http.close(),
	});
}
