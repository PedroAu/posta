import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import {
	CreateTableCommand,
	DeleteTableCommand,
	DynamoDBClient,
	PutItemCommand,
	TransactGetItemsCommand,
	TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";
import {
	operationalAuthorityHandoverClosedSigningBytes,
	verifyOperationalAuthorityHandoverClosed,
} from "../server/intake/operational-authority-handover-closed-contract.mjs";
import {
	buildOperationalAuthorityHandoverFinalizationV2Observation,
	buildOperationalAuthorityHandoverFinalizationV2Transaction,
	inspectOperationalAuthorityHandoverFinalizationV2Observation,
	operationalAuthorityFinalizationPreconditions,
} from "../server/intake/operational-authority-handover-finalization-v2.mjs";

const keys = generateKeyPairSync("ed25519");
const h = (character) => character.repeat(64);

const base = {
	format: 1,
	protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2",
	handoverId: "11111111-1111-4111-8111-111111111111",
	installationId: "posta-rhcursos",
	storeId: "main",
	oldGenerationId: "generation-old",
	newGenerationId: "generation-new",
	oldEpochId: "epoch-old",
	newEpochId: "epoch-new",
	oldSessionId: "22222222-2222-4222-8222-222222222222",
	newSessionId: "33333333-3333-4333-8333-333333333333",
	oldRootVersion: "7",
	newRootVersion: "8",
	oldMainBindingDigest: h("1"),
	newMainBindingDigest: h("2"),
	oldDlqBindingDigest: h("3"),
	newDlqBindingDigest: h("4"),
	oldMainWitnessDigest: h("5"),
	newMainWitnessDigest: h("6"),
	oldDlqWitnessDigest: h("7"),
	newDlqWitnessDigest: h("8"),
	oldMainRootDigest: h("9"),
	newMainRootDigest: h("a"),
	oldDlqRootDigest: h("b"),
	newDlqRootDigest: h("c"),
	table: {
		account: "620444453976",
		region: "us-east-2",
		tableName: "posta-authority",
		tableId: "44444444-4444-4444-8444-444444444444",
	},
	oldHead: {
		position: "19",
		version: "41",
		commitment: h("d"),
		snapshot: h("e"),
	},
	newGenesis: {
		position: "0",
		version: "42",
		commitment: h("f"),
		snapshot: h("0"),
	},
	oldDlqHead: { form: "INITIAL", state: "READY" },
	oldGenerationRecordSha256: h("1"),
	newGenerationRecordSha256: h("2"),
	oldDlqHeadSha256: h("3"),
};

function generationRecordBytes(value, next) {
	const head = next ? value.newGenesis : value.oldHead;
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-generation/v2",
			value.installationId,
			value.storeId,
			next ? value.newGenerationId : value.oldGenerationId,
			next ? value.newEpochId : value.oldEpochId,
			next ? value.newSessionId : value.oldSessionId,
			next ? value.newRootVersion : value.oldRootVersion,
			next ? value.newMainBindingDigest : value.oldMainBindingDigest,
			next ? value.newDlqBindingDigest : value.oldDlqBindingDigest,
			next ? value.newMainWitnessDigest : value.oldMainWitnessDigest,
			next ? value.newDlqWitnessDigest : value.oldDlqWitnessDigest,
			next ? value.newMainRootDigest : value.oldMainRootDigest,
			next ? value.newDlqRootDigest : value.oldDlqRootDigest,
			head.position,
			head.version,
			head.commitment,
			head.snapshot,
		]),
		"utf8",
	);
}

function dlqHeadBytes(value) {
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-dlq-head/v2",
			value.installationId,
			value.oldDlqHead.form,
			value.oldDlqHead.state,
			...(value.oldDlqHead.form === "USED"
				? [value.oldDlqHead.reservationId, value.oldDlqHead.operationKind]
				: []),
		]),
		"utf8",
	);
}

function withDigests(value) {
	return {
		...value,
		oldGenerationRecordSha256: createHash("sha256")
			.update(generationRecordBytes(value, false))
			.digest("hex"),
		newGenerationRecordSha256: createHash("sha256")
			.update(generationRecordBytes(value, true))
			.digest("hex"),
		oldDlqHeadSha256: createHash("sha256")
			.update(dlqHeadBytes(value))
			.digest("hex"),
	};
}

