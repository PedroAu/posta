import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import {
	createOperationalV2WitnessDurableObject,
	createOperationalV2WitnessRouter,
} from "../infra/cloudflare/witness/src/operational-v2-witness-runtime.mjs";
import {
	administrativeWitnessAdminCommandBytes,
	administrativeWitnessAdminReceiptBytes,
	administrativeWitnessObservationBytes,
	administrativeWitnessResolutionEvidenceBytes,
} from "../server/intake/administrative-witness-admin-command.mjs";
import {
	administrativeWitnessAdminLedgerTable,
	administrativeWitnessAdminStateTable,
	createOperationalV2AdministrativeWitnessAdminSqlite,
	isOperationalV2AdministrativeWitnessAdminSqlite,
} from "../server/intake/experimental-administrative-witness-admin-sqlite.mjs";
import { createOperationalAdministrativeWitnessV2Http } from "../server/intake/experimental-administrative-witness-v2-http.mjs";
import {
	assertDistinctOperationalV2CloudflareAccessJwtVerifiers,
	createOperationalV2CloudflareAccessJwtVerifier,
} from "../server/intake/experimental-cloudflare-access-jwt.mjs";
import {
	createOperationalAdministrativeWitnessV2Mode,
	isOperationalAdministrativeWitnessV2Mode,
} from "../server/intake/operational-administrative-witness-v2-mode.mjs";
import {
	fixtureAdministrativeWitness,
	requestAdministrativeWitness,
} from "./fixtures/administrative-witness.mjs";

const previousEnvironment = Object.fromEntries(
	[
		"NODE_ENV",
		"AWS_LAMBDA_FUNCTION_NAME",
		"AWS_LAMBDA_RUNTIME_API",
		"LAMBDA_TASK_ROOT",
	].map((name) => [name, process.env[name]]),
);
const witnessKeys = generateKeyPairSync("ed25519");
const adminKeys = generateKeyPairSync("ed25519");
const observerKeys = generateKeyPairSync("ed25519");
const accessKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const origin = "https://operational-v2-witness.example.test";
const objectId = "f".repeat(64);
const witnessId = "posta-main-witness";
const authorityDomainId = "cloudflare-rhcursos";
const issuer = "https://fixture.cloudflareaccess.com";
const kid = "operational-v2-current-key";
const observeAccess = Object.freeze({
	audience: "operational-v2-observe-audience",
	serviceTokenId: `${"a".repeat(32)}.access`,
});
const adminAccess = Object.freeze({
	audience: "operational-v2-admin-audience",
	serviceTokenId: `${"b".repeat(32)}.access`,
});
const digest = (value) => createHash("sha256").update(value).digest("hex");
const adminKeyId = digest(
	adminKeys.publicKey.export({ type: "spki", format: "der" }),
);
const observerKeyId = digest(
	observerKeys.publicKey.export({ type: "spki", format: "der" }),
);

