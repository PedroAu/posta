import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import {
	administrativeWitnessAdminCommandBytes,
	administrativeWitnessAdminReceiptBytes,
	administrativeWitnessObservationBytes,
	administrativeWitnessResolutionEvidenceBytes,
} from "../server/intake/administrative-witness-admin-command.mjs";
import {
	administrativeWitnessAdminLedgerTable,
	administrativeWitnessAdminStateTable,
	createExperimentalAdministrativeWitnessAdminSqlite,
} from "../server/intake/experimental-administrative-witness-admin-sqlite.mjs";
import { createExperimentalAdministrativeWitnessV2Http } from "../server/intake/experimental-administrative-witness-v2-http.mjs";
import { createExperimentalCloudflareAccessJwtVerifier } from "../server/intake/experimental-cloudflare-access-jwt.mjs";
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
const accessKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const adminKeys = generateKeyPairSync("ed25519");
const observerKeys = generateKeyPairSync("ed25519");
const witnessKeys = generateKeyPairSync("ed25519");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const identity = Object.freeze({
	authorityDomainId: "cloudflare-rhcursos",
	objectId: "posta-main-object",
	witnessId: "posta-main-witness",
	adminKeyId: digest(
		adminKeys.publicKey.export({ type: "spki", format: "der" }),
	),
	observerKeyId: digest(
		observerKeys.publicKey.export({ type: "spki", format: "der" }),
	),
});
const origin = "https://witness.example.test";
const issuer = "https://fixture.cloudflareaccess.com";
const kid = "fixture-current-key";
const observeIdentity = Object.freeze({
	audience: "fixture-observe-audience",
	serviceTokenId: "fixture-observe-token.access",
});
const adminIdentity = Object.freeze({
	audience: "fixture-admin-audience",
	serviceTokenId: "fixture-admin-token.access",
});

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

class SqliteStorage {
	constructor() {
		this.db = new DatabaseSync(":memory:");
		this.transactions = 0;
		this.sql = { exec: (query, ...bindings) => this.exec(query, bindings) };
	}

