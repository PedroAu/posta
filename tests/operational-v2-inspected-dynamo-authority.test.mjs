import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
	DescribeTableCommand,
	TransactGetItemsCommand,
	TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";
import { createOperationalV2InspectedDynamoAuthority } from "../server/intake/inspected-dynamo-authority.mjs";
import { singleAttemptRetryStrategy } from "../server/intake/single-attempt-retry.mjs";
import {
	createOperationalV2AuthorityFixture,
	operationalV2AuthorityFixtureIdentity,
} from "./helpers/operational-v2-authority-fixture.mjs";

const previousNodeEnv = process.env.NODE_ENV;
const previousLambdaName = process.env.AWS_LAMBDA_FUNCTION_NAME;
process.env.NODE_ENV = "production";
process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-v2-authority-fixture";

const hash = (character) => character.repeat(64);

function description() {
	const { table } = operationalV2AuthorityFixtureIdentity;
	return {
		$metadata: { httpStatusCode: 200 },
		Table: {
			TableName: table.tableName,
			TableId: table.tableId,
			TableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`,
			TableStatus: "ACTIVE",
			DeletionProtectionEnabled: true,
			KeySchema: [
				{ AttributeName: "pk", KeyType: "HASH" },
				{ AttributeName: "sk", KeyType: "RANGE" },
			],
			AttributeDefinitions: [
				{ AttributeName: "pk", AttributeType: "S" },
				{ AttributeName: "sk", AttributeType: "S" },
			],
		},
	};
}

function makeClient(fixture, options = {}) {
	const identity = fixture.identity;
	const main = fixture.bindings.main;
	const stateKey = {
		pk: { S: `INSTALL#${identity.installationId}#STORE#main` },
		sk: { S: "STATE" },
	};
	const rootKey = {
		pk: { S: `FRESHROOT#${identity.installationId}#STORE#main` },
		sk: { S: "MEDIATOR_BINDING" },
	};
	const generationKey = {
		pk: { S: `INSTALL#${identity.installationId}#STORE#main` },
		sk: { S: `GENV2#${identity.generationId}` },
	};
	const recordBytes = JSON.stringify([
		"posta/operational-authority-generation/v2",
		fixture.verifiedHandover.payload.installationId,
		fixture.verifiedHandover.payload.storeId,
		fixture.verifiedHandover.payload.newGenerationId,
		fixture.verifiedHandover.payload.newEpochId,
		fixture.verifiedHandover.payload.newSessionId,
		fixture.verifiedHandover.payload.newRootVersion,
		fixture.verifiedHandover.payload.newMainBindingDigest,
		fixture.verifiedHandover.payload.newDlqBindingDigest,
		fixture.verifiedHandover.payload.newMainWitnessDigest,
		fixture.verifiedHandover.payload.newDlqWitnessDigest,
		fixture.verifiedHandover.payload.newMainRootDigest,
		fixture.verifiedHandover.payload.newDlqRootDigest,
		fixture.verifiedHandover.payload.newGenesis.position,
		fixture.verifiedHandover.payload.newGenesis.version,
		fixture.verifiedHandover.payload.newGenesis.commitment,
		fixture.verifiedHandover.payload.newGenesis.snapshot,
	]);
	const generationItem = {
		...generationKey,
		protocol: { N: "2" },
		record_bytes: { S: recordBytes },
		record_sha256: {
			S: cryptoHash(recordBytes),
		},
	};
	const rootItem = {
		...rootKey,
		protocol: { N: "1" },
		installation_id: { S: identity.installationId },
		store_id: { S: "main" },
		generation_id: { S: main.identity.generationId },
		epoch_id: { S: main.identity.epochId },
		root_version: { N: main.expectedRootVersion },
		binding_digest: { S: main.expectedBindingDigest },
		phase: { S: "ACTIVE" },
	};
	let state = {
		...stateKey,
		protocol: { N: "1" },
		installation_id: { S: identity.installationId },
		store_id: { S: "main" },
		generation_id: { S: main.identity.generationId },
		epoch_id: { S: main.identity.epochId },
		version: { N: fixture.verifiedHandover.payload.newGenesis.version },
		position: { N: fixture.verifiedHandover.payload.newGenesis.position },
		commitment: { S: fixture.verifiedHandover.payload.newGenesis.commitment },
		state: { S: "CONFIRMED" },
	};
	let ledger;
	const calls = [];
	const client = {
		config: {
			retryStrategy: async () =>
				options.retryStrategy ?? singleAttemptRetryStrategy,
		},
		async send(command) {
			calls.push(command);
			if (command instanceof DescribeTableCommand) {
				return options.badTable
					? {
							...description(),
							Table: {
								...description().Table,
								TableId: hash("0").slice(0, 36),
							},
						}
					: description();
			}
			if (command instanceof TransactGetItemsCommand) {
				const responses = command.input.TransactItems.map(({ Get }) => {
					const sk = Get.Key.sk.S;
					if (sk === "STATE") return { Item: structuredClone(state) };
					if (sk.startsWith("OP#"))
						return ledger ? { Item: structuredClone(ledger) } : {};
					if (sk === "MEDIATOR_BINDING")
						return options.missingRoot
							? {}
							: { Item: structuredClone(rootItem) };
					if (sk.startsWith("GENV2#"))
						return options.missingGeneration
							? {}
							: { Item: structuredClone(generationItem) };
					return {};
				});
				return { $metadata: { httpStatusCode: 200 }, Responses: responses };
			}
			assert.ok(command instanceof TransactWriteItemsCommand);
			const checks = command.input.TransactItems.filter(
				(item) => item.ConditionCheck,
			);
			if (
				checks.length !== 2 ||
				options.missingRoot ||
				options.missingGeneration
			)
				throw new Error("conditional failure");
			const put = command.input.TransactItems.find((item) => item.Put)?.Put;
			for (const action of command.input.TransactItems.filter(
				(item) => item.Update,
			)) {
				const update = action.Update;
				const values = update.ExpressionAttributeValues;
				if (update.Key.sk.S === "STATE") {
					const stateToken = /#state = :(confirmed|cancelling|prepared)/.exec(
						update.UpdateExpression,
					)?.[1];
					state = {
						...state,
						state: stateToken ? values[`:${stateToken}`] : state.state,
						version: values[":next"] ?? state.version,
						position: values[":position"] ?? state.position,
						commitment: values[":commitment"] ?? state.commitment,
					};
					if (update.UpdateExpression.includes("REMOVE operation_id"))
						delete state.operation_id;
					else if (values[":operation"])
						state.operation_id = values[":operation"];
				} else {
					ledger = {
						...ledger,
						state:
							values[":confirmed"] ?? values[":cancelling"] ?? ledger?.state,
						position: values[":position"] ?? ledger?.position,
						commitment: values[":commitment"] ?? ledger?.commitment,
					};
				}
			}
			if (put) ledger = structuredClone(put.Item);
			if (options.loseWriteResponse) throw new Error("simulated lost response");
			return { $metadata: { httpStatusCode: 200 } };
		},
	};
	return { client, calls, state: () => state, ledger: () => ledger };
}

