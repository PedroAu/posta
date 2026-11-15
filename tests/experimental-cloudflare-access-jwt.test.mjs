import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { after, before, test } from "node:test";
import {
	assertDistinctExperimentalCloudflareAccessJwtVerifiers,
	createExperimentalCloudflareAccessJwtVerifier,
	isExperimentalCloudflareAccessJwtVerifier,
} from "../server/intake/experimental-cloudflare-access-jwt.mjs";

const previousNodeEnv = process.env.NODE_ENV;
const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
const previousRuntimeApi = process.env.AWS_LAMBDA_RUNTIME_API;
const previousTaskRoot = process.env.LAMBDA_TASK_ROOT;
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const issuer = "https://fixture.cloudflareaccess.com";
const audience = "fixture-application-audience";
const serviceTokenId = "fixture-service-token.access";
const kid = "fixture-current-key";

before(() => {
	process.env.NODE_ENV = "test";
	delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	delete process.env.AWS_LAMBDA_RUNTIME_API;
	delete process.env.LAMBDA_TASK_ROOT;
});
after(() => {
	if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = previousNodeEnv;
	if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
	if (previousRuntimeApi === undefined)
		delete process.env.AWS_LAMBDA_RUNTIME_API;
	else process.env.AWS_LAMBDA_RUNTIME_API = previousRuntimeApi;
	if (previousTaskRoot === undefined) delete process.env.LAMBDA_TASK_ROOT;
	else process.env.LAMBDA_TASK_ROOT = previousTaskRoot;
});

function publicJwk(publicKey = keys.publicKey, keyId = kid) {
	return {
		...publicKey.export({ format: "jwk" }),
		kid: keyId,
		alg: "RS256",
		use: "sig",
	};
}

function payload(overrides = {}) {
	const now = Math.floor(Date.now() / 1000);
	return {
		type: "app",
		aud: [audience],
		exp: now + 300,
		iss: issuer,
		common_name: serviceTokenId,
		iat: now - 1,
		sub: "",
		...overrides,
	};
}

function tokenFor(value = payload(), options = {}) {
	const header = options.header ?? { alg: "RS256", kid, typ: "JWT" };
	const headerSource = options.headerSource ?? JSON.stringify(header);
	const payloadSource = options.payloadSource ?? JSON.stringify(value);
	const unsigned = `${Buffer.from(headerSource).toString("base64url")}.${Buffer.from(payloadSource).toString("base64url")}`;
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(unsigned),
		options.privateKey ?? keys.privateKey,
	);
	return `${unsigned}.${signature.toString("base64url")}`;
}

function verifier(overrides = {}) {
	return createExperimentalCloudflareAccessJwtVerifier({
		issuer,
		audience,
		serviceTokenId,
		jwks: [publicJwk()],
		clockSkewSeconds: 30,
		...overrides,
	});
}

test("verifies a pinned Cloudflare Access service-token application JWT", () => {
	const subject = verifier();
	assert.equal(isExperimentalCloudflareAccessJwtVerifier(subject), true);
	assert.equal(
		isExperimentalCloudflareAccessJwtVerifier({ verify() {} }),
		false,
	);
	const result = subject.verify(tokenFor());
	assert.deepEqual(result, {
		kid,
		serviceTokenId,
		audience,
		issuer,
		issuedAt: result.issuedAt,
		expiresAt: result.expiresAt,
	});
	assert.equal(result.expiresAt > result.issuedAt, true);
	assert.equal(Object.isFrozen(result), true);
});

test("refuses a mismatched identity, policy audience or application claim", () => {
	const subject = verifier();
	for (const claims of [
		payload({ iss: "https://other.cloudflareaccess.com" }),
		payload({ aud: ["other-audience"] }),
		payload({ aud: [audience, "other-audience"] }),
		payload({ common_name: "other-service-token.access" }),
		payload({ sub: "unexpected" }),
		payload({ type: "user" }),
	])
		assert.throws(
			() => subject.verify(tokenFor(claims)),
			/cloudflare access unavailable/,
		);
});

test("refuses expired, premature and internally inconsistent time claims", () => {
	const subject = verifier();
	const now = Math.floor(Date.now() / 1000);
	for (const claims of [
		payload({ iat: now - 200, exp: now - 100 }),
		payload({ iat: now + 100, exp: now + 200 }),
		payload({ iat: now, exp: now }),
		payload({ nbf: now + 100 }),
		payload({ iat: 1.5 }),
		payload({ exp: -1 }),
	])
		assert.throws(
			() => subject.verify(tokenFor(claims)),
			/cloudflare access unavailable/,
		);
});