before(() => {
	process.env.NODE_ENV = "production";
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

class SqliteStorage {
	constructor() {
		this.db = new DatabaseSync(":memory:");
		this.sql = { exec: (query, ...bindings) => this.exec(query, bindings) };
	}

	transactionSync(callback) {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const value = callback();
			assert.equal(typeof value?.then, "undefined");
			this.db.exec("COMMIT");
			return value;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	exec(query, bindings) {
		if (/^\s*SELECT\b/i.test(query)) {
			const values = this.db
				.prepare(query)
				.all(...bindings)
				.map((row) => ({ ...row }));
			return { toArray: () => values, rowsWritten: 0 };
		}
		if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(query)) {
			if (/\bRETURNING\b/i.test(query)) {
				const values = this.db
					.prepare(query)
					.all(...bindings)
					.map((row) => ({ ...row }));
				return { toArray: () => values, rowsWritten: values.length };
			}
			const result = this.db.prepare(query).run(...bindings);
			return { toArray: () => [], rowsWritten: Number(result.changes) };
		}
		this.db.exec(query);
		return { toArray: () => [], rowsWritten: 0 };
	}

	close() {
		this.db.close();
	}
}

function operationalPlan() {
	const previous = process.env.NODE_ENV;
	process.env.NODE_ENV = "test";
	try {
		return fixtureAdministrativeWitness().plan;
	} finally {
		process.env.NODE_ENV = previous;
	}
}

function accessJwk() {
	return {
		...accessKeys.publicKey.export({ format: "jwk" }),
		kid,
		alg: "RS256",
		use: "sig",
	};
}

function accessToken(capability) {
	const now = Math.floor(Date.now() / 1000);
	const header = Buffer.from(
		JSON.stringify({ alg: "RS256", kid, typ: "JWT" }),
	).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({
			type: "app",
			aud: [capability.audience],
			exp: now + 300,
			iss: issuer,
			common_name: capability.serviceTokenId,
			iat: now - 1,
			sub: "",
		}),
	).toString("base64url");
	const unsigned = `${header}.${payload}`;
	return `${unsigned}.${sign(
		"RSA-SHA256",
		Buffer.from(unsigned),
		accessKeys.privateKey,
	).toString("base64url")}`;
}

function operationalAccessVerifier(mode, capability) {
	return createOperationalV2CloudflareAccessJwtVerifier(mode, {
		issuer,
		audience: capability.audience,
		serviceTokenId: capability.serviceTokenId,
		jwks: [accessJwk()],
		clockSkewSeconds: 30,
	});
}

function operationalAdapter(mode, storage) {
	return createOperationalV2AdministrativeWitnessAdminSqlite(mode, {
		storage,
		adminPublicKey: adminKeys.publicKey,
		observerPublicKey: observerKeys.publicKey,
		witnessPublicKey: witnessKeys.publicKey,
		expectedAuthorityDomainId: authorityDomainId,
		expectedObjectId: objectId,
		expectedWitnessId: witnessId,
		expectedAdminKeyId: adminKeyId,
		expectedObserverKeyId: observerKeyId,
		maxValidityMs: 300_000,
		now: () => Date.now(),
		signReceipt: (bytes) =>
			sign(null, bytes, witnessKeys.privateKey).toString("base64url"),
		signObservation: (bytes) =>
			sign(null, bytes, witnessKeys.privateKey).toString("base64url"),
	});
}

function environment(overrides = {}) {
	return {
		POSTA_WITNESS_MODE: "operational-v2-closed",
		POSTA_WITNESS_EXPECTED_ORIGIN: origin,
		POSTA_WITNESS_OBJECT_ID: objectId,
		POSTA_WITNESS_ID: witnessId,
		POSTA_AUTHORITY_DOMAIN_ID: authorityDomainId,
		POSTA_ADMIN_KEY_ID: adminKeyId,
		POSTA_OBSERVER_KEY_ID: observerKeyId,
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
		POSTA_ACCESS_JWKS_JSON: JSON.stringify([accessJwk()]),
		POSTA_OBSERVE_ACCESS_AUDIENCE: observeAccess.audience,
		POSTA_OBSERVE_ACCESS_SERVICE_TOKEN_ID: observeAccess.serviceTokenId,
		POSTA_ADMIN_ACCESS_AUDIENCE: adminAccess.audience,
		POSTA_ADMIN_ACCESS_SERVICE_TOKEN_ID: adminAccess.serviceTokenId,
		...overrides,
	};
}

function request(path, token, body) {
	return new Request(`${origin}${path}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"cf-access-jwt-assertion": token,
		},
		body: JSON.stringify(body),
	});
}

function command(action, options = {}) {
	const issued = Date.now() - 1000;
	return {
		format: 2,
		authorityDomainId,
		objectId,
		witnessId,
		adminKeyId,
		observerKeyId,
		action,
		nonce: Buffer.alloc(32, options.nonceByte ?? 1).toString("base64url"),
		issuedAt: new Date(issued).toISOString(),
		expiresAt: new Date(issued + 300_000).toISOString(),
		expectedHead: options.expectedHead ?? null,
		plan: options.plan ?? null,
		request: options.request ?? null,
		resolutionEvidence: options.resolutionEvidence ?? null,
	};
}

function envelope(value) {
	return {
		command: value,
		signature: sign(
			null,
			administrativeWitnessAdminCommandBytes(value),
			adminKeys.privateKey,
		).toString("base64url"),
	};
}

function resolutionEvidence(plan) {
	const value = {
		format: 1,
		authorityDomainId,
		objectId,
		witnessId,
		observerKeyId,
		operationId: plan.operationId,
		kind: plan.kind,
		winner: "PENDING",
		rootVersion: plan.pending.rootVersion,
		bindingDigest: plan.pending.bindingDigest ?? plan.pending.digest,
		observationDigest: "d".repeat(64),
		observedAt: new Date(Date.now() - 2000).toISOString(),
	};
	return {
		evidence: value,
		signature: sign(
			null,
			administrativeWitnessResolutionEvidenceBytes(value),
			observerKeys.privateKey,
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

test("operational v2 authenticates both layers and keeps genesis, pending and observation closed", async (t) => {
	const storage = new SqliteStorage();
	t.after(() => storage.close());
	const plan = operationalPlan();
	const env = environment();
	let activeDurable = createOperationalV2WitnessDurableObject(
		{ storage, id: { name: objectId } },
		env,
	);
	let resolutions = 0;
	env.POSTA_ADMINISTRATIVE_WITNESS_V2 = {
		getByName(name) {
			resolutions += 1;
			assert.equal(name, objectId);
			return { fetch: (incoming) => activeDurable.fetch(incoming) };
		},
	};
	const router = createOperationalV2WitnessRouter(env);
	const observeToken = accessToken(observeAccess);
	const adminToken = accessToken(adminAccess);
	const genesisEnvelope = envelope(command("genesis", { plan }));
	const directCrossed = await activeDurable.fetch(
		request("/v2/witness/admin", observeToken, genesisEnvelope),
	);
	assert.equal(directCrossed.status, 503);
	assert.equal(
		storage.db
			.prepare(
				"SELECT COUNT(*) AS count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'",
			)
			.get().count,
		0,
	);
	for (const incoming of [
		request("/v2/witness/admin", observeToken, {}),
		request("/v2/witness/observe", adminToken, {}),
		request("/v2/witness/provision", adminToken, {}),
	])
		assert.equal((await router.fetch(incoming)).status, 503);
	assert.equal(resolutions, 0);

	const genesis = await (
		await router.fetch(
			request("/v2/witness/admin", adminToken, genesisEnvelope),
		)
	).json();
	assert.equal(genesis.replay, false);
	assertGates(genesis);
	assert.equal(
		verify(
			null,
			administrativeWitnessAdminReceiptBytes(genesis.receipt),
			witnessKeys.publicKey,
			Buffer.from(genesis.signature, "base64url"),
		),
		true,
	);
	assert.equal(
		(
			await router.fetch(
				request(
					"/v2/witness/observe",
					observeToken,
					requestAdministrativeWitness(plan, "observe", {
						minimumWitnessVersion: "1",
					}),
				),
			)
		).status,
		503,
	);
	const genesisAck = await (
		await router.fetch(
			request("/v2/witness/admin", adminToken, genesisEnvelope),
		)
	).json();
	assert.equal(genesisAck.replay, true);

	const reserveEnvelope = envelope(
		command("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: genesis.receipt.head,
			nonceByte: 2,
		}),
	);
	const reserve = await (
		await router.fetch(
			request("/v2/witness/admin", adminToken, reserveEnvelope),
		)
	).json();
	assert.equal(reserve.replay, false);
	await router.fetch(request("/v2/witness/admin", adminToken, reserveEnvelope));
	const observeRequest = requestAdministrativeWitness(plan, "observe", {
		minimumWitnessVersion: "2",
	});
	const observed = await (
		await router.fetch(
			request("/v2/witness/observe", observeToken, observeRequest),
		)
	).json();
	assertGates(observed);
	assert.deepEqual(observed.observation.head, reserve.receipt.head);
	assert.equal(
		verify(
			null,
			administrativeWitnessObservationBytes(observed.observation),
			witnessKeys.publicKey,
			Buffer.from(observed.signature, "base64url"),
		),
		true,
	);

	const resolveEnvelope = envelope(
		command("resolve", {
			request: requestAdministrativeWitness(plan, "resolve", {
				minimumWitnessVersion: "2",
			}),
			expectedHead: reserve.receipt.head,
			resolutionEvidence: resolutionEvidence(plan),
			nonceByte: 3,
		}),
	);
	const resolvedPending = await (
		await router.fetch(
			request("/v2/witness/admin", adminToken, resolveEnvelope),
		)
	).json();
	assert.equal(resolvedPending.replay, false);
	assertGates(resolvedPending);
	assert.equal(
		verify(
			null,
			administrativeWitnessAdminReceiptBytes(resolvedPending.receipt),
			witnessKeys.publicKey,
			Buffer.from(resolvedPending.signature, "base64url"),
		),
		true,
	);
	assert.equal(
		(
			await router.fetch(
				request(
					"/v2/witness/observe",
					observeToken,
					requestAdministrativeWitness(plan, "observe", {
						minimumWitnessVersion: "3",
					}),
				),
			)
		).status,
		503,
	);
	const resolveAck = await (
		await router.fetch(
			request("/v2/witness/admin", adminToken, resolveEnvelope),
		)
	).json();
	assert.equal(resolveAck.replay, true);
	activeDurable = createOperationalV2WitnessDurableObject(
		{ storage, id: { name: objectId } },
		env,
	);
	const finalRequest = requestAdministrativeWitness(plan, "observe", {
		minimumWitnessVersion: "3",
	});
	const finalObservation = await (
		await router.fetch(
			request("/v2/witness/observe", observeToken, finalRequest),
		)
	).json();
	assertGates(finalObservation);
	assert.equal(finalObservation.observation.state.state, "RESOLVED");
	assert.equal(finalObservation.observation.state.winner, "PENDING");
	assert.deepEqual(
		finalObservation.observation.head,
		resolvedPending.receipt.head,
	);
	assert.equal(
		verify(
			null,
			administrativeWitnessObservationBytes(finalObservation.observation),
			witnessKeys.publicKey,
			Buffer.from(finalObservation.signature, "base64url"),
		),
		true,
	);
	assert.equal(resolutions, 10);
	assert.equal(
		storage.db
			.prepare(
				`SELECT COUNT(*) AS count FROM ${administrativeWitnessAdminLedgerTable}`,
			)
			.get().count,
		3,
	);
	assert.deepEqual(
		{
			...storage.db
				.prepare(
					`SELECT pending_command_digest, pending_nonce FROM ${administrativeWitnessAdminStateTable}`,
				)
				.get(),
		},
		{ pending_command_digest: null, pending_nonce: null },
	);
	assertGates(router.status());
	assertGates(activeDurable.status());
});

test("operational v2 capabilities refuse cross-mode composition", (t) => {
	const modeA = createOperationalAdministrativeWitnessV2Mode(environment());
	const modeB = createOperationalAdministrativeWitnessV2Mode(environment());
	const observeA = operationalAccessVerifier(modeA, observeAccess);
	const adminA = operationalAccessVerifier(modeA, adminAccess);
	const observeB = operationalAccessVerifier(modeB, observeAccess);
	const adminB = operationalAccessVerifier(modeB, adminAccess);
	assert.deepEqual(
		assertDistinctOperationalV2CloudflareAccessJwtVerifiers(
			modeA,
			observeA,
			adminA,
		),
		{ observeVerifier: observeA, adminVerifier: adminA },
	);
	assert.throws(
		() =>
			assertDistinctOperationalV2CloudflareAccessJwtVerifiers(
				modeA,
				observeA,
				adminB,
			),
		/unavailable/,
	);
	assert.throws(
		() =>
			assertDistinctOperationalV2CloudflareAccessJwtVerifiers(
				modeB,
				observeA,
				adminA,
			),
		/unavailable/,
	);

	const storage = new SqliteStorage();
	t.after(() => storage.close());
	const witnessA = operationalAdapter(modeA, storage);
	assert.equal(
		isOperationalV2AdministrativeWitnessAdminSqlite(modeA, witnessA),
		true,
	);
	assert.equal(
		isOperationalV2AdministrativeWitnessAdminSqlite(modeB, witnessA),
		false,
	);
	assert.throws(
		() =>
			createOperationalAdministrativeWitnessV2Http(modeB, {
				witness: witnessA,
				observeAccessVerifier: observeB,
				adminAccessVerifier: adminB,
				expectedOrigin: origin,
				witnessPublicKey: witnessKeys.publicKey,
				maxBodyBytes: 16384,
				bodyTimeoutMs: 2000,
			}),
		/unavailable/,
	);
});

test("operational v2 mode is revoked by fixture or Lambda markers", async (t) => {
	const plan = operationalPlan();
	for (const mutation of [
		{ POSTA_FIXTURE_MODE: "fixture" },
		{ POSTA_FIXTURE_RUNTIME: "test" },
		{ AWS_LAMBDA_FUNCTION_NAME: "fixture" },
		{ AWS_LAMBDA_RUNTIME_API: "127.0.0.1:9001" },
		{ LAMBDA_TASK_ROOT: "/var/task" },
	]) {
		assert.throws(
			() => createOperationalAdministrativeWitnessV2Mode(environment(mutation)),
			/unavailable/,
		);
		const env = environment();
		const mode = createOperationalAdministrativeWitnessV2Mode(env);
		const storage = new SqliteStorage();
		t.after(() => storage.close());
		const durable = createOperationalV2WitnessDurableObject(
			{ storage, id: { name: objectId } },
			env,
		);
		Object.assign(env, mutation);
		assert.equal(isOperationalAdministrativeWitnessV2Mode(mode), false);
		assert.equal(durable.status().uncertain, true);
		assert.equal(
			(
				await durable.fetch(
					request(
						"/v2/witness/observe",
						accessToken(observeAccess),
						requestAdministrativeWitness(plan, "observe"),
					),
				)
			).status,
			503,
		);
	}
	for (const marker of [
		"AWS_LAMBDA_FUNCTION_NAME",
		"AWS_LAMBDA_RUNTIME_API",
		"LAMBDA_TASK_ROOT",
	]) {
		process.env[marker] = "fixture";
		try {
			assert.equal(
				createOperationalV2WitnessRouter(environment()).status().configured,
				false,
			);
		} finally {
			delete process.env[marker];
		}
	}
});

test("operational v2 refuses converged Access and key identities or divergent key hashes", (t) => {
	assert.equal(
		createOperationalV2WitnessRouter(
			environment({
				POSTA_ADMIN_ACCESS_AUDIENCE: observeAccess.audience,
			}),
		).status().configured,
		false,
	);
	const env = environment();
	assert.equal(
		Object.keys(env).some((name) =>
			/ADMIN_PRIVATE|OBSERVER_PRIVATE|TOKEN_SECRET/.test(name),
		),
		false,
	);
	for (const overrides of [
		{
			POSTA_OBSERVER_PUBLIC_KEY_SPKI_B64: env.POSTA_ADMIN_PUBLIC_KEY_SPKI_B64,
			POSTA_OBSERVER_KEY_ID: adminKeyId,
		},
		{ POSTA_ADMIN_KEY_ID: "0".repeat(64) },
	]) {
		const storage = new SqliteStorage();
		t.after(() => storage.close());
		assert.throws(
			() =>
				createOperationalV2WitnessDurableObject(
					{ storage, id: { name: objectId } },
					environment(overrides),
				),
			/unavailable/,
		);
	}
});

test("operational v2 Wrangler template has no route, host, secret or observability", async () => {
	const source = await readFile(
		new URL(
			"../infra/cloudflare/witness/wrangler.operational-v2.jsonc",
			import.meta.url,
		),
		"utf8",
	);
	const config = JSON.parse(source);
	assert.equal(config.main, "src/operational-v2-index.mjs");
	assert.equal(config.workers_dev, false);
	assert.equal(config.preview_urls, false);
	assert.equal(config.routes, undefined);
	assert.equal(config.observability, undefined);
	assert.deepEqual(config.vars, {
		NODE_ENV: "production",
		POSTA_WITNESS_MODE: "operational-v2-closed",
	});
	for (const forbidden of [
		"PRIVATE_KEY",
		"SERVICE_TOKEN",
		"JWKS",
		"HOST",
		"ROUTE",
	])
		assert.equal(source.includes(forbidden), false);
});