function verified(value = withDigests(base)) {
	const payload = withDigests(value);
	const bytes = operationalAuthorityHandoverClosedSigningBytes(payload);
	return verifyOperationalAuthorityHandoverClosed({
		envelope: {
			payload,
			signature: sign(null, bytes, keys.privateKey).toString("base64url"),
		},
		publicKey: keys.publicKey,
		expectedDigest: createHash("sha256").update(bytes).digest("hex"),
	});
}

function finalRows(statement) {
	const p = statement.payload;
	const mainRoot = {
		pk: { S: `FRESHROOT#${p.installationId}#STORE#${p.storeId}` },
		sk: { S: "MEDIATOR_BINDING" },
		protocol: { N: "1" },
		installation_id: { S: p.installationId },
		store_id: { S: p.storeId },
		generation_id: { S: p.newGenerationId },
		epoch_id: { S: p.newEpochId },
		root_version: { N: p.newRootVersion },
		binding_digest: { S: p.newMainBindingDigest },
		phase: { S: "ACTIVE" },
	};
	const dlqRoot = {
		pk: { S: `DLQROOT#${p.installationId}` },
		sk: { S: "BINDING" },
		protocol: { N: "1" },
		installation_id: { S: p.installationId },
		generation_id: { S: p.newGenerationId },
		session_id: { S: p.newSessionId },
		root_version: { N: p.newRootVersion },
		binding_digest: { S: p.newDlqBindingDigest },
		phase: { S: "ACTIVE" },
	};
	const generation = (next) => ({
		pk: {
			S: `INSTALL#${p.installationId}#STORE#${p.storeId}`,
		},
		sk: { S: `GENV2#${next ? p.newGenerationId : p.oldGenerationId}` },
		protocol: { N: "2" },
		record_bytes: {
			S: generationRecordBytes(p, next).toString("utf8"),
		},
		record_sha256: {
			S: next
				? p.newGenerationRecordSha256
				: p.oldGenerationRecordSha256,
		},
	});
	const receiptBytes = Buffer.from(
		JSON.stringify([
			"posta/operational-authority-handover-receipt/v2",
			statement.payload,
			statement.signature,
			statement.signerDigest,
		]),
		"utf8",
	);
	const receipt = {
		pk: { S: `HANDOVER#${p.handoverId}` },
		sk: { S: "RECEIPT" },
		protocol: { N: "2" },
		record_bytes: { S: receiptBytes.toString("utf8") },
		record_sha256: {
			S: createHash("sha256").update(receiptBytes).digest("hex"),
		},
		declaration_digest: { S: statement.digest },
		old_dlq_head_sha256: { S: p.oldDlqHeadSha256 },
		old_generation_record_sha256: { S: p.oldGenerationRecordSha256 },
		new_generation_record_sha256: { S: p.newGenerationRecordSha256 },
	};
	const journal = {
		pk: { S: `INSTALL#${p.installationId}#STORE#${p.storeId}` },
		sk: { S: "STATE" },
		protocol: { N: "1" },
		installation_id: { S: p.installationId },
		store_id: { S: p.storeId },
		generation_id: { S: p.newGenerationId },
		epoch_id: { S: p.newEpochId },
		version: { N: p.newGenesis.version },
		position: { N: p.newGenesis.position },
		commitment: { S: p.newGenesis.commitment },
		state: { S: "CONFIRMED" },
	};
	const queue = {
		pk: { S: `DLQ#${p.installationId}` },
		sk: { S: "LATEST_OPERATION" },
		protocol: { N: "4" },
		installation_id: { S: p.installationId },
		state: { S: "READY" },
	};
	const rows = [mainRoot, generation(false), generation(true), receipt, journal, dlqRoot, queue, undefined, undefined];
	if (p.oldDlqHead.form === "USED") {
		rows.push({
			pk: { S: `DLQ#${p.installationId}` },
			sk: { S: `OP#${p.oldDlqHead.reservationId}` },
			protocol: { N: "4" },
			installation_id: { S: p.installationId },
			reservation_id: { S: p.oldDlqHead.reservationId },
			operation_kind: { S: p.oldDlqHead.operationKind },
			state: { S: "ACKNOWLEDGED" },
		});
	}
	return rows;
}

