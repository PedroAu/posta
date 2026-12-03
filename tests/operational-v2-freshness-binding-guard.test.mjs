import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
	TransactGetItemsCommand,
	TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";
import { operationalAuthorityGenerationRecordBytes } from "../server/intake/operational-authority-handover-closed-contract.mjs";
import { createOperationalV2FreshnessBindingGuard } from "../server/intake/operational-v2-freshness-binding-guard.mjs";
import {
	buildFreshnessHeadObservation,
	buildFreshnessReservation,
} from "../server/intake/freshness-dynamo-protocol.mjs";
import {
	createOperationalV2AuthorityFixture,
	operationalV2AuthorityFixtureIdentity as identity,
} from "./helpers/operational-v2-authority-fixture.mjs";

const h = (character) => character.repeat(64);
const previousEnvironment = Object.freeze({
	NODE_ENV: process.env.NODE_ENV,
	AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME,
});

before(() => {
	process.env.NODE_ENV = "production";
	process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-v2-guard-fixture";
});

after(() => {
	for (const [name, value] of Object.entries(previousEnvironment)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

function request(verifiedHandover) {
	return {
		table: identity.table.tableName,
		installationId: identity.installationId,
		storeId: identity.storeId,
		generationId: identity.generationId,
		epochId: identity.epochId,
		operationId: "operation-v2",
		operationType: "nonce",
		expectedVersion: verifiedHandover.payload.newGenesis.version,
		previousPosition: verifiedHandover.payload.newGenesis.position,
		previousCommitment: verifiedHandover.payload.newGenesis.commitment,
	};
}

function dynamoFixture(fixture) {
	const statePk = `INSTALL#${identity.installationId}#STORE#${identity.storeId}`;
	const rootPk = `FRESHROOT#${identity.installationId}#STORE#${identity.storeId}`;
	const keyOf = (item) => `${item.pk.S}\0${item.sk.S}`;
	const items = new Map();
	const put = (item) => items.set(keyOf(item), structuredClone(item));
	put({
		pk: { S: statePk },
		sk: { S: "STATE" },
		protocol: { N: "1" },
		installation_id: { S: identity.installationId },
		store_id: { S: identity.storeId },
		generation_id: { S: identity.generationId },
		epoch_id: { S: identity.epochId },
		version: { N: fixture.verifiedHandover.payload.newGenesis.version },
		position: { N: fixture.verifiedHandover.payload.newGenesis.position },
		commitment: { S: fixture.verifiedHandover.payload.newGenesis.commitment },
		state: { S: "CONFIRMED" },
	});
	put({
		pk: { S: rootPk },
		sk: { S: "MEDIATOR_BINDING" },
		protocol: { N: "1" },
		installation_id: { S: identity.installationId },
		store_id: { S: identity.storeId },
		generation_id: { S: identity.generationId },
		epoch_id: { S: identity.epochId },
		root_version: { N: identity.rootVersion },
		binding_digest: { S: fixture.main.expectedBindingDigest },
		phase: { S: "ACTIVE" },
	});
	put({
		pk: { S: statePk },
		sk: { S: `GENV2#${identity.generationId}` },
		protocol: { N: "2" },
		record_bytes: {
			S: operationalAuthorityGenerationRecordBytes(
				fixture.verifiedHandover.payload,
				true,
			).toString("utf8"),
		},
		record_sha256: {
			S: fixture.verifiedHandover.payload.newGenerationRecordSha256,
		},
	});
	return {
		set: put,
		delete: (key) => items.delete(key),
		read: (key) => structuredClone(items.get(key)),
		async send(command) {
			if (command instanceof TransactGetItemsCommand)
				return {
					$metadata: { httpStatusCode: 200 },
					Responses: command.input.TransactItems.map(({ Get }) => {
						const item = items.get(keyOf(Get.Key));
						return item ? { Item: structuredClone(item) } : {};
					}),
				};
			assert.ok(command instanceof TransactWriteItemsCommand);
			const copy = new Map(
				[...items].map(([key, value]) => [key, structuredClone(value)]),
			);
			for (const action of command.input.TransactItems) {
				const operation = action.Update || action.Put || action.ConditionCheck;
				const key = operation.Key || operation.Item;
				const itemKey = keyOf(key);
				const original = copy.get(itemKey);
				const name = (value) =>
					operation.ExpressionAttributeNames?.[value] ?? value;
				for (const condition of operation.ConditionExpression.split(" AND ")) {
					const absent = /^attribute_not_exists\((\w+)\)$/.exec(condition);
					if (absent) {
						if (original && Object.hasOwn(original, absent[1]))
							throw new Error("conditional failure");
						continue;
					}
					const equal = /^([#\w]+) = (:\w+)$/.exec(condition);
					assert.ok(equal, condition);
					if (
						!original ||
						JSON.stringify(original[name(equal[1])]) !==
							JSON.stringify(operation.ExpressionAttributeValues[equal[2]])
					)
						throw new Error("conditional failure");
				}
				if (action.Put) copy.set(itemKey, structuredClone(operation.Item));
				if (action.Update) {
					const target = structuredClone(original);
					const [assignments, removed] = operation.UpdateExpression.replace(
						/^SET /,
						"",
					).split(" REMOVE ");
					for (const assignment of assignments.split(", ")) {
						const [field, value] = assignment.split(" = ");
						target[name(field)] = structuredClone(
							operation.ExpressionAttributeValues[value],
						);
					}
					if (removed) delete target[name(removed)];
					copy.set(itemKey, target);
				}
			}
			items.clear();
			for (const [key, value] of copy) items.set(key, value);
			return { $metadata: { httpStatusCode: 200 } };
		},
	};
}

async function guardedFixture(options) {
	const fixture = await createOperationalV2AuthorityFixture(options);
	return {
		...fixture,
		guard: createOperationalV2FreshnessBindingGuard({
			bindings: fixture.bindings,
			verifiedHandover: fixture.verifiedHandover,
		}),
	};
}

test("V2 conditions reservation and observation on ACTIVE root plus exact GENV2", async () => {
	const fixture = await guardedFixture();
	const client = dynamoFixture(fixture);
	const input = request(fixture.verifiedHandover);
	const write = fixture.guard.wrap(
		new TransactWriteItemsCommand(buildFreshnessReservation(input)),
	);
	assert.equal(write.command.input.TransactItems.length, 4);
	assert.equal(
		write.command.input.TransactItems[2].ConditionCheck.Key.sk.S,
		"MEDIATOR_BINDING",
	);
	assert.equal(
		write.command.input.TransactItems[3].ConditionCheck.Key.sk.S,
		`GENV2#${identity.generationId}`,
	);
	assert.equal(
		write.command.input.TransactItems[3].ConditionCheck
			.ExpressionAttributeValues[":digest"].S,
		fixture.verifiedHandover.payload.newGenerationRecordSha256,
	);
	await client.send(write.command);
	assert.deepEqual(write.unwrap({ $metadata: { httpStatusCode: 200 } }), {
		$metadata: { httpStatusCode: 200 },
	});
	const read = fixture.guard.wrap(
		new TransactGetItemsCommand(buildFreshnessHeadObservation(input)),
	);
	assert.equal(read.command.input.TransactItems.length, 3);
	const observed = read.unwrap(await client.send(read.command));
	assert.equal(observed.Responses.length, 1);
	assert.equal(observed.Responses[0].Item.state.S, "PREPARED");
	assert.deepEqual(Object.keys(fixture.guard), ["wrap"]);
});

test("root digest conflict, retirement and wrong generation fail before mutation", async () => {
	for (const mutate of [
		(item) => ({ ...item, binding_digest: { S: h("0") } }),
		(item) => ({ ...item, phase: { S: "RETIRED" } }),
		(item) => ({ ...item, generation_id: { S: "generation-other" } }),
	]) {
		const fixture = await guardedFixture();
		const client = dynamoFixture(fixture);
		const rootKey = `FRESHROOT#${identity.installationId}#STORE#main\0MEDIATOR_BINDING`;
		client.set(mutate(client.read(rootKey)));
		const write = fixture.guard.wrap(
			new TransactWriteItemsCommand(
				buildFreshnessReservation(request(fixture.verifiedHandover)),
			),
		);
		await assert.rejects(client.send(write.command), /conditional failure/);
		assert.equal(
			client.read(`INSTALL#${identity.installationId}#STORE#main\0STATE`).state
				.S,
			"CONFIRMED",
		);
	}
});

test("altered or missing GENV2 blocks writes and is rejected on reads", async () => {
	for (const mutate of [
		(item) => ({ ...item, record_sha256: { S: h("0") } }),
		(item) => ({ ...item, record_bytes: { S: `${item.record_bytes.S} ` } }),
		() => undefined,
	]) {
		const fixture = await guardedFixture();
		const client = dynamoFixture(fixture);
		const key = `INSTALL#${identity.installationId}#STORE#main\0GENV2#${identity.generationId}`;
		const changed = mutate(client.read(key));
		if (changed) client.set(changed);
		else client.delete(key);
		const input = request(fixture.verifiedHandover);
		const write = fixture.guard.wrap(
			new TransactWriteItemsCommand(buildFreshnessReservation(input)),
		);
		await assert.rejects(client.send(write.command), /conditional failure/);
		const read = fixture.guard.wrap(
			new TransactGetItemsCommand(buildFreshnessHeadObservation(input)),
		);
		const response = await client.send(read.command);
		assert.throws(() => read.unwrap(response), /unavailable/);
	}
});

test("wrapped command cannot mutate pins used by a later operation", async () => {
	const fixture = await guardedFixture();
	const input = request(fixture.verifiedHandover);
	const first = fixture.guard.wrap(
		new TransactWriteItemsCommand(buildFreshnessReservation(input)),
	);
	assert.equal(Object.isFrozen(first.command.input), true);
	assert.equal(Object.isFrozen(first.command.input.TransactItems[2]), true);
	assert.equal(Object.isFrozen(first.command.input.TransactItems[3]), true);
	assert.throws(() => {
		first.command.input.TransactItems[2].ConditionCheck.ExpressionAttributeValues[
			":digest"
		].S = h("0");
	}, TypeError);
	assert.throws(() => {
		first.command.input.TransactItems[3].ConditionCheck.ExpressionAttributeValues[
			":bytes"
		].S = "changed";
	}, TypeError);
	const second = fixture.guard.wrap(
		new TransactWriteItemsCommand(buildFreshnessReservation(input)),
	);
	assert.equal(
		second.command.input.TransactItems[2].ConditionCheck
			.ExpressionAttributeValues[":digest"].S,
		fixture.main.expectedBindingDigest,
	);
	assert.equal(
		second.command.input.TransactItems[3].ConditionCheck
			.ExpressionAttributeValues[":digest"].S,
		fixture.verifiedHandover.payload.newGenerationRecordSha256,
	);
});

test("plain lookalikes and a verified handover for another generation are refused", async () => {
	const fixture = await createOperationalV2AuthorityFixture();
	assert.throws(
		() =>
			createOperationalV2FreshnessBindingGuard({
				bindings: { ...fixture.bindings },
				verifiedHandover: {},
			}),
		/unavailable/,
	);
	const other = await createOperationalV2AuthorityFixture({
		handoverOverrides: { newGenerationId: "generation-other" },
	});
	assert.throws(
		() =>
			createOperationalV2FreshnessBindingGuard({
				bindings: other.bindings,
				verifiedHandover: other.verifiedHandover,
			}),
		/unavailable/,
	);
	for (const handoverOverrides of [
		{ newMainWitnessDigest: h("0") },
		{ newDlqWitnessDigest: h("0") },
	]) {
		const altered = await createOperationalV2AuthorityFixture({
			handoverOverrides,
		});
		assert.throws(
			() =>
				createOperationalV2FreshnessBindingGuard({
					bindings: altered.bindings,
					verifiedHandover: altered.verifiedHandover,
				}),
			/unavailable/,
		);
	}
});

test('ongoing finalization allows only the exact signed six-key read without widening generic commands', async()=>{
 const fixture=await createOperationalV2AuthorityFixture();
 const {buildOperationalAuthorityCurrentGenerationV2Observation}=await import('../server/intake/operational-authority-handover-finalization-v2.mjs');
 const {mainCheckpointHistoricalFinalizationRowsFixture}=await import('./helpers/main-checkpoint-migration-fixture.mjs');
 const guard=createOperationalV2FreshnessBindingGuard({bindings:fixture.bindings,verifiedHandover:fixture.verifiedHandover});
 const input=buildOperationalAuthorityCurrentGenerationV2Observation(fixture.verifiedHandover);
 const wrapped=guard.wrap(new TransactGetItemsCommand(input));
 assert.equal(wrapped.command.input.TransactItems.length,6);
 const historical=mainCheckpointHistoricalFinalizationRowsFixture(fixture.verifiedHandover);
 const response={$metadata:{httpStatusCode:200},Responses:[4,1,3,5,0,2].map(index=>({Item:historical[index]}))};
 assert.equal(wrapped.unwrap(response),response);
 for(const change of [
  q=>{q.TransactItems[0].Get.Key.sk.S='OTHER';},
  q=>{q.TransactItems[3].Get.Key.pk.S='DLQROOT#other';},
  q=>{q.TransactItems[0].Get.TableName='another-table';},
  q=>{q.TransactItems[0].Get.ProjectionExpression='pk';},
  q=>{q.ReturnConsumedCapacity='TOTAL';},
  q=>{q.TransactItems.pop();},
  q=>{q.TransactItems.reverse();},
 ]){
  const altered=structuredClone(input);change(altered);
  assert.throws(()=>guard.wrap(new TransactGetItemsCommand(altered)));
 }
 for(const index of [1,2,3,4,5]){
  const altered=structuredClone(response);altered.Responses[index]={};
  assert.throws(()=>wrapped.unwrap(altered));
 }
 const prior=process.env.AWS_LAMBDA_FUNCTION_NAME;
 delete process.env.AWS_LAMBDA_FUNCTION_NAME;
 try{assert.throws(()=>guard.wrap(new TransactGetItemsCommand(input)));assert.throws(()=>wrapped.unwrap(response));}
 finally{process.env.AWS_LAMBDA_FUNCTION_NAME=prior;}
});
