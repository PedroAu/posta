// Laboratory verifier for Cloudflare Access application JWTs. The caller must
// obtain and authenticate the current/previous JWK set and pin the expected
// team issuer, application audience and service-token client ID. This module
// performs no network access and does not establish the Access policy itself.
import { createPublicKey, KeyObject, verify } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { isOperationalAdministrativeWitnessMode } from "./operational-administrative-witness-mode.mjs";
import { isOperationalAdministrativeWitnessV2Mode } from "./operational-administrative-witness-v2-mode.mjs";
import { isOperationalSpoolKeyWitnessMode } from "./operational-spool-key-witness-mode.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () => new Error("cloudflare access unavailable");
const branded = new WeakSet();
const operationalBranded = new WeakSet();
const experimentalIdentity = new WeakMap();
const operationalV2Branded = new WeakMap();
const operationalV2Identity = new WeakMap();
const spoolBranded = new WeakMap();
const spoolIdentity = new WeakMap();
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const encoded = /^[A-Za-z0-9_-]+$/;

function activeLaboratory() {
	return (
		process.env.NODE_ENV === "test" &&
		!process.env.AWS_LAMBDA_FUNCTION_NAME &&
		!process.env.AWS_LAMBDA_RUNTIME_API &&
		!process.env.LAMBDA_TASK_ROOT
	);
}

function activeMode(mode) {
	return mode === undefined
		? activeLaboratory()
		: isOperationalAdministrativeWitnessMode(mode) ||
				isOperationalAdministrativeWitnessV2Mode(mode) || isOperationalSpoolKeyWitnessMode(mode);
}