function cryptoHash(value) {
	return createHash("sha256").update(value).digest("hex");
}

async function openAuthority(
	fixture,
	client,
	assertDispatchAllowed = () => true,
) {
	return createOperationalV2InspectedDynamoAuthority({
		client,
		bindings: fixture.bindings,
		verifiedHandover: fixture.verifiedHandover,
		timeoutMs: 500,
		assertDispatchAllowed,
	});
}

function operation(fixture) {
	return {
		operationId: "op-v2",
		operationType: "nonce",
		expectedVersion: fixture.verifiedHandover.payload.newGenesis.version,
		previousCommitment: fixture.verifiedHandover.payload.newGenesis.commitment,
		previousPosition: fixture.verifiedHandover.payload.newGenesis.position,
	};
}

test.after(() => {
	if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = previousNodeEnv;
	if (previousLambdaName === undefined)
		delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambdaName;
});

test("V2 backend performs real guarded CAS and re-observation", async () => {
	const fixture = await createOperationalV2AuthorityFixture();
	const simulated = makeClient(fixture);
	const authority = await openAuthority(fixture, simulated.client);
	try {
		assert.deepEqual(await authority.reserve(operation(fixture)), {
			transport: "RESPONSE_RECEIVED",
			remoteState: "UNCERTAIN",
			clean: false,
			admission: false,
			ack: false,
		});
		assert.equal(simulated.state().state.S, "PREPARED");
		assert.equal(simulated.ledger().state.S, "PREPARED");
		const initialWrites = simulated.calls.filter(
			(call) => call instanceof TransactWriteItemsCommand,
		);
		assert.equal(initialWrites.length, 1);
		assert.equal(
			initialWrites[0].input.TransactItems.filter((item) => item.ConditionCheck)
				.length,
			2,
		);
		assert.deepEqual(await authority.observe(operation(fixture)), {
			transport: "RESPONSE_RECEIVED",
			remoteState: "PREPARED",
			clean: false,
			admission: false,
			ack: false,
		});
		const confirmation = {
			...operation(fixture),
			position: "1",
			nextCommitment: hash("5"),
		};
		assert.deepEqual(await authority.confirm(confirmation), {
			transport: "RESPONSE_RECEIVED",
			remoteState: "UNCERTAIN",
			clean: false,
			admission: false,
			ack: false,
		});
		assert.equal(simulated.state().state.S, "CONFIRMED");
		assert.equal(simulated.state().version.N, "44");
		assert.equal(simulated.state().position.N, "1");
		assert.equal(simulated.ledger().state.S, "CONFIRMED");
		assert.deepEqual(await authority.observe(confirmation), {
			transport: "RESPONSE_RECEIVED",
			remoteState: "CONFIRMED",
			clean: false,
			admission: false,
			ack: false,
		});
		const reads = simulated.calls.filter(
			(call) => call instanceof TransactGetItemsCommand,
		);
		assert.ok(reads.length >= 1);
		assert.ok(reads.every((call) => call.input.TransactItems.length >= 4));
		const writes = simulated.calls.filter(
			(call) => call instanceof TransactWriteItemsCommand,
		);
		assert.equal(writes.length, 2);
		assert.ok(
			writes.every(
				(call) =>
					call.input.TransactItems.filter((item) => item.ConditionCheck)
						.length === 2,
			),
		);
	} finally {
		await authority.closeAndWait();
	}
});

