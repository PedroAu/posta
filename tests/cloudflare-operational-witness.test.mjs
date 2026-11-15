import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import {
	createOperationalWitnessDurableObject,
	createOperationalWitnessRouter,
} from "../infra/cloudflare/witness/src/operational-witness-runtime.mjs";
import {
	administrativeWitnessSqliteSchema,
	administrativeWitnessSqliteTable,
	createExperimentalAdministrativeWitnessSqlite,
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
const accessKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const origin = "https://operational-witness.example.test";
const objectId = "d".repeat(64);
const witnessId = "witness-fixture";
const issuer = "https://fixture.cloudflareaccess.com";
const audience = "operational-application-audience";
const serviceTokenId = `${"e".repeat(32)}.access`;
const kid = "operational-current-key";

before(() => {
	process.env.NODE_ENV = "production";
	delete process.env.AWS_LAMBDA_FUNCTION_NAME;
});

after(() => {
	if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = previousNodeEnv;
	if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
});

class FixtureStorage {
	constructor(state) {
		this.value = serializeAdministrativeWitnessState(state);
		this.schemaRows = [
			{
				type: "table",
				name: administrativeWitnessSqliteTable,
				tbl_name: administrativeWitnessSqliteTable,
				sql: administrativeWitnessSqliteSchema,
			},
		];
		this.sql = { exec: (query, ...bindings) => this.exec(query, bindings) };
	}

	transactionSync(callback) {
		const previous = this.value;
		try {
			return callback();
		} catch (error) {
			this.value = previous;
			throw error;
		}
	}

	exec(query, bindings) {
		if (query.startsWith("SELECT type, name")) {
			return { toArray: () => this.schemaRows, rowsWritten: 0 };
		}
		if (query.startsWith("SELECT state_json")) {
			const rows =
				JSON.parse(this.value).operationId === bindings[0]
					? [{ state_json: this.value }]
					: [];
			return { toArray: () => rows, rowsWritten: 0 };
		}
		if (query.startsWith("UPDATE posta_administrative_witness_state")) {
			const [next, operationId, previous] = bindings;
			if (
				this.value !== previous ||
				JSON.parse(previous).operationId !== operationId
			) {
				return { toArray: () => [], rowsWritten: 0 };
			}
			this.value = next;
			return { toArray: () => [], rowsWritten: 1 };
		}
		throw new Error("unexpected statement");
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

function accessToken() {
	const now = Math.floor(Date.now() / 1000);
	const header = Buffer.from(
		JSON.stringify({ alg: "RS256", kid, typ: "JWT" }),
	).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({
			type: "app",
			aud: [audience],
			exp: now + 300,
			iss: issuer,
			common_name: serviceTokenId,
			iat: now - 1,
			sub: "",
		}),
	).toString("base64url");
	const unsigned = `${header}.${payload}`;
	return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), accessKeys.privateKey).toString("base64url")}`;
}

function environment(overrides = {}) {
	return {
		POSTA_WITNESS_MODE: "operational",
		POSTA_WITNESS_EXPECTED_ORIGIN: origin,
		POSTA_WITNESS_OBJECT_ID: objectId,
		POSTA_WITNESS_ID: witnessId,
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
		POSTA_ACCESS_ISSUER: issuer,
		POSTA_ACCESS_AUDIENCE: audience,
		POSTA_ACCESS_SERVICE_TOKEN_ID: serviceTokenId,
		POSTA_ACCESS_JWKS_JSON: JSON.stringify([accessJwk()]),
		...overrides,
	};
}

function exchangeRequest(body, url = `${origin}/v1/witness/exchange`) {
	return new Request(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"cf-access-jwt-assertion": accessToken(),
		},
		body,
	});
}

function operationalFixture() {
	const previous = process.env.NODE_ENV;
	process.env.NODE_ENV = "test";
	try {
		return fixtureAdministrativeWitness();
	} finally {
		process.env.NODE_ENV = previous;
	}
}

test("operational witness observes the fixed prepared object without opening Posta gates", async () => {
	const { plan, state } = operationalFixture();
	const storage = new FixtureStorage({
		...state,
		witnessVersion: "2",
		state: "PREPARED",
	});
	const env = environment();
	const durable = createOperationalWitnessDurableObject(
		{ storage, id: { name: objectId } },
		env,
	);
	assert.equal(durable.status().production, true);
	const body = JSON.stringify(requestAdministrativeWitness(plan, "observe"));
	const before = storage.value;
	const direct = await durable.fetch(exchangeRequest(body));
	assert.equal(direct.status, 200);
	assert.equal(storage.value, before);
	const resolved = [];
	env.POSTA_ADMINISTRATIVE_WITNESS = {
		getByName(name) {
			resolved.push(name);
			return { fetch: (request) => durable.fetch(request) };
		},
	};
	const router = createOperationalWitnessRouter(env);
	const response = await router.fetch(exchangeRequest(body));
	assert.equal(response.status, 200);
	assert.deepEqual(resolved, [objectId]);
	const envelope = await response.json();
	assert.equal(envelope.response.state, "PREPARED");
	assert.equal(
		verify(
			null,
			signedWitnessResponseBytes(envelope.response),
			witnessKeys.publicKey,
			Buffer.from(envelope.signature, "base64url"),
		),
		true,
	);
	assert.deepEqual(router.status(), {
		configured: true,
		production: true,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	});
	assert.equal(durable.status().administrativeRoute, false);
	assert.equal(durable.status().send, false);
});

test("operational service token cannot reserve or choose a witness winner", async () => {
	const { plan, state } = operationalFixture();
	const storage = new FixtureStorage({
		...state,
		witnessVersion: "2",
		state: "PREPARED",
	});
	const durable = createOperationalWitnessDurableObject(
		{ storage, id: { name: objectId } },
		environment(),
	);
	const before = storage.value;
	const reserve = await durable.fetch(
		exchangeRequest(
			JSON.stringify(requestAdministrativeWitness(plan, "reserve")),
		),
	);
	const resolve = await durable.fetch(
		exchangeRequest(
			JSON.stringify(
				requestAdministrativeWitness(plan, "resolve", { winner: "BARRIER" }),
			),
		),
	);
	assert.equal(reserve.status, 503);
	assert.equal(resolve.status, 503);
	assert.equal(storage.value, before);
	assert.equal(durable.status().uncertain, false);
});

test("operational router fails closed before resolving alternate or misconfigured requests", async () => {
	let resolutions = 0;
	const env = environment({
		POSTA_ADMINISTRATIVE_WITNESS: {
			getByName() {
				resolutions += 1;
				return { fetch: async () => new Response("unexpected") };
			},
		},
	});
	assert.equal(
		(
			await createOperationalWitnessRouter(env).fetch(
				exchangeRequest("{}", `${origin}/v1/witness/provision`),
			)
		).status,
		503,
	);
	assert.equal(resolutions, 0);
	const closed = createOperationalWitnessRouter(
		environment({ POSTA_WITNESS_MODE: "isolated-drill" }),
	);
	assert.deepEqual(closed.status(), {
		configured: false,
		production: true,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	});
});

test("experimental factory remains unavailable in production", () => {
	const { state } = operationalFixture();
	const storage = new FixtureStorage(state);
	assert.throws(
		() =>
			createExperimentalAdministrativeWitnessSqlite({
				storage,
				expectedWitnessId: witnessId,
				signResponse: () => "x",
			}),
		/unavailable/,
	);
});

test("operational Wrangler template contains no route or secret material", async () => {
	const source = await readFile(
		new URL(
			"../infra/cloudflare/witness/wrangler.operational.jsonc",
			import.meta.url,
		),
		"utf8",
	);
	const config = JSON.parse(source);
	assert.equal(config.main, "src/operational-index.mjs");
	assert.equal(config.workers_dev, false);
	assert.equal(config.preview_urls, false);
	assert.equal(config.routes, undefined);
	assert.deepEqual(config.vars, {
		NODE_ENV: "production",
		POSTA_WITNESS_MODE: "operational",
	});
	assert.equal(source.includes("PRIVATE_KEY"), false);
	assert.equal(source.includes("SERVICE_TOKEN"), false);
	assert.equal(source.includes("JWKS"), false);
});