function strictOrigin(value) {
	if (typeof value !== "string") throw unavailable();
	let url;
	try {
		url = new URL(value);
	} catch {
		throw unavailable();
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
		throw unavailable();
	return value;
}

function decodeSegment(value, maxBytes) {
	if (typeof value !== "string" || !encoded.test(value)) throw unavailable();
	const bytes = Buffer.from(value, "base64url");
	if (
		bytes.length < 1 ||
		bytes.length > maxBytes ||
		bytes.toString("base64url") !== value
	)
		throw unavailable();
	return bytes;
}

function captureJwk(value) {
	let jwk;
	try {
		jwk = capturePlainData(value, ["kid", "kty", "alg", "use", "n", "e"]);
	} catch {
		throw unavailable();
	}
	if (
		Object.keys(jwk).length !== 6 ||
		!id.test(jwk.kid ?? "") ||
		jwk.kty !== "RSA" ||
		jwk.alg !== "RS256" ||
		jwk.use !== "sig" ||
		typeof jwk.n !== "string" ||
		typeof jwk.e !== "string" ||
		!encoded.test(jwk.n) ||
		!encoded.test(jwk.e)
	)
		throw unavailable();
	decodeSegment(jwk.n, 1024);
	decodeSegment(jwk.e, 16);
	let key;
	try {
		key = createPublicKey({ key: { ...jwk }, format: "jwk" });
	} catch {
		throw unavailable();
	}
	if (
		!(key instanceof KeyObject) ||
		key.type !== "public" ||
		key.asymmetricKeyType !== "rsa" ||
		!Number.isSafeInteger(key.asymmetricKeyDetails?.modulusLength) ||
		key.asymmetricKeyDetails.modulusLength < 2048 ||
		key.asymmetricKeyDetails.modulusLength > 4096
	)
		throw unavailable();
	return Object.freeze({ kid: jwk.kid, key });
}

function integerClaim(value) {
	if (!Number.isSafeInteger(value) || value < 0) throw unavailable();
	return value;
}

function createCloudflareAccessJwtVerifier(options, mode) {
	let input;
	try {
		input = capturePlainData(options, [
			"issuer",
			"audience",
			"serviceTokenId",
			"jwks",
			"clockSkewSeconds",
		]);
	} catch {
		throw unavailable();
	}
	if (
		!activeMode(mode) ||
		Object.keys(input).length !== 5 ||
		!id.test(input.audience ?? "") ||
		!id.test(input.serviceTokenId ?? "") ||
		!Array.isArray(input.jwks) ||
		input.jwks.length < 1 ||
		input.jwks.length > 2 ||
		!Number.isSafeInteger(input.clockSkewSeconds) ||
		input.clockSkewSeconds < 0 ||
		input.clockSkewSeconds > 60
	)
		throw unavailable();
	const issuer = strictOrigin(input.issuer);
	const keys = input.jwks.map(captureJwk);
	if (new Set(keys.map((item) => item.kid)).size !== keys.length)
		throw unavailable();
	const byKid = new Map(keys.map((item) => [item.kid, item.key]));

	const verifier = Object.freeze({
		verify(token) {
			const now = Date.now();
			if (
				!activeMode(mode) ||
				typeof token !== "string" ||
				Buffer.byteLength(token) > 8192 ||
				!Number.isFinite(now) ||
				now < 0
			)
				throw unavailable();
			const segments = token.split(".");
			if (segments.length !== 3) throw unavailable();
			const headerBytes = decodeSegment(segments[0], 1024);
			const payloadBytes = decodeSegment(segments[1], 4096);
			const signature = decodeSegment(segments[2], 512);
			let header, payload;
			try {
				header = parseStrictJson(headerBytes, { maxBytes: 1024, maxDepth: 4 });
				payload = parseStrictJson(payloadBytes, {
					maxBytes: 4096,
					maxDepth: 8,
				});
			} catch {
				throw unavailable();
			}
			if (
				!header ||
				typeof header !== "object" ||
				Array.isArray(header) ||
				![2, 3].includes(Object.keys(header).length) ||
				header.alg !== "RS256" ||
				!id.test(header.kid ?? "") ||
				(Object.hasOwn(header, "typ") && header.typ !== "JWT") ||
				Object.keys(header).some(
					(field) => !["alg", "kid", "typ"].includes(field),
				)
			)
				throw unavailable();
			const key = byKid.get(header.kid);
			if (
				!key ||
				!verify(
					"RSA-SHA256",
					Buffer.from(`${segments[0]}.${segments[1]}`),
					key,
					signature,
				)
			)
				throw unavailable();
			if (
				!payload ||
				typeof payload !== "object" ||
				Array.isArray(payload) ||
				payload.type !== "app" ||
				payload.iss !== issuer ||
				payload.common_name !== input.serviceTokenId ||
				payload.sub !== "" ||
				!Array.isArray(payload.aud) ||
				payload.aud.length !== 1 ||
				payload.aud[0] !== input.audience
			)
				throw unavailable();
			const issuedAt = integerClaim(payload.iat);
			const expiresAt = integerClaim(payload.exp);
			const nowSeconds = Math.floor(now / 1000);
			if (
				expiresAt <= issuedAt ||
				issuedAt > nowSeconds + input.clockSkewSeconds ||
				expiresAt <= nowSeconds - input.clockSkewSeconds ||
				(Object.hasOwn(payload, "nbf") &&
					integerClaim(payload.nbf) > nowSeconds + input.clockSkewSeconds)
			)
				throw unavailable();
			return Object.freeze({
				kid: header.kid,
				serviceTokenId: input.serviceTokenId,
				audience: input.audience,
				issuer,
				issuedAt,
				expiresAt,
			});
		},
	});
	if (mode === undefined) branded.add(verifier);
	else if (isOperationalSpoolKeyWitnessMode(mode)) spoolBranded.set(verifier,mode);
	else if (isOperationalAdministrativeWitnessV2Mode(mode))
		operationalV2Branded.set(verifier, mode);
	else operationalBranded.add(verifier);
	if (mode === undefined) {
		experimentalIdentity.set(
			verifier,
			Object.freeze({
				audience: input.audience,
				serviceTokenId: input.serviceTokenId,
			}),
		);
	} else if (isOperationalSpoolKeyWitnessMode(mode)) {
    spoolIdentity.set(verifier,Object.freeze({audience:input.audience,serviceTokenId:input.serviceTokenId}));
	} else if (isOperationalAdministrativeWitnessV2Mode(mode)) {
		operationalV2Identity.set(
			verifier,
			Object.freeze({
				audience: input.audience,
				serviceTokenId: input.serviceTokenId,
			}),
		);
	}
	return verifier;
}

export function createExperimentalCloudflareAccessJwtVerifier(options) {
	return createCloudflareAccessJwtVerifier(options, undefined);
}

export function createOperationalCloudflareAccessJwtVerifier(mode, options) {
	if (!isOperationalAdministrativeWitnessMode(mode)) throw unavailable();
	return createCloudflareAccessJwtVerifier(options, mode);
}

export function createOperationalV2CloudflareAccessJwtVerifier(mode, options) {
	if (!isOperationalAdministrativeWitnessV2Mode(mode)) throw unavailable();
	return createCloudflareAccessJwtVerifier(options, mode);
}
export function createSpoolKeyCloudflareAccessJwtVerifier(mode,options){
  if(!isOperationalSpoolKeyWitnessMode(mode))throw unavailable();
  return createCloudflareAccessJwtVerifier(options,mode);
}
export function assertDistinctSpoolKeyCloudflareAccessJwtVerifiers(mode,observeVerifier,adminVerifier){
  const observe=spoolIdentity.get(observeVerifier),admin=spoolIdentity.get(adminVerifier);
  if(!isOperationalSpoolKeyWitnessMode(mode)||spoolBranded.get(observeVerifier)!==mode||spoolBranded.get(adminVerifier)!==mode||
    !observe||!admin||observeVerifier===adminVerifier||observe.audience===admin.audience||observe.serviceTokenId===admin.serviceTokenId)throw unavailable();
  return Object.freeze({observeVerifier,adminVerifier});
}

export function isExperimentalCloudflareAccessJwtVerifier(value) {
	return branded.has(value);
}

export function isOperationalCloudflareAccessJwtVerifier(value) {
	return operationalBranded.has(value);
}

export function isOperationalV2CloudflareAccessJwtVerifier(value) {
	return isOperationalAdministrativeWitnessV2Mode(
		operationalV2Branded.get(value),
	);
}

export function assertDistinctOperationalV2CloudflareAccessJwtVerifiers(
	mode,
	observeVerifier,
	adminVerifier,
) {
	const observe = operationalV2Identity.get(observeVerifier);
	const admin = operationalV2Identity.get(adminVerifier);
	if (
		!isOperationalAdministrativeWitnessV2Mode(mode) ||
		operationalV2Branded.get(observeVerifier) !== mode ||
		operationalV2Branded.get(adminVerifier) !== mode ||
		!observe ||
		!admin ||
		observeVerifier === adminVerifier ||
		observe.audience === admin.audience ||
		observe.serviceTokenId === admin.serviceTokenId
	)
		throw unavailable();
	return Object.freeze({ observeVerifier, adminVerifier });
}

// Laboratory composition guard for endpoints with disjoint service-token
// capabilities. Metadata stays internal so callers cannot forge a look-alike
// verifier by attaching public properties to an arbitrary object.
export function assertDistinctExperimentalCloudflareAccessJwtVerifiers(
	observeVerifier,
	adminVerifier,
) {
	const observe = experimentalIdentity.get(observeVerifier);
	const admin = experimentalIdentity.get(adminVerifier);
	if (
		!activeLaboratory() ||
		!observe ||
		!admin ||
		observeVerifier === adminVerifier ||
		observe.audience === admin.audience ||
		observe.serviceTokenId === admin.serviceTokenId
	)
		throw unavailable();
	return Object.freeze({ observeVerifier, adminVerifier });
}
