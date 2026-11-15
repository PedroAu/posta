import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";
import {
	administrativeWitnessAdminCommandBytes,
	administrativeWitnessAdminReceiptBytes,
	administrativeWitnessObservationBytes,
	administrativeWitnessResolutionEvidenceBytes,
} from "../server/intake/administrative-witness-admin-command.mjs";
import {
	fixtureAdministrativeWitness,
	requestAdministrativeWitness,
} from "./fixtures/administrative-witness.mjs";

const origin = "https://witness.example.test";
const objectId = "b".repeat(64);
const witnessId = "posta-main-witness";
const authorityDomainId = "cloudflare-rhcursos";
const issuer = "https://fixture.cloudflareaccess.com";
const accessKid = "fixture-current-key";
const observeAccess = Object.freeze({
	audience: "fixture-observe-audience",
	serviceTokenId: "fixture-observe-token.access",
});
const adminAccess = Object.freeze({
	audience: "fixture-admin-audience",
	serviceTokenId: "fixture-admin-token.access",
});
const issuedAt = "2026-11-14T12:00:00.000Z";
const expiresAt = "2026-11-14T12:05:00.000Z";
const now = Date.parse("2026-11-14T12:01:00.000Z");
const scriptPath = fileURLToPath(
	new URL(
		"./helpers/cloudflare-witness-v2-workerd-fixture.mjs",
		import.meta.url,
	),
);
const modulesRoot = fileURLToPath(new URL("../", import.meta.url));
const previousEnvironment = Object.fromEntries(
	[
		"NODE_ENV",
		"AWS_LAMBDA_FUNCTION_NAME",
		"AWS_LAMBDA_RUNTIME_API",
		"LAMBDA_TASK_ROOT",
	].map((name) => [name, process.env[name]]),
);

before(() => {
	process.env.NODE_ENV = "test";
	delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	delete process.env.AWS_LAMBDA_RUNTIME_API;
	delete process.env.LAMBDA_TASK_ROOT;
});