function response(rows) {
	return {
		$metadata: { httpStatusCode: 200 },
		Responses: rows.map((Item) => ({ Item })),
	};
}

function preFinalizationRows(statement) {
	const rows = structuredClone(finalRows(statement));
	rows[0].phase = { S: "HANDOVER" };
	rows[4].state = { S: "HANDOVER" };
	rows[5].phase = { S: "HANDOVER" };
	rows[6].state = { S: "HANDOVER" };
	if (statement.payload.oldDlqHead.form === "USED") {
		rows[6].reservation_id = {
			S: statement.payload.oldDlqHead.reservationId,
		};
		rows[6].operation_kind = {
			S: statement.payload.oldDlqHead.operationKind,
		};
	}
	return rows;
}

async function runLocalFinalization(endpoint, statement) {
	const tableName = statement.payload.table.tableName;
	const client = new DynamoDBClient({
		endpoint,
		region: "us-east-2",
		credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" },
		maxAttempts: 1,
	});
	let created = false;
	try {
		await client.send(
			new CreateTableCommand({
				TableName: tableName,
				BillingMode: "PAY_PER_REQUEST",
				AttributeDefinitions: [
					{ AttributeName: "pk", AttributeType: "S" },
					{ AttributeName: "sk", AttributeType: "S" },
				],
				KeySchema: [
					{ AttributeName: "pk", KeyType: "HASH" },
					{ AttributeName: "sk", KeyType: "RANGE" },
				],
			}),
		);
		created = true;
		for (const Item of preFinalizationRows(statement))
			if (Item)
				await client.send(new PutItemCommand({ TableName: tableName, Item }));
		await client.send(
			new TransactWriteItemsCommand(
				buildOperationalAuthorityHandoverFinalizationV2Transaction(statement),
			),
		);
		const observed = await client.send(
			new TransactGetItemsCommand(
				buildOperationalAuthorityHandoverFinalizationV2Observation(statement),
			),
		);
		assert.equal(
			inspectOperationalAuthorityHandoverFinalizationV2Observation(
				statement,
				observed,
			).status,
			"FINALIZATION_RECORDED",
		);
	} finally {
		if (created) await client.send(new DeleteTableCommand({ TableName: tableName }));
		client.destroy();
	}
}

test("builds one exact administrative finalization transaction without readiness gates", () => {
	const statement = verified();
	const transaction =
		buildOperationalAuthorityHandoverFinalizationV2Transaction(statement);
	assert.equal(transaction.TransactItems.length, 9);
	assert.equal(
		new Set(
			transaction.TransactItems.map((entry) => {
				const operation = entry.Update ?? entry.ConditionCheck;
				return `${operation.Key.pk.S}\0${operation.Key.sk.S}`;
			}),
		).size,
		9,
	);
	assert.match(
		transaction.TransactItems[0].Update.ConditionExpression,
		/#phase = :phase/,
	);
	assert.equal(
		transaction.TransactItems[0].Update.ExpressionAttributeValues[":active"].S,
		"ACTIVE",
	);
	assert.equal(
		transaction.TransactItems[4].Update.ExpressionAttributeValues[":confirmed"].S,
		"CONFIRMED",
	);
	assert.match(
		transaction.TransactItems[6].Update.UpdateExpression,
		/SET #state = :ready/,
	);
	assert.deepEqual(
		operationalAuthorityFinalizationPreconditions.length,
		5,
	);
	for (const field of [
		"authorityCurrent",
		"recoveryValidated",
		"productionReady",
		"send",
	])
		assert.equal(statement[field], false, field);
});

