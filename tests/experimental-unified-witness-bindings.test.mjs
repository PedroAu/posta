import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { after, test } from "node:test";
import { dlqMediatorBindingBytes } from "../server/intake/dlq-mediator-composition.mjs";
import {
	createExperimentalSignedWitness,
	createOperationalSignedWitness,
	signedWitnessResponseBytes,
} from "../server/intake/experimental-signed-witness.mjs";
import {
	resolveExperimentalUnifiedWitnessBindings,
	resolveOperationalUnifiedWitnessBindings,
} from "../server/intake/experimental-unified-witness-bindings.mjs";
import { mediatorBindingBytes } from "../server/intake/mediator-composition-candidate.mjs";
import { createOperationalUnifiedMediatorRuntime } from "../server/intake/operational-unified-mediator-runtime.mjs";
import { createOperationalMediatorLambdaBootstrap } from "../server/intake/operational-mediator-lambda-bootstrap.mjs";
import { authorityAnchorSigningBytes } from "../server/intake/signed-authority-anchor.mjs";

const previousNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = "test";
after(() => {
	if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = previousNodeEnv;
});

const table = Object.freeze({
	account: "620444453976",
	region: "us-east-2",
	tableName: "posta-fixture",
	tableId: "01234567-89ab-cdef-0123-456789abcdef",
});
const certificateSha256 = "1".repeat(64);

function authority(storeId, keys) {
	const payload = {
		format: 1,
		installationId: "install",
		storeId,
		rootVersion: "7",
		table,
	};
	const bytes = authorityAnchorSigningBytes(payload);
	return {
		envelope: {
			payload,
			signature: sign(null, bytes, keys.privateKey).toString("base64url"),
		},
		digest: createHash("sha256").update(bytes).digest("hex"),
	};
}

function bundle(kind, keys, { generationId = "gen", epochId = "epoch" } = {}) {
	const root = authority(kind === "main" ? "main" : "dlq", keys);
	const binding =
		kind === "main"
			? {
					installationId: "install",
					storeId: "main",
					generationId,
					epochId,
					apiId: "abcde",
					certificateSha256,
					anchorDigest: root.digest,
					rootVersion: "7",
				}
			: {
					installationId: "install",
					generationId,
					epochId,
					sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
					apiId: "abcde",
					certificateSha256,
					anchorDigest: root.digest,
					rootVersion: "7",
				};
	const bytes =
		kind === "main"
			? mediatorBindingBytes(binding)
			: dlqMediatorBindingBytes(binding);
	const value = {
		envelope: root.envelope,
		binding,
		bindingSignature: sign(null, bytes, keys.privateKey).toString("base64url"),
		expectedAnchorDigest: root.digest,
		expectedBindingDigest: createHash("sha256").update(bytes).digest("hex"),
		expectedRootVersion: "7",
		publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }),
	};
	return { value, bytes: Buffer.from(JSON.stringify(value)) };
}

function identity(
	kind,
	generationId,
	epochId,
	rootVersion,
	bindingDigest,
	subjectId,
) {
	return Object.freeze({
		installationId: "install",
		generationId,
		epochId,
		subjectId,
		rootVersion,
		bindingDigest,
		table,
	});
}