	transactionSync(callback) {
		this.transactions += 1;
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

function jwk() {
	return {
		...accessKeys.publicKey.export({ format: "jwk" }),
		kid,
		alg: "RS256",
		use: "sig",
	};
}

function accessVerifier(accessIdentity) {
	return createExperimentalCloudflareAccessJwtVerifier({
		issuer,
		...accessIdentity,
		jwks: [jwk()],
		clockSkewSeconds: 30,
	});
}

function accessToken(accessIdentity) {
	const now = Math.floor(Date.now() / 1000);
	const header = Buffer.from(
		JSON.stringify({ alg: "RS256", kid, typ: "JWT" }),
	).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({
			type: "app",
			aud: [accessIdentity.audience],
			exp: now + 300,
			iss: issuer,
			common_name: accessIdentity.serviceTokenId,
			iat: now - 1,
			sub: "",
		}),
	).toString("base64url");
	const unsigned = `${header}.${payload}`;
	return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), accessKeys.privateKey).toString("base64url")}`;
}

function adminCommand(action, options = {}) {
	return {
		format: 2,
		...identity,
		action,
		nonce: Buffer.alloc(32, options.nonceByte ?? 1).toString("base64url"),
		issuedAt: "2026-11-14T12:00:00.000Z",
		expiresAt: "2026-11-14T12:05:00.000Z",
		expectedHead: options.expectedHead ?? null,
		plan: options.plan ?? null,
		request: options.request ?? null,
		resolutionEvidence: options.resolutionEvidence ?? null,
	};
}

function adminEnvelope(command) {
	return {
		command,
		signature: sign(
			null,
			administrativeWitnessAdminCommandBytes(command),
			adminKeys.privateKey,
		).toString("base64url"),
	};
}

function resolutionEvidence(plan, winner = "PENDING") {
	const selected = winner === "PENDING" ? plan.pending : plan.barrier;
	const evidence = {
		format: 1,
		authorityDomainId: identity.authorityDomainId,
		objectId: identity.objectId,
		witnessId: identity.witnessId,
		observerKeyId: identity.observerKeyId,
		operationId: plan.operationId,
		kind: plan.kind,
		winner,
		rootVersion: selected.rootVersion,
		bindingDigest: selected.bindingDigest ?? selected.digest,
		observationDigest: "d".repeat(64),
		observedAt: "2026-11-14T12:00:00.000Z",
	};
	return {
		evidence,
		signature: sign(
			null,
			administrativeWitnessResolutionEvidenceBytes(evidence),
			observerKeys.privateKey,
		).toString("base64url"),
	};
}

function fixture(t, options = {}) {
	const storage = new SqliteStorage();
	t.after(() => storage.close());
	const witness = createExperimentalAdministrativeWitnessAdminSqlite({
		storage,
		adminPublicKey: adminKeys.publicKey,
		observerPublicKey: observerKeys.publicKey,
		witnessPublicKey: witnessKeys.publicKey,
		expectedAuthorityDomainId: identity.authorityDomainId,
		expectedObjectId: identity.objectId,
		expectedWitnessId: identity.witnessId,
		expectedAdminKeyId: identity.adminKeyId,
		expectedObserverKeyId: identity.observerKeyId,
		maxValidityMs: 300_000,
		now: () => Date.parse("2026-11-14T12:01:00.000Z"),
		signReceipt: (bytes) =>
			sign(null, bytes, witnessKeys.privateKey).toString("base64url"),
		signObservation:
			options.signObservation ??
			((bytes) =>
				sign(null, bytes, witnessKeys.privateKey).toString("base64url")),
	});
	const handler = createExperimentalAdministrativeWitnessV2Http({
		witness,
		observeAccessVerifier: accessVerifier(observeIdentity),
		adminAccessVerifier: accessVerifier(adminIdentity),
		expectedOrigin: origin,
		witnessPublicKey: witnessKeys.publicKey,
		maxBodyBytes: options.maxBodyBytes ?? 16384,
		bodyTimeoutMs: options.bodyTimeoutMs ?? 1000,
	});
	return { handler, witness, storage, ...fixtureAdministrativeWitness() };
}

function httpRequest(route, body, accessIdentity, options = {}) {
	return new Request(options.url ?? `${origin}${route}`, {
		method: options.method ?? "POST",
		headers: {
			"content-type": options.contentType ?? "application/json",
			"cf-access-jwt-assertion": options.token ?? accessToken(accessIdentity),
			...options.headers,
		},
		body: options.method === "GET" ? undefined : body,
		...(body instanceof ReadableStream ? { duplex: "half" } : {}),
	});
}

async function post(handler, route, value, accessIdentity) {
	return handler.fetch(
		httpRequest(route, JSON.stringify(value), accessIdentity),
	);
}

test("admin genesis and reserve confirmations enable signed read-only observation", async (t) => {
	const { handler, storage, plan } = fixture(t);
	const genesis = adminEnvelope(adminCommand("genesis", { plan }));
	const mutation = await post(
		handler,
		"/v2/witness/admin",
		genesis,
		adminIdentity,
	);
	assert.equal(mutation.status, 200);
	const created = await mutation.json();
	assert.equal(
		verify(
			null,
			administrativeWitnessAdminReceiptBytes(created.receipt),
			witnessKeys.publicKey,
			Buffer.from(created.signature, "base64url"),
		),
		true,
	);
	assert.equal(
		(await post(handler, "/v2/witness/admin", genesis, adminIdentity)).status,
		200,
	);
	const reserve = adminEnvelope(
		adminCommand("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: created.receipt.head,
			nonceByte: 2,
		}),
	);
	assert.equal(
		(await post(handler, "/v2/witness/admin", reserve, adminIdentity)).status,
		200,
	);
	assert.equal(
		(await post(handler, "/v2/witness/admin", reserve, adminIdentity)).status,
		200,
	);
	const observationRequest = requestAdministrativeWitness(plan, "observe", {
		minimumWitnessVersion: "2",
	});
	const observedResponse = await post(
		handler,
		"/v2/witness/observe",
		observationRequest,
		observeIdentity,
	);
	assert.equal(observedResponse.status, 200);
	const observed = await observedResponse.json();
	assert.equal(observed.observation.challenge, observationRequest.challenge);
	assert.equal(
		verify(
			null,
			administrativeWitnessObservationBytes(observed.observation),
			witnessKeys.publicKey,
			Buffer.from(observed.signature, "base64url"),
		),
		true,
	);
	assert.equal(
		storage.db
			.prepare(
				`SELECT COUNT(*) AS count FROM ${administrativeWitnessAdminLedgerTable}`,
			)
			.get().count,
		2,
	);
	const reserveConfirmation = await (
		await post(handler, "/v2/witness/admin", reserve, adminIdentity)
	).json();
	const resolve = adminEnvelope(
		adminCommand("resolve", {
			request: requestAdministrativeWitness(plan, "resolve", {
				minimumWitnessVersion: "2",
			}),
			expectedHead: reserveConfirmation.receipt.head,
			resolutionEvidence: resolutionEvidence(plan),
			nonceByte: 3,
		}),
	);
	assert.equal(
		(await post(handler, "/v2/witness/admin", resolve, adminIdentity)).status,
		200,
	);
	assert.equal(
		(await post(handler, "/v2/witness/admin", resolve, adminIdentity)).status,
		200,
	);
	const resolvedObservation = await post(
		handler,
		"/v2/witness/observe",
		requestAdministrativeWitness(plan, "observe", {
			minimumWitnessVersion: "3",
		}),
		observeIdentity,
	);
	assert.equal(resolvedObservation.status, 200);
	assert.equal(
		(await resolvedObservation.json()).observation.state.state,
		"RESOLVED",
	);
	assert.deepEqual(handler.status(), {
		closed: false,
		busy: false,
		uncertain: false,
		administrativeRoute: true,
		production: false,
		provision: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	});
});

test("crossed Access identities fail before body reads and storage", async (t) => {
	const { handler, storage } = fixture(t);
	const unreadable = new ReadableStream({ start() {} });
	const before = storage.transactions;
	assert.equal(handler.status().uncertain, true);
	const observe = await handler.fetch(
		httpRequest("/v2/witness/observe", unreadable, adminIdentity, {
			token: accessToken(adminIdentity),
		}),
	);
	assert.equal(observe.status, 503);
	assert.equal(storage.transactions, before);
	assert.equal(handler.status().uncertain, true);
	const admin = await handler.fetch(
		httpRequest("/v2/witness/admin", unreadable, observeIdentity, {
			token: accessToken(observeIdentity),
		}),
	);
	assert.equal(admin.status, 503);
	assert.equal(storage.transactions, before);
	assert.equal(handler.status().uncertain, true);
});

test("pending admin confirmation blocks observation without clearing the marker", async (t) => {
	const { handler, storage, plan } = fixture(t);
	const genesis = adminEnvelope(adminCommand("genesis", { plan }));
	assert.equal(
		(await post(handler, "/v2/witness/admin", genesis, adminIdentity)).status,
		200,
	);
	const pending = storage.db
		.prepare(
			`SELECT pending_command_digest, pending_nonce FROM ${administrativeWitnessAdminStateTable}`,
		)
		.get();
	const response = await post(
		handler,
		"/v2/witness/observe",
		requestAdministrativeWitness(plan, "observe", {
			minimumWitnessVersion: "1",
		}),
		observeIdentity,
	);
	assert.equal(response.status, 503);
	assert.equal(await response.text(), '{"error":"unavailable"}');
	assert.deepEqual(
		{
			...storage.db
				.prepare(
					`SELECT pending_command_digest, pending_nonce FROM ${administrativeWitnessAdminStateTable}`,
				)
				.get(),
		},
		{ ...pending },
	);
});

test("status follows durable witness uncertainty even after a clean HTTP observation", async (t) => {
	const { handler, witness, plan } = fixture(t);
	const genesis = adminEnvelope(adminCommand("genesis", { plan }));
	const created = await (
		await post(handler, "/v2/witness/admin", genesis, adminIdentity)
	).json();
	assert.equal(
		(await post(handler, "/v2/witness/admin", genesis, adminIdentity)).status,
		200,
	);
	const reserve = adminEnvelope(
		adminCommand("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: created.receipt.head,
			nonceByte: 2,
		}),
	);
	await post(handler, "/v2/witness/admin", reserve, adminIdentity);
	const confirmedReserve = await (
		await post(handler, "/v2/witness/admin", reserve, adminIdentity)
	).json();
	assert.equal(
		(
			await post(
				handler,
				"/v2/witness/observe",
				requestAdministrativeWitness(plan, "observe", {
					minimumWitnessVersion: "2",
				}),
				observeIdentity,
			)
		).status,
		200,
	);
	assert.equal(handler.status().uncertain, false);

	const resolve = adminEnvelope(
		adminCommand("resolve", {
			request: requestAdministrativeWitness(plan, "resolve", {
				minimumWitnessVersion: "2",
			}),
			expectedHead: confirmedReserve.receipt.head,
			resolutionEvidence: resolutionEvidence(plan),
			nonceByte: 3,
		}),
	);
	await witness.execute(resolve);
	assert.equal(witness.status().uncertain, true);
	assert.equal(handler.status().uncertain, true);
});

test("closing during post-transaction observation signing stays uncertain and returns no success", async (t) => {
	let releaseSigning;
	let signingStarted;
	const signingStartedPromise = new Promise((resolve) => {
		signingStarted = resolve;
	});
	const signingReleasePromise = new Promise((resolve) => {
		releaseSigning = resolve;
	});
	const { handler, plan } = fixture(t, {
		async signObservation(bytes) {
			signingStarted();
			await signingReleasePromise;
			return sign(null, bytes, witnessKeys.privateKey).toString("base64url");
		},
	});
	const genesis = adminEnvelope(adminCommand("genesis", { plan }));
	const created = await (
		await post(handler, "/v2/witness/admin", genesis, adminIdentity)
	).json();
	await post(handler, "/v2/witness/admin", genesis, adminIdentity);
	const reserve = adminEnvelope(
		adminCommand("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: created.receipt.head,
			nonceByte: 2,
		}),
	);
	await post(handler, "/v2/witness/admin", reserve, adminIdentity);
	await post(handler, "/v2/witness/admin", reserve, adminIdentity);

	const active = post(
		handler,
		"/v2/witness/observe",
		requestAdministrativeWitness(plan, "observe", {
			minimumWitnessVersion: "2",
		}),
		observeIdentity,
	);
	await signingStartedPromise;
	const closed = handler.close();
	assert.equal(closed.closed, true);
	assert.equal(closed.uncertain, true);
	releaseSigning();
	assert.equal((await active).status, 503);
	assert.equal(handler.status().uncertain, true);
});

test("fixed routes, framing, close and non-laboratory runtimes remain closed", async (t) => {
	const { handler, plan } = fixture(t);
	for (const request of [
		httpRequest("/v2/witness/other", "{}", observeIdentity),
		httpRequest("/v2/witness/observe", "{}", observeIdentity, {
			url: `${origin}/v2/witness/observe?admin=1`,
		}),
		httpRequest("/v2/witness/observe", "{}", observeIdentity, {
			method: "GET",
		}),
		httpRequest("/v2/witness/observe", "{}", observeIdentity, {
			contentType: "text/plain",
		}),
		httpRequest("/v2/witness/observe", "{}", observeIdentity, {
			headers: { "content-encoding": "gzip" },
		}),
	])
		assert.equal((await handler.fetch(request)).status, 503);
	assert.equal(handler.close().closed, true);
	assert.equal(
		(
			await post(
				handler,
				"/v2/witness/observe",
				requestAdministrativeWitness(plan, "observe"),
				observeIdentity,
			)
		).status,
		503,
	);
	const current = process.env.NODE_ENV;
	process.env.NODE_ENV = "production";
	try {
		assert.throws(() => fixture(t), /unavailable/);
	} finally {
		process.env.NODE_ENV = current;
	}
	process.env.AWS_LAMBDA_FUNCTION_NAME = "fixture";
	try {
		assert.throws(() => fixture(t), /unavailable/);
	} finally {
		delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	}
});

test("body size, declared framing and deadline fail before storage", async (t) => {
	const { handler, storage } = fixture(t, {
		maxBodyBytes: 256,
		bodyTimeoutMs: 10,
	});
	const before = storage.transactions;
	const oversized = await handler.fetch(
		httpRequest("/v2/witness/observe", "x".repeat(257), observeIdentity),
	);
	assert.equal(oversized.status, 503);
	const mismatched = await handler.fetch(
		httpRequest("/v2/witness/observe", "{}", observeIdentity, {
			headers: { "content-length": "1" },
		}),
	);
	assert.equal(mismatched.status, 503);
	const stalled = new ReadableStream({ start() {} });
	const expired = await handler.fetch(
		httpRequest("/v2/witness/observe", stalled, observeIdentity),
	);
	assert.equal(expired.status, 503);
	assert.equal(storage.transactions, before);
});