test("accepts only the exact post-finalization observation and keeps gates closed", () => {
	const statement = verified();
	const observation =
		buildOperationalAuthorityHandoverFinalizationV2Observation(statement);
	assert.equal(observation.TransactItems.length, 9);
	const parsed = inspectOperationalAuthorityHandoverFinalizationV2Observation(
		statement,
		response(finalRows(statement)),
	);
	assert.equal(parsed.status, "FINALIZATION_RECORDED");
	assert.equal(parsed.finalized, true);
	assert.equal(parsed.authorityCurrent, false);
	assert.equal(parsed.productionReady, false);
	assert.equal(parsed.send, false);

	const altered = finalRows(statement);
	altered[0].phase = { S: "CLOSED" };
	assert.equal(
		inspectOperationalAuthorityHandoverFinalizationV2Observation(
			statement,
			response(altered),
		).status,
		"DIVERGED",
	);
	const missingReceipt = finalRows(statement);
	missingReceipt[3] = undefined;
	assert.equal(
		inspectOperationalAuthorityHandoverFinalizationV2Observation(
			statement,
			response(missingReceipt),
		).status,
		"UNCERTAIN",
	);
	const sparse = response(finalRows(statement));
	delete sparse.Responses[3];
	assert.equal(
		inspectOperationalAuthorityHandoverFinalizationV2Observation(
			statement,
			sparse,
		).status,
		"UNCERTAIN",
	);
});

test("finalizes a used DLQ head only after its acknowledged operation is present", () => {
	const statement = verified({
		...base,
		oldDlqHead: {
			form: "USED",
			state: "READY",
			reservationId: "55555555-5555-4555-8555-555555555555",
			operationKind: "read",
		},
	});
	const transaction =
		buildOperationalAuthorityHandoverFinalizationV2Transaction(statement);
	assert.equal(transaction.TransactItems.length, 10);
	const queue = transaction.TransactItems[6].Update;
	assert.match(queue.UpdateExpression, /REMOVE reservation_id, operation_kind/);
	assert.match(queue.ConditionExpression, /reservation_id = :reservation/);
	assert.match(queue.ConditionExpression, /operation_kind = :kind/);
	assert.equal(
		inspectOperationalAuthorityHandoverFinalizationV2Observation(
			statement,
			response(finalRows(statement)),
		).status,
		"FINALIZATION_RECORDED",
	);
});

test(
	"DynamoDB Local executes the finalization atomically and the exact observation parses",
	{ skip: process.env.POSTA_DYNAMODB_LOCAL_ENDPOINT ? false : "requires POSTA_DYNAMODB_LOCAL_ENDPOINT" },
	async () => {
		const endpoint = process.env.POSTA_DYNAMODB_LOCAL_ENDPOINT;
		if (!/^http:\/\/(?:dynamo|127\.0\.0\.1|localhost):[0-9]{2,5}$/.test(endpoint))
			throw new Error("unsafe DynamoDB Local endpoint");
		await runLocalFinalization(
			endpoint,
			verified({
				...base,
				table: { ...base.table, tableName: `posta_finalization_${Date.now()}` },
			}),
		);
	},
);

test(
	"DynamoDB Local executes USED finalization and removes the reservation fields",
	{ skip: process.env.POSTA_DYNAMODB_LOCAL_ENDPOINT ? false : "requires POSTA_DYNAMODB_LOCAL_ENDPOINT" },
	async () => {
		const endpoint = process.env.POSTA_DYNAMODB_LOCAL_ENDPOINT;
		if (!/^http:\/\/(?:dynamo|127\.0\.0\.1|localhost):[0-9]{2,5}$/.test(endpoint))
			throw new Error("unsafe DynamoDB Local endpoint");
		await runLocalFinalization(
			endpoint,
			verified({
				...base,
				oldDlqHead: {
					form: "USED",
					state: "READY",
					reservationId: "99999999-9999-4999-8999-999999999999",
					operationKind: "read",
				},
				table: { ...base.table, tableName: `posta_finalization_used_${Date.now()}` },
			}),
		);
	},
);