after(() => {
	for (const [name, value] of Object.entries(previousEnvironment)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const digest = (value) => createHash("sha256").update(value).digest("hex");
const nonce = (byte) => Buffer.alloc(32, byte).toString("base64url");

function accessToken(keys, capability) {
	const current = Math.floor(Date.now() / 1000);
	const header = Buffer.from(
		JSON.stringify({ alg: "RS256", kid: accessKid, typ: "JWT" }),
	).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({
			type: "app",
			aud: [capability.audience],
			exp: current + 300,
			iss: issuer,
			common_name: capability.serviceTokenId,
			iat: current - 1,
			sub: "",
		}),
	).toString("base64url");
	const unsigned = `${header}.${payload}`;
	return `${unsigned}.${sign(
		"RSA-SHA256",
		Buffer.from(unsigned),
		keys.privateKey,
	).toString("base64url")}`;
}

function request(token, body) {
	return {
		method: "POST",
		headers: {
			"cf-access-jwt-assertion": token,
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	};
}

function environment(configuration, overrides = {}) {
	const { witnessKeys, adminKeys, observerKeys, accessKeys } = configuration;
	const adminKeyId = digest(
		adminKeys.publicKey.export({ type: "spki", format: "der" }),
	);
	const observerKeyId = digest(
		observerKeys.publicKey.export({ type: "spki", format: "der" }),
	);
	const accessJwk = {
		...accessKeys.publicKey.export({ format: "jwk" }),
		kid: accessKid,
		alg: "RS256",
		use: "sig",
	};
	return {
		POSTA_FIXTURE_RUNTIME: "test",
		POSTA_FIXTURE_MODE: "workerd-v2-local-drill",
		POSTA_WITNESS_EXPECTED_ORIGIN: origin,
		POSTA_WITNESS_OBJECT_ID: objectId,
		POSTA_WITNESS_ID: witnessId,
		POSTA_AUTHORITY_DOMAIN_ID: authorityDomainId,
		POSTA_ADMIN_KEY_ID: adminKeyId,
		POSTA_OBSERVER_KEY_ID: observerKeyId,
		POSTA_FIXTURE_NOW_MS: String(now),
		POSTA_WITNESS_PRIVATE_KEY_PKCS8_B64: witnessKeys.privateKey
			.export({
				type: "pkcs8",
				format: "der",
			})
			.toString("base64"),
		POSTA_WITNESS_PUBLIC_KEY_SPKI_B64: witnessKeys.publicKey
			.export({
				type: "spki",
				format: "der",
			})
			.toString("base64"),
		POSTA_ADMIN_PUBLIC_KEY_SPKI_B64: adminKeys.publicKey
			.export({
				type: "spki",
				format: "der",
			})
			.toString("base64"),
		POSTA_OBSERVER_PUBLIC_KEY_SPKI_B64: observerKeys.publicKey
			.export({
				type: "spki",
				format: "der",
			})
			.toString("base64"),
		POSTA_ACCESS_ISSUER: issuer,
		POSTA_ACCESS_JWKS_JSON: JSON.stringify([accessJwk]),
		POSTA_OBSERVE_ACCESS_AUDIENCE: observeAccess.audience,
		POSTA_OBSERVE_ACCESS_SERVICE_TOKEN_ID: observeAccess.serviceTokenId,
		POSTA_ADMIN_ACCESS_AUDIENCE: adminAccess.audience,
		POSTA_ADMIN_ACCESS_SERVICE_TOKEN_ID: adminAccess.serviceTokenId,
		...overrides,
	};
}

function harnessOptions(configuration, overrides = {}) {
	return {
		root: modulesRoot,
		workers: [
			{
				config: {
					name: "posta-witness-v2-workerd-fixture",
					main: scriptPath,
					compatibility_date: "2026-11-14",
					compatibility_flags: ["nodejs_compat"],
					workers_dev: false,
					preview_urls: false,
					vars: environment(configuration, overrides),
					durable_objects: {
						bindings: [
							{
								name: "POSTA_ADMINISTRATIVE_WITNESS_V2",
								class_name: "FixturePostaAdministrativeWitnessV2",
							},
						],
					},
					exports: {
						FixturePostaAdministrativeWitnessV2: {
							type: "durable-object",
							storage: "sqlite",
						},
					},
				},
			},
		],
	};
}

function identity(configuration) {
	return {
		authorityDomainId,
		objectId,
		witnessId,
		adminKeyId: digest(
			configuration.adminKeys.publicKey.export({ type: "spki", format: "der" }),
		),
		observerKeyId: digest(
			configuration.observerKeys.publicKey.export({
				type: "spki",
				format: "der",
			}),
		),
	};
}

function command(configuration, action, options = {}) {
	return {
		format: 2,
		...identity(configuration),
		action,
		nonce: nonce(options.nonceByte ?? 1),
		issuedAt,
		expiresAt,
		expectedHead: options.expectedHead ?? null,
		plan: options.plan ?? null,
		request: options.request ?? null,
		resolutionEvidence: options.resolutionEvidence ?? null,
	};
}

function envelope(configuration, value) {
	return {
		command: value,
		signature: sign(
			null,
			administrativeWitnessAdminCommandBytes(value),
			configuration.adminKeys.privateKey,
		).toString("base64url"),
	};
}

function evidence(configuration, plan) {
	const value = {
		format: 1,
		authorityDomainId,
		objectId,
		witnessId,
		observerKeyId: identity(configuration).observerKeyId,
		operationId: plan.operationId,
		kind: plan.kind,
		winner: "PENDING",
		rootVersion: plan.pending.rootVersion,
		bindingDigest: plan.pending.bindingDigest ?? plan.pending.digest,
		observationDigest: "d".repeat(64),
		observedAt: issuedAt,
	};
	return {
		evidence: value,
		signature: sign(
			null,
			administrativeWitnessResolutionEvidenceBytes(value),
			configuration.observerKeys.privateKey,
		).toString("base64url"),
	};
}

function assertGates(value) {
	assert.deepEqual(
		{
			production: value.production,
			clean: value.clean,
			admission: value.admission,
			ack: value.ack,
			deletePermitted: value.deletePermitted,
			send: value.send,
		},
		{
			production: false,
			clean: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			send: false,
		},
	);
}

async function evict(runtime) {
	await runtime
		.getWorker()
		.evictDurableObject("POSTA_ADMINISTRATIVE_WITNESS_V2", {
			name: objectId,
		});
}

test("Workerd v2 preserves pending confirmations and signed ledger observations across eviction", {
	timeout: 30000,
}, async (t) => {
	const configuration = {
		witnessKeys: generateKeyPairSync("ed25519"),
		adminKeys: generateKeyPairSync("ed25519"),
		observerKeys: generateKeyPairSync("ed25519"),
		accessKeys: generateKeyPairSync("rsa", { modulusLength: 2048 }),
	};
	const { plan } = fixtureAdministrativeWitness();
	const observeToken = accessToken(configuration.accessKeys, observeAccess);
	const adminToken = accessToken(configuration.accessKeys, adminAccess);
	const runtime = createTestHarness(harnessOptions(configuration));
	t.after(() => runtime.close());
	await runtime.listen();

	const observeRequest = requestAdministrativeWitness(plan, "observe", {
		minimumWitnessVersion: "1",
	});
	for (const [path, token] of [
		["/v2/witness/observe", observeToken],
		["/v2/witness/unknown", observeToken],
		["/v2/witness/admin", observeToken],
		["/v2/witness/observe", adminToken],
		["/__posta_fixture/provision", adminToken],
	]) {
		const response = await runtime.fetch(
			`${origin}${path}`,
			request(token, observeRequest),
		);
		assert.equal(response.status, 503);
	}

	const genesisEnvelope = envelope(
		configuration,
		command(configuration, "genesis", { plan }),
	);
	const genesisResponse = await runtime.fetch(
		`${origin}/v2/witness/admin`,
		request(adminToken, genesisEnvelope),
	);
	assert.equal(genesisResponse.status, 200, JSON.stringify(runtime.getLogs()));
	const genesis = await genesisResponse.json();
	assert.equal(genesis.replay, false);
	assertGates(genesis);
	assert.equal(
		verify(
			null,
			administrativeWitnessAdminReceiptBytes(genesis.receipt),
			configuration.witnessKeys.publicKey,
			Buffer.from(genesis.signature, "base64url"),
		),
		true,
	);
	await evict(runtime);
	assert.equal(
		(
			await runtime.fetch(
				`${origin}/v2/witness/observe`,
				request(observeToken, observeRequest),
			)
		).status,
		503,
	);
	const genesisAck = await (
		await runtime.fetch(
			`${origin}/v2/witness/admin`,
			request(adminToken, genesisEnvelope),
		)
	).json();
	assert.equal(genesisAck.replay, true);
	assertGates(genesisAck);

	const reserveEnvelope = envelope(
		configuration,
		command(configuration, "reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: genesis.receipt.head,
			nonceByte: 2,
		}),
	);
	const reserve = await (
		await runtime.fetch(
			`${origin}/v2/witness/admin`,
			request(adminToken, reserveEnvelope),
		)
	).json();
	assert.equal(reserve.replay, false);
	assertGates(reserve);
	await evict(runtime);
	assert.equal(
		(
			await runtime.fetch(
				`${origin}/v2/witness/observe`,
				request(observeToken, observeRequest),
			)
		).status,
		503,
	);
	const reserveAck = await (
		await runtime.fetch(
			`${origin}/v2/witness/admin`,
			request(adminToken, reserveEnvelope),
		)
	).json();
	assert.equal(reserveAck.replay, true);
	const preparedRequest = requestAdministrativeWitness(plan, "observe", {
		challenge: nonce(8),
		minimumWitnessVersion: "2",
	});
	const prepared = await (
		await runtime.fetch(
			`${origin}/v2/witness/observe`,
			request(observeToken, preparedRequest),
		)
	).json();
	assertGates(prepared);
	assert.equal(prepared.observation.challenge, preparedRequest.challenge);
	assert.equal(prepared.observation.state.state, "PREPARED");
	assert.deepEqual(prepared.observation.head, reserve.receipt.head);
	assert.equal(
		verify(
			null,
			administrativeWitnessObservationBytes(prepared.observation),
			configuration.witnessKeys.publicKey,
			Buffer.from(prepared.signature, "base64url"),
		),
		true,
	);

	const resolveEnvelope = envelope(
		configuration,
		command(configuration, "resolve", {
			request: requestAdministrativeWitness(plan, "resolve", {
				minimumWitnessVersion: "2",
			}),
			expectedHead: reserve.receipt.head,
			resolutionEvidence: evidence(configuration, plan),
			nonceByte: 3,
		}),
	);
	const resolve = await (
		await runtime.fetch(
			`${origin}/v2/witness/admin`,
			request(adminToken, resolveEnvelope),
		)
	).json();
	assert.equal(resolve.replay, false);
	assertGates(resolve);
	await evict(runtime);
	assert.equal(
		(
			await runtime.fetch(
				`${origin}/v2/witness/observe`,
				request(observeToken, preparedRequest),
			)
		).status,
		503,
	);
	const resolveAck = await (
		await runtime.fetch(
			`${origin}/v2/witness/admin`,
			request(adminToken, resolveEnvelope),
		)
	).json();
	assert.equal(resolveAck.replay, true);
	const finalRequest = requestAdministrativeWitness(plan, "observe", {
		challenge: nonce(10),
		minimumWitnessVersion: "3",
	});
	const resolved = await (
		await runtime.fetch(
			`${origin}/v2/witness/observe`,
			request(observeToken, finalRequest),
		)
	).json();
	assertGates(resolved);
	assert.equal(resolved.observation.state.state, "RESOLVED");
	assert.equal(resolved.observation.state.winner, "PENDING");
	assert.deepEqual(resolved.observation.head, resolve.receipt.head);
	assert.equal(
		verify(
			null,
			administrativeWitnessObservationBytes(resolved.observation),
			configuration.witnessKeys.publicKey,
			Buffer.from(resolved.signature, "base64url"),
		),
		true,
	);
});

test("Workerd v2 fixture refuses production and every Lambda marker", {
	timeout: 30000,
}, async (t) => {
	const configuration = {
		witnessKeys: generateKeyPairSync("ed25519"),
		adminKeys: generateKeyPairSync("ed25519"),
		observerKeys: generateKeyPairSync("ed25519"),
		accessKeys: generateKeyPairSync("rsa", { modulusLength: 2048 }),
	};
	const token = accessToken(configuration.accessKeys, adminAccess);
	for (const overrides of [
		{ POSTA_FIXTURE_RUNTIME: "production" },
		{ AWS_LAMBDA_FUNCTION_NAME: "fixture" },
		{ AWS_LAMBDA_RUNTIME_API: "fixture" },
		{ LAMBDA_TASK_ROOT: "fixture" },
	]) {
		const runtime = createTestHarness(harnessOptions(configuration, overrides));
		t.after(() => runtime.close());
		await runtime.listen();
		const response = await runtime.fetch(
			`${origin}/v2/witness/admin`,
			request(token, {}),
		);
		assert.equal(response.status, 503);
		await runtime.close();
	}
});