test("refuses an unpinned key, invalid signature or algorithm downgrade", () => {
	const subject = verifier();
	assert.throws(
		() =>
			subject.verify(
				tokenFor(payload(), {
					header: { alg: "RS256", kid: "unknown-key", typ: "JWT" },
				}),
			),
		/cloudflare access unavailable/,
	);
	assert.throws(
		() =>
			subject.verify(
				tokenFor(payload(), {
					privateKey: otherKeys.privateKey,
				}),
			),
		/cloudflare access unavailable/,
	);
	assert.throws(
		() =>
			subject.verify(
				tokenFor(payload(), {
					header: { alg: "none", kid, typ: "JWT" },
				}),
			),
		/cloudflare access unavailable/,
	);
});

test("refuses duplicate JSON claims and noncanonical or malformed compact tokens", () => {
	const subject = verifier();
	const now = Math.floor(Date.now() / 1000);
	const duplicateAudience = `{"type":"app","aud":["${audience}"],"aud":["other"],"exp":${now + 300},"iss":"${issuer}","common_name":"${serviceTokenId}","iat":${now - 1},"sub":""}`;
	assert.throws(
		() => subject.verify(tokenFor(null, { payloadSource: duplicateAudience })),
		/cloudflare access unavailable/,
	);
	const valid = tokenFor();
	const [header, body, signature] = valid.split(".");
	for (const invalid of [
		"",
		`${header}.${body}`,
		`${header}.${body}.${signature}=`,
		`${header}.${body}.${signature}.extra`,
		`${header}..${signature}`,
	]) {
		assert.throws(
			() => subject.verify(invalid),
			/cloudflare access unavailable/,
		);
	}
});

test("accepts only one current key plus one previous pinned RSA signing key", () => {
	const previousKid = "fixture-previous-key";
	const subject = verifier({
		jwks: [publicJwk(), publicJwk(otherKeys.publicKey, previousKid)],
	});
	assert.equal(
		subject.verify(
			tokenFor(payload(), {
				header: { alg: "RS256", kid: previousKid, typ: "JWT" },
				privateKey: otherKeys.privateKey,
			}),
		).kid,
		previousKid,
	);
	assert.throws(
		() => verifier({ jwks: [publicJwk(), publicJwk(keys.publicKey, kid)] }),
		/cloudflare access unavailable/,
	);
	assert.throws(() => verifier({ jwks: [] }), /cloudflare access unavailable/);
	assert.throws(
		() =>
			verifier({
				jwks: [
					publicJwk(),
					publicJwk(otherKeys.publicKey, previousKid),
					publicJwk(keys.publicKey, "third"),
				],
			}),
		/cloudflare access unavailable/,
	);
});

test("factory refuses weak composition, production and Lambda execution", () => {
	assert.throws(
		() => verifier({ issuer: `${issuer}/` }),
		/cloudflare access unavailable/,
	);
	assert.throws(
		() => verifier({ clockSkewSeconds: 61 }),
		/cloudflare access unavailable/,
	);
	assert.throws(
		() => verifier({ jwks: [{ ...publicJwk(), alg: "RS512" }] }),
		/cloudflare access unavailable/,
	);
	const current = process.env.NODE_ENV;
	process.env.NODE_ENV = "production";
	try {
		assert.throws(() => verifier(), /cloudflare access unavailable/);
	} finally {
		process.env.NODE_ENV = current;
	}
	for (const marker of [
		"AWS_LAMBDA_FUNCTION_NAME",
		"AWS_LAMBDA_RUNTIME_API",
		"LAMBDA_TASK_ROOT",
	]) {
		process.env[marker] = "fixture";
		try {
			assert.throws(() => verifier(), /cloudflare access unavailable/);
		} finally {
			delete process.env[marker];
		}
	}
});

test("requires two independently branded Access capabilities with distinct policy identities", () => {
	const observe = verifier();
	const admin = verifier({
		audience: "fixture-admin-audience",
		serviceTokenId: "fixture-admin-token.access",
	});
	assert.deepEqual(
		assertDistinctExperimentalCloudflareAccessJwtVerifiers(observe, admin),
		{
			observeVerifier: observe,
			adminVerifier: admin,
		},
	);
	assert.throws(
		() =>
			assertDistinctExperimentalCloudflareAccessJwtVerifiers(observe, observe),
		/cloudflare access unavailable/,
	);
	assert.throws(
		() =>
			assertDistinctExperimentalCloudflareAccessJwtVerifiers(
				observe,
				verifier({ serviceTokenId: "other-token.access" }),
			),
		/cloudflare access unavailable/,
	);
	assert.throws(
		() =>
			assertDistinctExperimentalCloudflareAccessJwtVerifiers(
				observe,
				verifier({ audience: "other-audience" }),
			),
		/cloudflare access unavailable/,
	);
	assert.throws(
		() =>
			assertDistinctExperimentalCloudflareAccessJwtVerifiers(observe, {
				verify() {},
			}),
		/cloudflare access unavailable/,
	);
});
