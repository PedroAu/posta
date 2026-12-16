import { mainCheckpointHistoricalFinalizationRowsFixture } from './main-checkpoint-migration-fixture.mjs';
// Synthetic Dynamo state used only behind the real mTLS mediator protocol.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	DescribeTableCommand,
	TransactGetItemsCommand,
	TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";
import { operationalAuthorityGenerationRecordBytes } from "../../server/intake/operational-authority-handover-closed-contract.mjs";
import { deriveOperationalV2AuthorityIdentity } from "../../server/intake/operational-v2-authority-protocol.mjs";
import { singleAttemptRetryStrategy } from "../../server/intake/single-attempt-retry.mjs";

export function createOperationalV2FixtureState(fixture, { restore, persist } = {}) {
	const identity = deriveOperationalV2AuthorityIdentity(fixture);
	const main = fixture.bindings.main;
	const genesis = fixture.verifiedHandover.payload.newGenesis;
	const state = {
		pk: { S: `INSTALL#${identity.installationId}#STORE#main` },
		sk: { S: "STATE" },
		protocol: { N: "1" },
		installation_id: { S: identity.installationId },
		store_id: { S: "main" },
		generation_id: { S: main.identity.generationId },
		epoch_id: { S: main.identity.epochId },
		version: { N: genesis.version },
		position: { N: genesis.position },
		commitment: { S: genesis.commitment },
		state: { S: "CONFIRMED" },
	};
	const root = {
		pk: { S: `FRESHROOT#${identity.installationId}#STORE#main` },
		sk: { S: "MEDIATOR_BINDING" },
		protocol: { N: "1" },
		installation_id: { S: identity.installationId },
		store_id: { S: "main" },
		generation_id: { S: main.identity.generationId },
		epoch_id: { S: main.identity.epochId },
		root_version: { N: main.expectedRootVersion },
		binding_digest: { S: main.expectedBindingDigest },
		phase: { S: "ACTIVE" },
	};
	const recordBytes = operationalAuthorityGenerationRecordBytes(
		fixture.verifiedHandover.payload,
		true,
	).toString("utf8");
	const generation = {
		pk: { S: `INSTALL#${identity.installationId}#STORE#main` },
		sk: { S: `GENV2#${identity.generationId}` },
		protocol: { N: "2" },
		record_bytes: { S: recordBytes },
		record_sha256: {
			S: createHash("sha256").update(recordBytes).digest("hex"),
		},
	};
	let ledger;
	const key = (item) => JSON.stringify([item.pk.S, item.sk.S]);
	// The initial fixture contains overlapping publication and current rows.
	// Reopening must never merge the original genesis into a persisted table.
	const items = restore ? restore() : [
		...mainCheckpointHistoricalFinalizationRowsFixture(fixture.verifiedHandover).filter(Boolean), state, root, generation,
	];
	assert.ok(Array.isArray(items));
	let records = new Map(items.map(item => [key(item), structuredClone(item)]));
	if (restore) {
		assert.equal(records.size, items.length);
		const current = records.get(key(state));
		assert.ok(current);
		assert.deepEqual(records.get(key(root)), root);
		assert.deepEqual(records.get(key(generation)), generation);
		for (const field of Object.keys(state)) delete state[field];
		Object.assign(state, structuredClone(current));
		ledger = items.findLast(item => item.pk.S === state.pk.S && item.sk.S.startsWith("OP#"));
	} else persist?.([...records.values()]);
	const client = {
		config: { retryStrategy: async () => singleAttemptRetryStrategy },
		async send(command) {
			if (command instanceof DescribeTableCommand)
				return {
					$metadata: { httpStatusCode: 200 },
					Table: {
						TableName: fixture.identity.table.tableName,
						TableId: fixture.identity.table.tableId,
						TableArn: `arn:aws:dynamodb:${fixture.identity.table.region}:${fixture.identity.table.account}:table/${fixture.identity.table.tableName}`,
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
			if (command instanceof TransactGetItemsCommand)
				return {
					$metadata: { httpStatusCode: 200 },
					Responses: command.input.TransactItems.map(({ Get }) => {
						const item = records.get(key(Get.Key));
						return item ? { Item: structuredClone(item) } : {};
					}),
				};
			assert.ok(command instanceof TransactWriteItemsCommand);
			assert.equal(
				command.input.TransactItems.filter((item) => item.ConditionCheck)
					.length,
				2,
			);
			// Interpret the exact candidate condition expressions atomically. A
			// permissive mock could falsely accept a restored, stale main head.
			const next = structuredClone(records);
			let updatedLedger = ledger;
			for (const action of command.input.TransactItems) {
				const op = action.Update ?? action.Put ?? action.ConditionCheck;
				const itemKey = key(op.Key ?? op.Item);
				const original = next.get(itemKey);
				const attr = (name) => op.ExpressionAttributeNames?.[name] ?? name;
				for (const condition of op.ConditionExpression.split(" AND ")) {
					const absent = /^attribute_not_exists\(([#\w]+)\)$/.exec(condition);
					if (absent) {
						if (original && Object.hasOwn(original, attr(absent[1])))
							throw new Error("conditional failure");
						continue;
					}
					const match = /^([#\w]+) = (:\w+)$/.exec(condition);
					assert.ok(match, condition);
					if (
						!original ||
						JSON.stringify(original[attr(match[1])]) !==
							JSON.stringify(op.ExpressionAttributeValues[match[2]])
					)
						throw new Error("conditional failure");
				}
				if (action.Put) {
					next.set(itemKey, structuredClone(op.Item));
					updatedLedger = next.get(itemKey);
				} else if (action.Update) {
					const target = structuredClone(original);
					const [sets, removes] = op.UpdateExpression.replace(
						/^SET /,
						"",
					).split(" REMOVE ");
					for (const assignment of sets.split(", ")) {
						const [name, value] = assignment.split(" = ");
						assert.ok(Object.hasOwn(op.ExpressionAttributeValues, value));
						target[attr(name)] = structuredClone(
							op.ExpressionAttributeValues[value],
						);
					}
					if (removes)
						for (const name of removes.split(", ")) delete target[attr(name)];
					next.set(itemKey, target);
					if (op.Key.sk.S.startsWith("OP#")) updatedLedger = target;
				}
			}
			// Publish the complete state and ledger before acknowledging the CAS.
			persist?.([...next.values()]);
			const nextState = next.get(key(state));
			for (const field of Object.keys(state)) delete state[field];
			Object.assign(state, structuredClone(nextState));
			records = next;
			ledger = updatedLedger;
			return { $metadata: { httpStatusCode: 200 } };
		},
	};
	return { client, state, ledger: () => ledger };
}