test(
	"DynamoDB Local rejects unsafe DLQ preconditions without partially activating roots",
	{ skip: process.env.POSTA_DYNAMODB_LOCAL_ENDPOINT ? false : "requires POSTA_DYNAMODB_LOCAL_ENDPOINT" },
	async () => {
		const endpoint = process.env.POSTA_DYNAMODB_LOCAL_ENDPOINT;
		if (!/^http:\/\/(?:dynamo|127\.0\.0\.1|localhost):[0-9]{2,5}$/.test(endpoint))
			throw new Error("unsafe DynamoDB Local endpoint");
		const scenarios = [
			{
				name: "initial-extra-reservation-fields",
				mutate(rows) {
					rows[6].reservation_id = { S: "66666666-6666-4666-8666-666666666666" };
					rows[6].operation_kind = { S: "read" };
				},
			},
			{
				name: "used-missing-acknowledged-operation",
				value: {
					oldDlqHead: {
						form: "USED",
						state: "READY",
						reservationId: "77777777-7777-4777-8777-777777777777",
						operationKind: "read",
					},
				},
				mutate(rows) {
					rows.pop();
				},
			},
			{
				name: "active-session-owner",
				mutate(rows, statement) {
					rows.push({
						pk: { S: `DLQ#${statement.payload.installationId}` },
						sk: { S: "SESSION_OWNER" },
						protocol: { N: "1" },
						installation_id: { S: statement.payload.installationId },
						session_id: { S: statement.payload.newSessionId },
					});
				},
			},
			{
				name: "active-read-reservation",
				mutate(rows, statement) {
					rows.push({
						pk: { S: `DLQ#${statement.payload.installationId}` },
						sk: { S: "READ_RESERVATION" },
						protocol: { N: "4" },
						installation_id: { S: statement.payload.installationId },
						reservation_id: { S: "88888888-8888-4888-8888-888888888888" },
						operation_kind: { S: "read" },
					});
				},
			},
		];
		for (const [index, scenario] of scenarios.entries()) {
			const tableName = `posta_finalization_negative_${Date.now()}_${index}`;
			const statement = verified({
				...base,
				...scenario.value,
				table: { ...base.table, tableName },
			});
			const client = new DynamoDBClient({
				endpoint,
				region: "us-east-2",
				credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" },
				maxAttempts: 1,
			});
			let created = false;
			try {
				await client.send(
					new CreateTableCommand({
						TableName: tableName,
						BillingMode: "PAY_PER_REQUEST",
						AttributeDefinitions: [
							{ AttributeName: "pk", AttributeType: "S" },
							{ AttributeName: "sk", AttributeType: "S" },
						],
						KeySchema: [
							{ AttributeName: "pk", KeyType: "HASH" },
							{ AttributeName: "sk", KeyType: "RANGE" },
						],
					}),
				);
				created = true;
				const rows = preFinalizationRows(statement);
				scenario.mutate(rows, statement);
				for (const Item of rows)
					if (Item)
						await client.send(new PutItemCommand({ TableName: tableName, Item }));
				await assert.rejects(
					client.send(
						new TransactWriteItemsCommand(
							buildOperationalAuthorityHandoverFinalizationV2Transaction(
								statement,
							),
						),
					),
					(error) => error?.name === "TransactionCanceledException",
					`${scenario.name} must reject`,
				);
				const observed = await client.send(
					new TransactGetItemsCommand({
						TransactItems: [
							{
								pk: { S: `FRESHROOT#${statement.payload.installationId}#STORE#${statement.payload.storeId}` },
								sk: { S: "MEDIATOR_BINDING" },
							},
							{ pk: { S: `DLQROOT#${statement.payload.installationId}` }, sk: { S: "BINDING" } },
							{ pk: { S: `INSTALL#${statement.payload.installationId}#STORE#${statement.payload.storeId}` }, sk: { S: "STATE" } },
							{ pk: { S: `DLQ#${statement.payload.installationId}` }, sk: { S: "LATEST_OPERATION" } },
						].map((Key) => ({
							Get: {
								TableName: tableName,
								Key,
							},
						})),
					}),
				);
				assert.equal(observed.Responses[0].Item.phase.S, "HANDOVER");
				assert.equal(observed.Responses[1].Item.phase.S, "HANDOVER");
				assert.equal(observed.Responses[2].Item.state.S, "HANDOVER");
				assert.equal(observed.Responses[3].Item.state.S, "HANDOVER");
			} finally {
				if (created) await client.send(new DeleteTableCommand({ TableName: tableName }));
				client.destroy();
			}
		}
	},
);