for (const missing of ["missingRoot", "missingGeneration"]) {
	test(`V2 CAS fails closed when ${missing} is absent`, async () => {
		const fixture = await createOperationalV2AuthorityFixture();
		const simulated = makeClient(fixture, { [missing]: true });
		const authority = await openAuthority(fixture, simulated.client);
		try {
			assert.equal(
				(await authority.reserve(operation(fixture))).transport,
				"UNKNOWN",
			);
			assert.equal(simulated.ledger(), undefined);
			assert.equal(authority.status().uncertain, true);
		} finally {
			await authority.closeAndWait();
		}
	});
}

test("V2 rechecks the dispatch guard before starting the CAS", async () => {
	const fixture = await createOperationalV2AuthorityFixture();
	const simulated = makeClient(fixture);
	let checks = 0;
	const authority = await openAuthority(
		fixture,
		simulated.client,
		() => ++checks <= 2,
	);
	try {
		assert.equal(
			(await authority.reserve(operation(fixture))).transport,
			"UNKNOWN",
		);
		assert.equal(
			simulated.calls.filter(
				(call) => call instanceof TransactWriteItemsCommand,
			).length,
			0,
		);
		assert.equal(authority.status().uncertain, true);
	} finally {
		await authority.closeAndWait();
	}
});