function plan(
	kind,
	bindingDigest,
	{ generationId = "gen", epochId = "epoch" } = {},
) {
	const main = kind === "main";
	const previous = identity(
		kind,
		`previous-${kind}`,
		`previous-${kind}`,
		"6",
		"2".repeat(64),
		main ? "main" : "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	);
	const pending = identity(
		kind,
		generationId,
		epochId,
		"7",
		bindingDigest,
		main ? "main" : "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
	);
	const barrier = identity(
		kind,
		`barrier-${kind}`,
		`barrier-${kind}`,
		"7",
		"3".repeat(64),
		main ? "main" : "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
	);
	const binding = (value) => ({
		installationId: value.installationId,
		generationId: value.generationId,
		epochId: value.epochId,
		rootVersion: value.rootVersion,
		digest: value.bindingDigest,
		table: value.table,
		...(main ? { storeId: value.subjectId } : { sessionId: value.subjectId }),
	});
	const summary = {
		kind,
		previous: binding(previous),
		pending: binding(pending),
		barrier: binding(barrier),
	};
	const operationId = createHash("sha256")
		.update(
			Buffer.from(
				JSON.stringify(["posta/two-domain-root-transition/v1", summary]),
			),
		)
		.digest("hex");
	return Object.freeze({
		format: 1,
		operationId,
		kind,
		previous,
		pending,
		barrier,
		clean: false,
		admission: false,
		ack: false,
		send: false,
	});
}

function witness(
	planValue,
	{ state = "RESOLVED", winner = "PENDING" } = {},
	factory = createExperimentalSignedWitness,
) {
	const keys = generateKeyPairSync("ed25519");
	const witnessId = `witness-${planValue.kind}`;
	return factory({
		plan: planValue,
		publicKey: keys.publicKey,
		witnessId,
		timeoutMs: 1000,
		exchange: async (request) => {
			const selected =
				state === "PREPARED" || winner === "PENDING"
					? planValue.pending
					: planValue.barrier;
			const response = {
				format: 1,
				witnessId,
				witnessVersion: "3",
				challenge: request.challenge,
				request: request.request,
				operationId: planValue.operationId,
				kind: planValue.kind,
				state,
				winner: state === "PREPARED" ? null : winner,
				installationId: selected.installationId,
				generationId: selected.generationId,
				epochId: selected.epochId,
				subjectId: selected.subjectId,
				account: selected.table.account,
				region: selected.table.region,
				tableName: selected.table.tableName,
				tableId: selected.table.tableId,
				rootVersion: selected.rootVersion,
				bindingDigest: selected.bindingDigest,
			};
			return Object.freeze({
				response,
				signature: sign(
					null,
					signedWitnessResponseBytes(response),
					keys.privateKey,
				).toString("base64url"),
			});
		},
	});
}

function fixture(overrides = {}) {
	const admin = generateKeyPairSync("ed25519");
	const mainBundle = bundle("main", admin);
	const dlqBundle = bundle("dlq", admin, overrides.dlqIdentity);
	const mainPlan = plan("main", mainBundle.value.expectedBindingDigest);
	const dlqPlan = plan(
		"dlq",
		dlqBundle.value.expectedBindingDigest,
		overrides.dlqIdentity,
	);
	const mainWitness = witness(
		mainPlan,
		overrides.mainWitness,
		overrides.witnessFactory,
	);
	const dlqWitness = witness(
		dlqPlan,
		overrides.dlqWitness,
		overrides.witnessFactory,
	);
	return {
		options: {
			mainPlan,
			dlqPlan,
			mainWitness,
			dlqWitness,
			mainBundleBytes: mainBundle.bytes,
			dlqBundleBytes: dlqBundle.bytes,
			administrativePublicKeyPem: admin.publicKey.export({
				type: "spki",
				format: "pem",
			}),
		},
		mainWitness,
		dlqWitness,
	};
}

test("two resolved signed witnesses select and verify one common mediator generation", async () => {
	const item = fixture();
	const resolved = await resolveExperimentalUnifiedWitnessBindings(
		item.options,
	);
	assert.equal(resolved.main.identity.installationId, "install");
	assert.equal(resolved.main.binding.generationId, "gen");
	assert.equal(resolved.dlq.binding.generationId, "gen");
	assert.equal(resolved.main.envelope.payload.table.tableId, table.tableId);
	assert.equal(resolved.dlq.envelope.payload.table.tableId, table.tableId);
	assert.deepEqual(
		{
			clean: resolved.clean,
			admission: resolved.admission,
			ack: resolved.ack,
			deletePermitted: resolved.deletePermitted,
			send: resolved.send,
		},
		{
			clean: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			send: false,
		},
	);
	assert.equal(item.mainWitness.status().closed, true);
	assert.equal(item.dlqWitness.status().closed, true);
});

test("prepared witness and cross-domain generation mismatch fail closed after draining", async () => {
	for (const item of [
		fixture({ mainWitness: { state: "PREPARED", winner: null } }),
		fixture({
			dlqIdentity: { generationId: "other-generation", epochId: "epoch" },
		}),
	]) {
		await assert.rejects(
			resolveExperimentalUnifiedWitnessBindings(item.options),
			/unavailable/,
		);
		assert.equal(item.mainWitness.status().closed, true);
		assert.equal(item.dlqWitness.status().closed, true);
	}
});

test("bundle bytes remain untrusted until witness digest and administrative signature agree", async () => {
	const item = fixture();
	const tampered = JSON.parse(item.options.mainBundleBytes.toString("utf8"));
	tampered.expectedAnchorDigest = "f".repeat(64);
	await assert.rejects(
		resolveExperimentalUnifiedWitnessBindings({
			...item.options,
			mainBundleBytes: Buffer.from(JSON.stringify(tampered)),
		}),
		/unavailable/,
	);
	assert.equal(item.mainWitness.status().closed, true);
	assert.equal(item.dlqWitness.status().closed, true);
});

test("look-alike witness and production context are refused before trust resolution", async () => {
	const item = fixture();
	const fake = Object.freeze({
		observe: async () => ({}),
		closeAndWait: async () => ({}),
	});
	await assert.rejects(
		resolveExperimentalUnifiedWitnessBindings({
			...item.options,
			mainWitness: fake,
		}),
		/unavailable/,
	);
	await Promise.all([
		item.mainWitness.closeAndWait(),
		item.dlqWitness.closeAndWait(),
	]);

	const blocked = fixture();
	const previous = process.env.NODE_ENV;
	try {
		process.env.NODE_ENV = "production";
		await assert.rejects(
			resolveExperimentalUnifiedWitnessBindings(blocked.options),
			/unavailable/,
		);
	} finally {
		process.env.NODE_ENV = previous;
		await Promise.all([
			blocked.mainWitness.closeAndWait(),
			blocked.dlqWitness.closeAndWait(),
		]);
	}
});

test("operational resolver accepts only production-Lambda witness capabilities", async () => {
	const previous = process.env.NODE_ENV;
	const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
	try {
		process.env.NODE_ENV = "production";
		process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-mediator-fixture";
		const item = fixture({ witnessFactory: createOperationalSignedWitness });
		const resolved = await resolveOperationalUnifiedWitnessBindings(item.options);
		assert.equal(resolved.main.binding.generationId, "gen");
		assert.equal(resolved.dlq.binding.generationId, "gen");
		assert.equal(resolved.admission, false);
		assert.equal(item.mainWitness.status().closed, true);
		assert.equal(item.dlqWitness.status().closed, true);
		const runtime = createOperationalUnifiedMediatorRuntime({
			bindings: resolved,
			timeoutMs: 200,
		});
		const rejected = await runtime.handleWithDeadline(
			{},
			{ getRemainingTimeInMillis: () => 10000 },
		);
		assert.equal(rejected.statusCode, 403);
		assert.equal(runtime.status().closed, false);
		await runtime.closeAndWait();
		assert.equal(runtime.status().sdkDestroyed, true);
	} finally {
		process.env.NODE_ENV = previous;
		if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
		else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
	}
});

test("Lambda bootstrap resolves both signed witnesses before exposing the closed authority API", async () => {
	const previous = process.env.NODE_ENV;
	const previousLambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
	const previousFetch = globalThis.fetch;
	try {
		process.env.NODE_ENV = "production";
		process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-mediator-fixture";
		const admin = generateKeyPairSync("ed25519");
		const mainBundle = bundle("main", admin);
		const dlqBundle = bundle("dlq", admin);
		const mainPlan = plan("main", mainBundle.value.expectedBindingDigest);
		const dlqPlan = plan("dlq", dlqBundle.value.expectedBindingDigest);
		const mainWitnessKeys = generateKeyPairSync("ed25519");
		const dlqWitnessKeys = generateKeyPairSync("ed25519");
		const witnesses = {
			"main-witness.example.com": {
				plan: mainPlan,
				keys: mainWitnessKeys,
				witnessId: "witness-main",
			},
			"dlq-witness.example.com": {
				plan: dlqPlan,
				keys: dlqWitnessKeys,
				witnessId: "witness-dlq",
			},
		};
		globalThis.fetch = async (url, init) => {
			const target = new URL(url);
			const item = witnesses[target.hostname];
			assert.ok(item);
			const request = JSON.parse(init.body);
			const selected = item.plan.pending;
			const response = {
				format: 1,
				witnessId: item.witnessId,
				witnessVersion: "3",
				challenge: request.challenge,
				request: request.request,
				operationId: item.plan.operationId,
				kind: item.plan.kind,
				state: "RESOLVED",
				winner: "PENDING",
				installationId: selected.installationId,
				generationId: selected.generationId,
				epochId: selected.epochId,
				subjectId: selected.subjectId,
				account: selected.table.account,
				region: selected.table.region,
				tableName: selected.table.tableName,
				tableId: selected.table.tableId,
				rootVersion: selected.rootVersion,
				bindingDigest: selected.bindingDigest,
			};
			const body = JSON.stringify({
				response,
				signature: sign(
					null,
					signedWitnessResponseBytes(response),
					item.keys.privateKey,
				).toString("base64url"),
			});
			return new Response(body, {
				status: 200,
				headers: {
					"content-type": "application/json",
					"content-length": String(Buffer.byteLength(body)),
				},
			});
		};
		const artifacts = {
				mainPlanBytes: Buffer.from(JSON.stringify(mainPlan)),
				dlqPlanBytes: Buffer.from(JSON.stringify(dlqPlan)),
				mainBundleBytes: mainBundle.bytes,
				dlqBundleBytes: dlqBundle.bytes,
				administrativePublicKeyPem: admin.publicKey.export({
					type: "spki",
					format: "pem",
				}),
				mainWitnessPublicKeyPem: mainWitnessKeys.publicKey.export({
					type: "spki",
					format: "pem",
				}),
				dlqWitnessPublicKeyPem: dlqWitnessKeys.publicKey.export({
					type: "spki",
					format: "pem",
				}),
			};
		const environment = {
				mainWitnessEndpoint:
					"https://main-witness.example.com/v1/witness/exchange",
				mainServiceTokenClientId: `${"1".repeat(32)}.access`,
				mainServiceTokenClientSecret: "2".repeat(64),
				mainWitnessId: "witness-main",
				dlqWitnessEndpoint:
					"https://dlq-witness.example.com/v1/witness/exchange",
				dlqServiceTokenClientId: `${"3".repeat(32)}.access`,
				dlqServiceTokenClientSecret: "4".repeat(64),
				dlqWitnessId: "witness-dlq",
			};
		await assert.rejects(
			createOperationalMediatorLambdaBootstrap({
				artifacts: {
					...artifacts,
					dlqWitnessPublicKeyPem: artifacts.mainWitnessPublicKeyPem,
				},
				environment,
			}),
			/unavailable/,
		);
		const bootstrap = await createOperationalMediatorLambdaBootstrap({
			artifacts,
			environment,
		});
		const rejected = await bootstrap.handler(
			{},
			{ getRemainingTimeInMillis: () => 20000 },
		);
		assert.equal(rejected.statusCode, 403);
		assert.equal(bootstrap.status().closed, false);
		await bootstrap.closeAndWait();
		assert.equal(bootstrap.status().sdkDestroyed, true);
	} finally {
		process.env.NODE_ENV = previous;
		if (previousLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
		else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambda;
		globalThis.fetch = previousFetch;
	}
});