test("V2 preserves uncertainty after a committed CAS loses its response", async () => {
	const fixture = await createOperationalV2AuthorityFixture();
	const simulated = makeClient(fixture, { loseWriteResponse: true });
	const authority = await openAuthority(fixture, simulated.client);
	try {
		assert.equal(
			(await authority.reserve(operation(fixture))).transport,
			"UNKNOWN",
		);
		assert.equal(simulated.state().state.S, "PREPARED");
		assert.ok(simulated.ledger());
		assert.equal(authority.status().uncertain, true);
		await assert.rejects(authority.reserve(operation(fixture)), /unavailable/);
		assert.equal(
			simulated.calls.filter(
				(call) => call instanceof TransactWriteItemsCommand,
			).length,
			1,
		);
	} finally {
		await authority.closeAndWait();
	}
});

test("V2 rejects unbranded capabilities and handover identity mismatch", async () => {
	const fixture = await createOperationalV2AuthorityFixture();
	const simulated = makeClient(fixture);
	assert.throws(
		() =>
			createOperationalV2InspectedDynamoAuthority({
				client: simulated.client,
				bindings: { ...fixture.bindings },
				verifiedHandover: fixture.verifiedHandover,
				timeoutMs: 500,
				assertDispatchAllowed: () => true,
			}),
		/unavailable/,
	);
	assert.throws(
		() =>
			createOperationalV2InspectedDynamoAuthority({
				client: simulated.client,
				bindings: fixture.bindings,
				verifiedHandover: { ...fixture.verifiedHandover },
				timeoutMs: 500,
				assertDispatchAllowed: () => true,
			}),
		/unavailable/,
	);
	const mismatched = await createOperationalV2AuthorityFixture({
		handoverOverrides: { newMainBindingDigest: hash("0") },
	});
	assert.throws(
		() =>
			createOperationalV2InspectedDynamoAuthority({
				client: simulated.client,
				bindings: mismatched.bindings,
				verifiedHandover: mismatched.verifiedHandover,
				timeoutMs: 500,
				assertDispatchAllowed: () => true,
			}),
		/unavailable/,
	);
	const witnessMismatch = await createOperationalV2AuthorityFixture({
		handoverOverrides: {
			newMainWitnessDigest: hash("0"),
			newDlqWitnessDigest: hash("1"),
		},
	});
	assert.throws(
		() =>
			createOperationalV2InspectedDynamoAuthority({
				client: simulated.client,
				bindings: witnessMismatch.bindings,
				verifiedHandover: witnessMismatch.verifiedHandover,
				timeoutMs: 500,
				assertDispatchAllowed: () => true,
			}),
		/unavailable/,
	);
});

test("V2 rejects retry drift and environment loss without dispatch", async () => {
	const fixture = await createOperationalV2AuthorityFixture();
	const retry = makeClient(fixture, { retryStrategy: {} });
	const retryAuthority = await openAuthority(fixture, retry.client);
	assert.equal(
		(await retryAuthority.reserve(operation(fixture))).transport,
		"UNKNOWN",
	);
	assert.equal(retry.calls.length, 0);
	await retryAuthority.closeAndWait();

	const environment = makeClient(fixture);
	const authority = await openAuthority(fixture, environment.client);
	const before = process.env.NODE_ENV;
	try {
		process.env.NODE_ENV = "test";
		assert.equal(
			(await authority.reserve(operation(fixture))).transport,
			"UNKNOWN",
		);
		assert.equal(environment.calls.length, 0);
		assert.equal(authority.status().uncertain, true);
	} finally {
		process.env.NODE_ENV = before;
		await authority.closeAndWait();
	}
});
