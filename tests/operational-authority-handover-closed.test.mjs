import {observeMainCheckpointAdministrativeAuthorityFixture as observeAdmin,administrativeAuthorityTransaction} from '../scripts/main-checkpoint-administrative-authority.mjs';
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	CreateTableCommand,
	DeleteTableCommand,
	DynamoDBClient,
	PutItemCommand,
	TransactGetItemsCommand,
	TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";
import { buildDlqReservationBegin } from "../server/intake/dlq-reservation-protocol.mjs";
import {
	captureOperationalAuthorityHandoverClosed,
	operationalAuthorityHandoverClosedSigningBytes,
	verifyOperationalAuthorityHandoverClosed,
} from "../server/intake/operational-authority-handover-closed-contract.mjs";
import {
	buildOperationalAuthorityHandoverClosedObservation,
	buildOperationalAuthorityHandoverClosedTransaction,
 buildOperationalAuthorityPredecessorCloseTransaction,
 inspectOperationalAuthorityPredecessorActiveObservation,
 inspectOperationalAuthorityHandoverPredecessorObservation,
	buildOperationalAuthorityHandoverReceiptObservation,
	inspectOperationalAuthorityHandoverClosedObservation,
	recoverOperationalAuthorityHandoverClosedFromReceipt,
} from "../server/intake/operational-authority-handover-closed-transaction.mjs";

const keys = generateKeyPairSync("ed25519");
const h = (character) => character.repeat(64);
const payloadBase = {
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
	table: Object.freeze({
		account: "620444453976",
		region: "us-east-2",
		tableName: "posta-authority",
		tableId: "44444444-4444-4444-8444-444444444444",
	}),
	oldHead: Object.freeze({
		position: "19",
		version: "41",
		commitment: h("d"),
		snapshot: h("e"),
	}),
	newGenesis: Object.freeze({
		position: "0",
		version: "42",
		commitment: h("f"),
		snapshot: h("0"),
	}),
	oldDlqHead: Object.freeze({ form: "INITIAL", state: "READY" }),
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

function withDerivedDigests(value) {
	return Object.freeze({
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
	});
}

const payload = withDerivedDigests(payloadBase);

function signed(value = payload) {
	const bytes = operationalAuthorityHandoverClosedSigningBytes(value);
	return {
		envelope: {
			payload: value,
			signature: sign(null, bytes, keys.privateKey).toString("base64url"),
		},
		publicKey: keys.publicKey,
		expectedDigest: createHash("sha256").update(bytes).digest("hex"),
	};
}

function verified() {
	return verifyOperationalAuthorityHandoverClosed(signed());
}

const persistedSigned = signed();
const persistedEnvelopeBytes = Buffer.from(
	JSON.stringify(persistedSigned.envelope),
	"utf8",
);

function reloadedPersistedSigned() {
	return {
		envelope: JSON.parse(persistedEnvelopeBytes.toString("utf8")),
		publicKey: persistedSigned.publicKey,
		expectedDigest: persistedSigned.expectedDigest,
	};
}

function operationKey(item) {
	const operation = item.Update ?? item.Put ?? item.ConditionCheck;
	const key = operation.Key ?? { pk: operation.Item.pk, sk: operation.Item.sk };
	return `${key.pk.S}\u0000${key.sk.S}`;
}

function materialize(transaction, p = payload) {
	const root = (prefix, sk, main) => ({
		pk: { S: prefix },
		sk: { S: sk },
		protocol: { N: "1" },
		installation_id: { S: p.installationId },
		...(main ? { store_id: { S: p.storeId } } : {}),
		generation_id: { S: p.newGenerationId },
		...(main
			? { epoch_id: { S: p.newEpochId } }
			: { session_id: { S: p.newSessionId } }),
		root_version: { N: p.newRootVersion },
		binding_digest: {
			S: main ? p.newMainBindingDigest : p.newDlqBindingDigest,
		},
		phase: { S: "HANDOVER" },
	});
	return transaction.TransactItems.map((item, index) => {
		if (index === 0)
			return root(
				`FRESHROOT#${p.installationId}#STORE#${p.storeId}`,
				"MEDIATOR_BINDING",
				true,
			);
		if (index === 7)
			return root(`DLQROOT#${p.installationId}`, "BINDING", false);
		if (index === 14)
			return {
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
				state: { S: "HANDOVER" },
			};
		if (index === 17)
			return {
				pk: { S: `DLQ#${p.installationId}` },
				sk: { S: "LATEST_OPERATION" },
				protocol: { N: "4" },
				installation_id: { S: p.installationId },
				state: { S: "HANDOVER" },
				...(p.oldDlqHead.form === "USED"
					? {
							reservation_id: { S: p.oldDlqHead.reservationId },
							operation_kind: { S: p.oldDlqHead.operationKind },
						}
					: {}),
			};
		if (index === 18 || index === 19) return undefined;
		if (index === 20 && p.oldDlqHead.form === "USED")
			return {
				pk: { S: `DLQ#${p.installationId}` },
				sk: { S: `OP#${p.oldDlqHead.reservationId}` },
				protocol: { N: "4" },
				installation_id: { S: p.installationId },
				reservation_id: { S: p.oldDlqHead.reservationId },
				operation_kind: { S: p.oldDlqHead.operationKind },
				state: { S: "ACKNOWLEDGED" },
			};
		if (item.Put) return item.Put.Item;
		const key = item.ConditionCheck.Key;
		if (index === 15)
			return {
				...key,
				protocol: { N: "2" },
				record_bytes: { S: generationRecordBytes(p, false).toString("utf8") },
				record_sha256: { S: p.oldGenerationRecordSha256 },
			};
		const main = index < 7;
		return {
			...key,
			protocol: { N: "1" },
			installation_id: { S: p.installationId },
			...(main ? { store_id: { S: p.storeId } } : {}),
			generation_id: { S: p.oldGenerationId },
			...(main
				? { epoch_id: { S: p.oldEpochId } }
				: { session_id: { S: p.oldSessionId } }),
			root_version: { N: p.oldRootVersion },
			binding_digest: {
				S: main ? p.oldMainBindingDigest : p.oldDlqBindingDigest,
			},
		};
	});
}

const itemKey = (item) => `${item.pk.S}\u0000${item.sk.S}`;
const sameAttribute = (left, right) =>
	JSON.stringify(left) === JSON.stringify(right);

function conditionMatches(item, operation) {
	for (const clause of operation.ConditionExpression.split(" AND ")) {
		const absent = /^attribute_not_exists\(([^)]+)\)$/.exec(clause);
		if (absent) {
			const field =
				operation.ExpressionAttributeNames?.[absent[1]] ?? absent[1];
			if (item && Object.hasOwn(item, field)) return false;
			continue;
		}
		const equality = /^(#[A-Za-z0-9]+|[A-Za-z0-9_]+) = (:[A-Za-z0-9]+)$/.exec(
			clause,
		);
		if (!equality) throw new Error(`unsupported condition: ${clause}`);
		const field =
			operation.ExpressionAttributeNames?.[equality[1]] ?? equality[1];
		if (
			!item ||
			!sameAttribute(
				item[field],
				operation.ExpressionAttributeValues?.[equality[2]],
			)
		)
			return false;
	}
	return true;
}

class AtomicDynamoFixture {
	constructor(items) {
		this.items = new Map(
			items.map((item) => [itemKey(item), structuredClone(item)]),
		);
	}

	snapshot() {
		return [...this.items.entries()]
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => [key, structuredClone(item)]);
	}

	apply(transaction) {
		const original = this.items;
		for (const action of transaction.TransactItems) {
			const operation = action.Update ?? action.Put ?? action.ConditionCheck;
			const key = operation.Key ?? operation.Item;
			if (!conditionMatches(original.get(itemKey(key)), operation))
				throw new Error("conditional transaction rejected");
		}
		const next = new Map(
			[...original].map(([key, item]) => [key, structuredClone(item)]),
		);
		for (const action of transaction.TransactItems) {
			if (action.ConditionCheck) continue;
			if (action.Put) {
				next.set(itemKey(action.Put.Item), structuredClone(action.Put.Item));
				continue;
			}
			const operation = action.Update;
			const current = structuredClone(next.get(itemKey(operation.Key)));
			for (const assignment of operation.UpdateExpression.slice(4).split(
				", ",
			)) {
				const match = /^(#[A-Za-z0-9]+|[A-Za-z0-9_]+) = (:[A-Za-z0-9]+)$/.exec(
					assignment,
				);
				if (!match) throw new Error(`unsupported update: ${assignment}`);
				const field =
					operation.ExpressionAttributeNames?.[match[1]] ?? match[1];
				current[field] = structuredClone(
					operation.ExpressionAttributeValues[match[2]],
				);
			}
			next.set(itemKey(operation.Key), current);
		}
		this.items = next;
	}

	observe(request) {
		return {
			$metadata: { httpStatusCode: 200 },
			Responses: request.TransactItems.map(({ Get }) => {
				const Item = this.items.get(itemKey(Get.Key));
				return Item ? { Item: structuredClone(Item) } : {};
			}),
		};
	}
}

function initialOperationalItems(p = payload) {
	const mainPk = `FRESHROOT#${p.installationId}#STORE#${p.storeId}`;
	const dlqPk = `DLQROOT#${p.installationId}`;
	const journalPk = `INSTALL#${p.installationId}#STORE#${p.storeId}`;
	const identity = (main) => ({
		protocol: { N: "1" },
		installation_id: { S: p.installationId },
		...(main ? { store_id: { S: p.storeId } } : {}),
		generation_id: { S: p.oldGenerationId },
		...(main
			? { epoch_id: { S: p.oldEpochId } }
			: { session_id: { S: p.oldSessionId } }),
		root_version: { N: p.oldRootVersion },
		binding_digest: {
			S: main ? p.oldMainBindingDigest : p.oldDlqBindingDigest,
		},
	});
	const record = (pk, sk, main) => ({
		pk: { S: pk },
		sk: { S: sk },
		...identity(main),
	});
	return [
		{ ...record(mainPk, "MEDIATOR_BINDING", true), phase: { S: "CLOSED" } },
		record(mainPk, `GEN#${p.oldGenerationId}`, true),
		record(mainPk, `EPOCH#${p.oldEpochId}`, true),
		record(mainPk, `VERSION#${p.oldRootVersion}`, true),
		{ ...record(dlqPk, "BINDING", false), phase: { S: "CLOSED" } },
		record(dlqPk, `GEN#${p.oldGenerationId}`, false),
		record(dlqPk, `SESSION#${p.oldSessionId}`, false),
		record(dlqPk, `VERSION#${p.oldRootVersion}`, false),
		{
			pk: { S: journalPk },
			sk: { S: "STATE" },
			protocol: { N: "1" },
			installation_id: { S: p.installationId },
			store_id: { S: p.storeId },
			generation_id: { S: p.oldGenerationId },
			epoch_id: { S: p.oldEpochId },
			version: { N: p.oldHead.version },
			position: { N: p.oldHead.position },
			commitment: { S: p.oldHead.commitment },
			state: { S: "CONFIRMED" },
		},
		{
			pk: { S: journalPk },
			sk: { S: `GENV2#${p.oldGenerationId}` },
			protocol: { N: "2" },
			record_bytes: { S: generationRecordBytes(p, false).toString("utf8") },
			record_sha256: { S: p.oldGenerationRecordSha256 },
		},
		{
			pk: { S: `DLQ#${p.installationId}` },
			sk: { S: "LATEST_OPERATION" },
			protocol: { N: "4" },
			installation_id: { S: p.installationId },
			state: { S: "READY" },
			...(p.oldDlqHead.form === "USED"
				? {
						reservation_id: { S: p.oldDlqHead.reservationId },
						operation_kind: { S: p.oldDlqHead.operationKind },
					}
				: {}),
		},
		...(p.oldDlqHead.form === "USED"
			? [
					{
						pk: { S: `DLQ#${p.installationId}` },
						sk: { S: `OP#${p.oldDlqHead.reservationId}` },
						protocol: { N: "4" },
						installation_id: { S: p.installationId },
						reservation_id: { S: p.oldDlqHead.reservationId },
						operation_kind: { S: p.oldDlqHead.operationKind },
						state: { S: "ACKNOWLEDGED" },
					},
				]
			: []),
	];
}

test("signed handover contract is exact, monotonic and closed", () => {
	const result = verified();
	assert.deepEqual(captureOperationalAuthorityHandoverClosed(payload), payload);
	assert.equal(result.payload.protocol, payload.protocol);
	for (const field of [
		"physicalTableBound",
		"authorityCurrent",
		"authorityHeadVerified",
		"recoveryValidated",
		"production",
		"clean",
		"admission",
		"ack",
		"deletePermitted",
		"retryPermitted",
		"send",
		"productionReady",
	])
		assert.equal(result[field], false, field);
});

test("contract rejects changed identity, digests, signature, extras and accessors", () => {
	for (const mutation of [
		{ protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V1" },
		{ newGenerationId: payload.oldGenerationId },
		{ newEpochId: payload.oldEpochId },
		{ newSessionId: payload.oldSessionId },
		{ newRootVersion: "9" },
		{ newMainWitnessDigest: h("z") },
		{ oldDlqHeadSha256: h("0") },
		{ newGenesis: { ...payload.newGenesis, position: "1" } },
		{ newGenesis: { ...payload.newGenesis, version: "43" } },
		{ table: { ...payload.table, tableId: "not-a-table-id" } },
		{ extra: true },
	])
		assert.throws(
			() =>
				captureOperationalAuthorityHandoverClosed({ ...payload, ...mutation }),
			/unavailable/,
		);
	const changed = {
		...signed(),
		expectedDigest: h("0"),
	};
	assert.throws(
		() => verifyOperationalAuthorityHandoverClosed(changed),
		/unavailable/,
	);
	const accessor = { ...payload };
	Object.defineProperty(accessor, "storeId", { get: () => "main" });
	assert.throws(
		() => captureOperationalAuthorityHandoverClosed(accessor),
		/unavailable/,
	);
	assert.throws(
		() => captureOperationalAuthorityHandoverClosed(new Proxy(payload, {})),
		/unavailable/,
	);
	const nestedAccessor = { ...payload };
	let reads = 0;
	nestedAccessor.oldDlqHead = {};
	Object.defineProperty(nestedAccessor.oldDlqHead, "form", {
		get() {
			reads += 1;
			return "INITIAL";
		},
	});
	Object.defineProperty(nestedAccessor.oldDlqHead, "state", {
		value: "READY",
		enumerable: true,
	});
	assert.throws(
		() => captureOperationalAuthorityHandoverClosed(nestedAccessor),
		/unavailable/,
	);
	assert.equal(reads, 0);
});

test("used READY head and acknowledged operation are signed and observed coherently", () => {
	const usedPayload = withDerivedDigests({
		...payloadBase,
		oldDlqHead: Object.freeze({
			form: "USED",
			state: "READY",
			reservationId: "77777777-7777-4777-8777-777777777777",
			operationKind: "read",
		}),
	});
	const statement = verifyOperationalAuthorityHandoverClosed(
		signed(usedPayload),
	);
	const close = buildOperationalAuthorityPredecessorCloseTransaction(statement);
 const active = initialOperationalItems(usedPayload);for(const row of active)if(row.phase)row.phase.S='ACTIVE';
 const closing=new AtomicDynamoFixture(active);closing.apply(close);
 assert.equal(close.TransactItems.length,22);
 assert.equal(inspectOperationalAuthorityHandoverPredecessorObservation(statement,closing.observe(buildOperationalAuthorityHandoverClosedObservation(statement))).observed,'PREDECESSOR_CLOSED');
 const unacknowledged=new AtomicDynamoFixture(active);
 unacknowledged.items.get(`DLQ#${usedPayload.installationId}\u0000OP#${usedPayload.oldDlqHead.reservationId}`).state.S='RESERVED';
 assert.throws(()=>unacknowledged.apply(close),/conditional/);
	const transaction =
		buildOperationalAuthorityHandoverClosedTransaction(statement);
	assert.equal(transaction.TransactItems.length, 22);
	assert.equal(
		transaction.TransactItems[17].Update.Key.sk.S,
		"LATEST_OPERATION",
	);
	assert.equal(
		transaction.TransactItems[20].ConditionCheck.Key.sk.S,
		`OP#${usedPayload.oldDlqHead.reservationId}`,
	);
	const fixture = new AtomicDynamoFixture(initialOperationalItems(usedPayload));
	fixture.apply(transaction);
	const observed = inspectOperationalAuthorityHandoverClosedObservation(
		statement,
		fixture.observe(
			buildOperationalAuthorityHandoverClosedObservation(statement),
		),
	);
	assert.equal(observed.status, "HANDOVER_RECORDED");
	assert.equal(observed.send, false);
});

test("one transaction atomically closes both roots and journal in HANDOVER", () => {
	const transaction = buildOperationalAuthorityHandoverClosedTransaction(
		verified(),
	);
	assert.equal(transaction.TransactItems.length, 21);
	assert.equal(new Set(transaction.TransactItems.map(operationKey)).size, 21);
	const json = JSON.stringify(transaction);
	assert.doesNotMatch(
		json,
		/"Delete"|"ACTIVE"|SendEmail|ReceiveMessage|DeleteMessage|SQLite/,
	);
	assert.equal((json.match(/HANDOVER/g) ?? []).length >= 3, true);
	assert.equal((json.match(/attribute_not_exists\(pk\)/g) ?? []).length, 10);
	assert.equal((json.match(/:phase/g) ?? []).length >= 4, true);
	assert.match(json, /CONFIRMED/);
	assert.equal(
		buildOperationalAuthorityHandoverClosedObservation(verified()).TransactItems
			.length,
		21,
	);
	assert.equal(Object.isFrozen(transaction), true);
	assert.equal(Object.isFrozen(transaction.TransactItems), true);
	assert.equal(Object.isFrozen(transaction.TransactItems[0].Update), true);
	assert.throws(() => {
		transaction.TransactItems[0].Update.TableName = "tampered";
	}, TypeError);
});

test("atomic fixture fences old mutations, queue activity and reused receipts without partial writes", () => {
	const statement = verified();
	const transaction =
		buildOperationalAuthorityHandoverClosedTransaction(statement);
	const observation =
		buildOperationalAuthorityHandoverClosedObservation(statement);
	const successful = new AtomicDynamoFixture(initialOperationalItems());
	successful.apply(transaction);
	assert.equal(
		inspectOperationalAuthorityHandoverClosedObservation(
			statement,
			successful.observe(observation),
		).status,
		"HANDOVER_RECORDED",
	);

	const oldRoot = structuredClone(transaction.TransactItems[0].Update);
	delete oldRoot.UpdateExpression;
	for (const name of Object.keys(oldRoot.ExpressionAttributeNames))
		if (name.startsWith("#n")) delete oldRoot.ExpressionAttributeNames[name];
	for (const token of Object.keys(oldRoot.ExpressionAttributeValues))
		if (token.startsWith(":n") || token === ":handover")
			delete oldRoot.ExpressionAttributeValues[token];
	const oldState = structuredClone(transaction.TransactItems[14].Update);
	oldState.UpdateExpression =
		"SET #state = :prepared, operation_id = :operation";
	for (const token of [
		":newGeneration",
		":newEpoch",
		":newVersion",
		":newPosition",
		":newCommitment",
		":handover",
	])
		delete oldState.ExpressionAttributeValues[token];
	oldState.ExpressionAttributeValues[":prepared"] = { S: "PREPARED" };
	oldState.ExpressionAttributeValues[":operation"] = {
		S: "legacy-operation",
	};
	const oldMutation = {
		TransactItems: [{ ConditionCheck: oldRoot }, { Update: oldState }],
	};
	const afterHandover = successful.snapshot();
	assert.throws(
		() => successful.apply(oldMutation),
		/conditional transaction rejected/,
	);
	assert.deepEqual(successful.snapshot(), afterHandover);

	const oldWinner = new AtomicDynamoFixture(initialOperationalItems());
	oldWinner.apply(oldMutation);
	const afterOldMutation = oldWinner.snapshot();
	assert.throws(
		() => oldWinner.apply(transaction),
		/conditional transaction rejected/,
	);
	assert.deepEqual(oldWinner.snapshot(), afterOldMutation);

	const scenarios = [
		(items) => {
			const head = items.find((item) => item.sk.S === "LATEST_OPERATION");
			head.state = { S: "PREPARED" };
			head.reservation_id = {
				S: "55555555-5555-4555-8555-555555555555",
			};
			head.operation_kind = { S: "read" };
		},
		(items) =>
			items.push({
				pk: { S: `DLQ#${payload.installationId}` },
				sk: { S: "SESSION_OWNER" },
				protocol: { N: "1" },
				installation_id: { S: payload.installationId },
				session_id: { S: payload.oldSessionId },
			}),
		(items) =>
			items.push({
				pk: { S: `DLQ#${payload.installationId}` },
				sk: { S: "READ_RESERVATION" },
				protocol: { N: "4" },
				installation_id: { S: payload.installationId },
				reservation_id: {
					S: "66666666-6666-4666-8666-666666666666",
				},
				operation_kind: { S: "read" },
			}),
		(items) =>
			items.push(structuredClone(transaction.TransactItems[20].Put.Item)),
		(items) => {
			const index = items.findIndex(
				(item) =>
					item.sk.S === `GENV2#${payload.oldGenerationId}` &&
					item.pk.S.startsWith("INSTALL#"),
			);
			items.splice(index, 1, {
				pk: { S: `INSTALL#${payload.installationId}#STORE#${payload.storeId}` },
				sk: { S: `GEN#${payload.oldGenerationId}` },
				generation_id: { S: payload.oldGenerationId },
				binding_digest: { S: payload.oldMainBindingDigest },
			});
		},
		(items) => {
			const generation = items.find(
				(item) => item.sk.S === `GENV2#${payload.oldGenerationId}`,
			);
			generation.record_bytes = { S: `${generation.record_bytes.S} ` };
		},
		(items) => {
			const generation = items.find(
				(item) => item.sk.S === `GENV2#${payload.oldGenerationId}`,
			);
			generation.record_sha256 = { S: h("0") };
		},
	];
	for (const arrange of scenarios) {
		const items = initialOperationalItems();
		arrange(items);
		const fixture = new AtomicDynamoFixture(items);
		const before = fixture.snapshot();
		assert.throws(
			() => fixture.apply(transaction),
			/conditional transaction rejected/,
		);
		assert.deepEqual(fixture.snapshot(), before);
	}
	const inertExtraItems = initialOperationalItems();
	const oldGeneration = inertExtraItems.find(
		(item) => item.sk.S === `GENV2#${payload.oldGenerationId}`,
	);
	oldGeneration.audit_note = { S: "explicitly-inert-top-level-extra" };
	const inertExtra = new AtomicDynamoFixture(inertExtraItems);
	inertExtra.apply(transaction);
	assert.equal(
		inspectOperationalAuthorityHandoverClosedObservation(
			statement,
			inertExtra.observe(observation),
		).status,
		"HANDOVER_RECORDED",
	);
});

test("exact readback records handover while missing and conflicting snapshots stay closed", () => {
	const statement = verified();
	const transaction =
		buildOperationalAuthorityHandoverClosedTransaction(statement);
	const items = materialize(transaction);
	const response = {
		$metadata: { httpStatusCode: 200 },
		Responses: items.map((Item) => (Item === undefined ? {} : { Item })),
	};
	assert.deepEqual(
		inspectOperationalAuthorityHandoverClosedObservation(statement, response),
		{
			status: "HANDOVER_RECORDED",
			handoverRecorded: true,
			physicalTableBound: false,
			authorityCurrent: false,
			authorityHeadVerified: false,
			recoveryValidated: false,
			production: false,
			clean: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			retryPermitted: false,
			send: false,
			productionReady: false,
		},
	);
	const missing = structuredClone(response);
	delete missing.Responses[20].Item;
	assert.equal(
		inspectOperationalAuthorityHandoverClosedObservation(statement, missing)
			.status,
		"UNCERTAIN",
	);
	const partial = structuredClone(response);
	delete partial.Responses[8];
	assert.equal(
		inspectOperationalAuthorityHandoverClosedObservation(statement, partial)
			.status,
		"UNCERTAIN",
	);
	const occupied = structuredClone(response);
	occupied.Responses[18] = {
		Item: {
			pk: { S: `DLQ#${payload.installationId}` },
			sk: { S: "SESSION_OWNER" },
			protocol: { N: "1" },
			installation_id: { S: payload.installationId },
			session_id: { S: payload.oldSessionId },
		},
	};
	assert.equal(
		inspectOperationalAuthorityHandoverClosedObservation(statement, occupied)
			.status,
		"DIVERGED",
	);
	const conflicting = structuredClone(response);
	conflicting.Responses[20].Item.record_sha256.S = h("5");
	assert.equal(
		inspectOperationalAuthorityHandoverClosedObservation(statement, conflicting)
			.status,
		"DIVERGED",
	);
});

test("lost response is observed after cold start without authorizing a retry", () => {
	const first = verifyOperationalAuthorityHandoverClosed(
		reloadedPersistedSigned(),
	);
	const before = {
		$metadata: { httpStatusCode: 200 },
		Responses: Array.from({ length: 21 }, () => ({})),
	};
	assert.equal(
		inspectOperationalAuthorityHandoverClosedObservation(first, before).status,
		"UNCERTAIN",
	);
	const recovered = verifyOperationalAuthorityHandoverClosed(
		reloadedPersistedSigned(),
	);
	const transaction =
		buildOperationalAuthorityHandoverClosedTransaction(recovered);
	const after = {
		$metadata: { httpStatusCode: 200 },
		Responses: materialize(transaction).map((Item) =>
			Item === undefined ? {} : { Item },
		),
	};
	const observed = inspectOperationalAuthorityHandoverClosedObservation(
		recovered,
		after,
	);
	assert.equal(observed.status, "HANDOVER_RECORDED");
	assert.equal(observed.retryPermitted, false);
	assert.equal(Object.hasOwn(observed, "retry"), false);
	assert.equal(Object.hasOwn(observed, "write"), false);
});

test("a new process reconstructs the verified declaration and full observation from the global receipt", () => {
	const persisted = reloadedPersistedSigned();
	const statement = verifyOperationalAuthorityHandoverClosed(persisted);
	const transaction =
		buildOperationalAuthorityHandoverClosedTransaction(statement);
	const receipt = transaction.TransactItems.at(-1).Put.Item;
	assert.deepEqual(
		buildOperationalAuthorityHandoverReceiptObservation({
			tableName: payload.table.tableName,
			handoverId: payload.handoverId,
		}).TransactItems[0].Get.Key,
		{ pk: { S: `HANDOVER#${payload.handoverId}` }, sk: { S: "RECEIPT" } },
	);
	const recovered = recoverOperationalAuthorityHandoverClosedFromReceipt({
		receipt,
		handoverId: payload.handoverId,
		publicKey: persisted.publicKey,
		expectedDigest: persisted.expectedDigest,
	});
	assert.equal(
		buildOperationalAuthorityHandoverClosedObservation(recovered).TransactItems
			.length,
		21,
	);
	const directory = mkdtempSync(join(tmpdir(), "posta-handover-recovery-"));
	try {
		const inputPath = join(directory, "persisted.json");
		writeFileSync(
			inputPath,
			JSON.stringify({
				receipt,
				handoverId: payload.handoverId,
				expectedDigest: persisted.expectedDigest,
				publicKeyDer: persisted.publicKey
					.export({ type: "spki", format: "der" })
					.toString("base64"),
			}),
			{ mode: 0o600 },
		);
		const child = spawnSync(
			process.execPath,
			[
				new URL(
					"./helpers/operational-authority-handover-recovery-child.mjs",
					import.meta.url,
				).pathname,
				inputPath,
			],
			{ encoding: "utf8", env: {} },
		);
		assert.equal(child.status, 0, child.stderr);
		assert.deepEqual(JSON.parse(child.stdout), {
			protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2",
			handoverId: payload.handoverId,
			items: 21,
			frozen: true,
			retryPermitted: false,
			send: false,
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

const localEndpoint = process.env.POSTA_DYNAMODB_LOCAL_ENDPOINT;

function localPayload(tableName, label, form) {
	return withDerivedDigests({
		...payloadBase,
		handoverId: randomUUID(),
		installationId: `local-${label}`,
		oldGenerationId: `old-${label}`,
		newGenerationId: `new-${label}`,
		oldEpochId: `epoch-old-${label}`,
		newEpochId: `epoch-new-${label}`,
		oldSessionId: randomUUID(),
		newSessionId: randomUUID(),
		table: Object.freeze({ ...payload.table, tableName }),
		oldDlqHead:
			form === "USED"
				? Object.freeze({
						form,
						state: "READY",
						reservationId: randomUUID(),
						operationKind: "read",
					})
				: Object.freeze({ form: "INITIAL", state: "READY" }),
	});
}

function mainHeadMutation(value) {
	return {
		TransactItems: [
			{
				Update: {
					TableName: value.table.tableName,
					Key: {
						pk: {
							S: `INSTALL#${value.installationId}#STORE#${value.storeId}`,
						},
						sk: { S: "STATE" },
					},
					UpdateExpression: "SET #state = :prepared, operation_id = :operation",
					ConditionExpression:
						"protocol = :protocol AND installation_id = :installation AND store_id = :store AND generation_id = :generation AND epoch_id = :epoch AND version = :version AND #position = :position AND commitment = :commitment AND #state = :confirmed AND attribute_not_exists(operation_id)",
					ExpressionAttributeNames: {
						"#state": "state",
						"#position": "position",
					},
					ExpressionAttributeValues: {
						":protocol": { N: "1" },
						":installation": { S: value.installationId },
						":store": { S: value.storeId },
						":generation": { S: value.oldGenerationId },
						":epoch": { S: value.oldEpochId },
						":version": { N: value.oldHead.version },
						":position": { N: value.oldHead.position },
						":commitment": { S: value.oldHead.commitment },
						":confirmed": { S: "CONFIRMED" },
						":prepared": { S: "PREPARED" },
						":operation": { S: `old-${value.handoverId}` },
					},
				},
			},
		],
	};
}

async function runLocalProcessRace(endpoint, directory, left, right, label) {
	const paths = [left, right].map((request, index) => {
		const path = join(directory, `${label}-${index}.json`);
		writeFileSync(path, JSON.stringify(request), { mode: 0o600 });
		return path;
	});
	const modulePath = new URL(
		"./helpers/operational-authority-handover-dynamo-worker.mjs",
		import.meta.url,
	).pathname;
	const children = paths.map((path) =>
		fork(modulePath, [endpoint, path], {
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		}),
	);
	try {
		return await new Promise((resolve, reject) => {
			const ready = [false, false];
			const outcomes = [undefined, undefined];
			const timer = setTimeout(
				() => reject(new Error("DynamoDB Local race timeout")),
				10_000,
			);
			children.forEach((child, index) => {
				child.once("error", reject);
				child.on("message", (message) => {
					if (message?.status === "READY") {
						ready[index] = true;
						if (ready.every(Boolean))
							children.forEach((entry) => entry.send("go"));
						return;
					}
					if (!["COMMITTED", "REJECTED"].includes(message?.outcome)) {
						clearTimeout(timer);
						reject(new Error("DynamoDB Local worker failed"));
						return;
					}
					outcomes[index] = message.outcome;
					if (outcomes.every(Boolean)) {
						clearTimeout(timer);
						resolve(outcomes);
					}
				});
			});
		});
	} finally {
		for (const child of children)
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
	}
}

test("DynamoDB Local v2 preserves atomicity across initial and used-head process races", {
	skip: localEndpoint ? false : "requires POSTA_DYNAMODB_LOCAL_ENDPOINT",
}, async () => {
	if (
		!/^http:\/\/(?:dynamo|127\.0\.0\.1|localhost):[0-9]{2,5}$/.test(
			localEndpoint,
		)
	)
		throw new Error("unsafe DynamoDB Local endpoint");
	const tableName = `posta_handover_v2_${randomUUID().replaceAll("-", "")}`;
	const client = new DynamoDBClient({
		endpoint: localEndpoint,
		region: "us-east-2",
		credentials: {
			accessKeyId: "synthetic",
			secretAccessKey: "synthetic",
		},
		maxAttempts: 1,
	});
	const directory = mkdtempSync(join(tmpdir(), "posta-handover-dynamo-"));
	let tableCreated = false;
	const cancelled = async (request) =>
		assert.rejects(
			client.send(new TransactWriteItemsCommand(request)),
			(error) => error?.name === "TransactionCanceledException",
		);
	const seed = async (value, mutate = () => {}) => {
		const items = initialOperationalItems(value);
		mutate(items);
		for (const Item of items)
			await client.send(new PutItemCommand({ TableName: tableName, Item }));
	};
	const signedValue = (value) =>
		verifyOperationalAuthorityHandoverClosed(signed(value));
	const observe = async (statement) =>
		inspectOperationalAuthorityHandoverClosedObservation(
			statement,
			await client.send(
				new TransactGetItemsCommand(
					buildOperationalAuthorityHandoverClosedObservation(statement),
				),
			),
		);
	const zeroPartial = async (statement) => {
		const request =
			buildOperationalAuthorityHandoverClosedObservation(statement);
		const response = await client.send(new TransactGetItemsCommand(request));
		const receiptIndex = request.TransactItems.length - 1;
		for (const index of [4, 5, 6, 11, 12, 13, 16, receiptIndex])
			assert.equal(
				response.Responses[index].Item,
				undefined,
				`partial ${index}`,
			);
		assert.equal(response.Responses[0].Item.phase.S, "CLOSED");
		assert.equal(response.Responses[7].Item.phase.S, "CLOSED");
	};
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
		tableCreated = true;

		const initialOldFirst = localPayload(
			tableName,
			"initial-old-first",
			"INITIAL",
		);
		await seed(initialOldFirst);
		await client.send(
			new TransactWriteItemsCommand(mainHeadMutation(initialOldFirst)),
		);
		const initialOldStatement = signedValue(initialOldFirst);
		await cancelled(
			buildOperationalAuthorityHandoverClosedTransaction(initialOldStatement),
		);
		await zeroPartial(initialOldStatement);

		const initialHandoverFirst = localPayload(
			tableName,
			"initial-hand-first",
			"INITIAL",
		);
		await seed(initialHandoverFirst);
		const initialHandStatement = signedValue(initialHandoverFirst);
		await client.send(
			new TransactWriteItemsCommand(
				buildOperationalAuthorityHandoverClosedTransaction(
					initialHandStatement,
				),
			),
		);
		await cancelled(mainHeadMutation(initialHandoverFirst));
		assert.equal(
			(await observe(initialHandStatement)).status,
			"HANDOVER_RECORDED",
		);

		const usedReservationFirst = localPayload(
			tableName,
			"used-res-first",
			"USED",
		);
		await seed(usedReservationFirst);
		await client.send(
			new TransactWriteItemsCommand(
				buildDlqReservationBegin({
					table: tableName,
					installationId: usedReservationFirst.installationId,
					reservationId: randomUUID(),
					kind: "read",
				}),
			),
		);
		const usedReservationStatement = signedValue(usedReservationFirst);
		await cancelled(
			buildOperationalAuthorityHandoverClosedTransaction(
				usedReservationStatement,
			),
		);
		await zeroPartial(usedReservationStatement);

		const usedHandoverFirst = localPayload(
			tableName,
			"used-hand-first",
			"USED",
		);
		await seed(usedHandoverFirst);
		const usedHandStatement = signedValue(usedHandoverFirst);
		await client.send(
			new TransactWriteItemsCommand(
				buildOperationalAuthorityHandoverClosedTransaction(usedHandStatement),
			),
		);
		await cancelled(
			buildDlqReservationBegin({
				table: tableName,
				installationId: usedHandoverFirst.installationId,
				reservationId: randomUUID(),
				kind: "read",
			}),
		);
		assert.equal(
			(await observe(usedHandStatement)).status,
			"HANDOVER_RECORDED",
		);

		for (const [label, form, competitor] of [
			["process-main", "INITIAL", "main"],
			["process-queue", "USED", "queue"],
		]) {
			const value = localPayload(tableName, label, form);
			await seed(value);
			const statement = signedValue(value);
			const handover =
				buildOperationalAuthorityHandoverClosedTransaction(statement);
			const competing =
				competitor === "main"
					? mainHeadMutation(value)
					: buildDlqReservationBegin({
							table: tableName,
							installationId: value.installationId,
							reservationId: randomUUID(),
							kind: "read",
						});
			const outcomes = await runLocalProcessRace(
				localEndpoint,
				directory,
				handover,
				competing,
				label,
			);
			assert.equal(
				outcomes.filter((outcome) => outcome === "COMMITTED").length,
				1,
			);
			if (outcomes[0] === "COMMITTED")
				assert.equal((await observe(statement)).status, "HANDOVER_RECORDED");
			else await zeroPartial(statement);
		}

		const invalidCases = [
			{
				label: "legacy",
				mutate(items, value) {
					const index = items.findIndex(
						(item) => item.sk.S === `GENV2#${value.oldGenerationId}`,
					);
					items.splice(index, 1, {
						pk: {
							S: `INSTALL#${value.installationId}#STORE#${value.storeId}`,
						},
						sk: { S: `GEN#${value.oldGenerationId}` },
						generation_id: { S: value.oldGenerationId },
						binding_digest: { S: value.oldMainBindingDigest },
					});
				},
			},
			{
				label: "altered",
				mutate(items, value) {
					const item = items.find(
						(entry) => entry.sk.S === `GENV2#${value.oldGenerationId}`,
					);
					item.record_bytes.S += " ";
				},
			},
			{
				label: "digest-drift",
				mutate(items, value) {
					const item = items.find(
						(entry) => entry.sk.S === `GENV2#${value.oldGenerationId}`,
					);
					item.record_sha256.S = h("0");
				},
			},
		];
		for (const { label, mutate } of invalidCases) {
			const value = localPayload(tableName, `invalid-${label}`, "INITIAL");
			await seed(value, (items) => mutate(items, value));
			const statement = signedValue(value);
			await cancelled(
				buildOperationalAuthorityHandoverClosedTransaction(statement),
			);
			await zeroPartial(statement);
		}
	} finally {
		if (tableCreated)
			await client.send(new DeleteTableCommand({ TableName: tableName }));
		client.destroy();
		rmSync(directory, { recursive: true, force: true });
	}
});

function activePredecessorItems(){
 const rows=initialOperationalItems();for(const row of rows)if(row.phase)row.phase.S='ACTIVE';return rows;
}
test('predecessor close updates exactly both roots and preserves all journal, DLQ and identity records',()=>{
 const v=verified(),tx=buildOperationalAuthorityPredecessorCloseTransaction(v),read=buildOperationalAuthorityHandoverClosedObservation(v);
 const db=new AtomicDynamoFixture(activePredecessorItems()),before=db.snapshot();
 assert.equal(inspectOperationalAuthorityPredecessorActiveObservation(v,db.observe(read)).observed,'PREDECESSOR_ACTIVE');
 assert.deepEqual(tx.TransactItems.flatMap((item,index)=>item.Update?[index]:[]),[0,7]);
 for(const item of tx.TransactItems){const op=item.Update??item.ConditionCheck,expression=op.ConditionExpression+' '+(op.UpdateExpression??'');
  for(const field of ['ExpressionAttributeNames','ExpressionAttributeValues'])for(const token of Object.keys(op[field]??{}))assert.ok(new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'(?![A-Za-z0-9_])').test(expression),token);
 }
 db.apply(tx);const after=db.snapshot();
 assert.deepEqual(after,before.map(([key,row])=>[key,row.phase?{...row,phase:{S:'CLOSED'}}:row]));
 assert.equal(inspectOperationalAuthorityHandoverPredecessorObservation(v,db.observe(read)).observed,'PREDECESSOR_CLOSED');
 assert.equal(inspectOperationalAuthorityPredecessorActiveObservation(v,db.observe(read)).observed,'UNCERTAIN');
 assert.throws(()=>buildOperationalAuthorityPredecessorCloseTransaction({...v}),/unavailable/);
});
test('each close guard refuses atomically including DLQ reservations, receipt, state and predecessor ledgers',()=>{
 const v=verified(),tx=buildOperationalAuthorityPredecessorCloseTransaction(v),read=buildOperationalAuthorityHandoverClosedObservation(v);
 for(const action of tx.TransactItems){const op=action.Update??action.ConditionCheck;
  for(const clause of op.ConditionExpression.split(' AND ')){
   const db=new AtomicDynamoFixture(activePredecessorItems()),key=itemKey(op.Key);
   const absent=/^attribute_not_exists\(([^)]+)\)$/.exec(clause);
   if(absent){const row=db.items.get(key)??structuredClone(op.Key);row[absent[1]]={S:'unexpected'};db.items.set(key,row);}
   else{const token=clause.split(' = ')[0],field=op.ExpressionAttributeNames?.[token]??token;db.items.get(key)[field]={S:'wrong'};}
   const before=db.snapshot();assert.throws(()=>db.apply(tx),/conditional/);assert.deepEqual(db.snapshot(),before);
   assert.equal(inspectOperationalAuthorityPredecessorActiveObservation(v,db.observe(read)).observed,'UNCERTAIN');
  }
 }
});
test('lost close response and concurrent identical retries never repeat effects; handover fences late close',async()=>{
 const v=verified(),close=buildOperationalAuthorityPredecessorCloseTransaction(v),handover=buildOperationalAuthorityHandoverClosedTransaction(v),read=buildOperationalAuthorityHandoverClosedObservation(v);
 const db=new AtomicDynamoFixture(activePredecessorItems());let release;
 const late=new Promise(resolve=>{release=resolve;}).then(()=>{try{db.apply(close);return 'applied';}catch{return 'conditional';}});
 // A stale ACTIVE read cannot be interpreted as failure of the pending call.
 assert.equal(inspectOperationalAuthorityPredecessorActiveObservation(v,db.observe(read)).observed,'PREDECESSOR_ACTIVE');
 db.apply(close);const once=db.snapshot();assert.throws(()=>db.apply(close),/conditional/);assert.deepEqual(db.snapshot(),once);
 db.apply(handover);const advanced=db.snapshot();release();assert.equal(await late,'conditional');assert.deepEqual(db.snapshot(),advanced);
 const reversed=structuredClone(db.observe(read));reversed.Responses.reverse();assert.equal(inspectOperationalAuthorityHandoverPredecessorObservation(v,reversed).observed,'UNCERTAIN');
 const mixed=new AtomicDynamoFixture(activePredecessorItems());mixed.items.get(operationKey(close.TransactItems[0])).phase.S='CLOSED';
 assert.throws(()=>mixed.apply(close),/conditional/);assert.throws(()=>mixed.apply(handover),/conditional/);
});

test('administrative close uses pinned identity/table, durable request digest, observation and a single CAS',async()=>{
 const previous={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE};process.env.NODE_ENV='test';process.env.POSTA_TEST_SLICE='1';
 try{
  const v=verified(),p=v.payload,table=p.table,db=new AtomicDynamoFixture(activePredecessorItems()),calls=[];
  const arn=`arn:aws:sts::${table.account}:assumed-role/posta-admin/selection`;
  const config={version:1,protocol:'POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_AUTHORITY_V1',account:table.account,region:table.region,principalArn:arn,handoverSha256:v.digest,authorityKeySha256:'a'.repeat(64),timeoutMs:1000};
  let lose=false,wrongTable=false;
  const sts={destroy(){},async send(){calls.push('STS');return {$metadata:{httpStatusCode:200},Account:table.account,Arn:arn};}};
  const dynamo={destroy(){},async send(command){const kind=command.constructor.name;calls.push(kind);
   if(kind==='DescribeTableCommand')return {$metadata:{httpStatusCode:200},Table:{TableName:table.tableName,TableId:wrongTable?'different':table.tableId,TableArn:`arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`,TableStatus:'ACTIVE',DeletionProtectionEnabled:true,KeySchema:[{AttributeName:'pk',KeyType:'HASH'},{AttributeName:'sk',KeyType:'RANGE'}],AttributeDefinitions:[{AttributeName:'pk',AttributeType:'S'},{AttributeName:'sk',AttributeType:'S'}]}};
   if(kind==='TransactGetItemsCommand')return db.observe(command.input);
   if(kind==='TransactWriteItemsCommand'){db.apply(command.input);if(lose)throw Error('lost synthetic reply');return {$metadata:{httpStatusCode:200}};}
   throw Error('unexpected command');
  }};
  const options={config,verified:v,anchor:{installationId:p.installationId,storeId:p.storeId,generationId:p.newGenerationId,epochId:p.newEpochId,genesis:p.newGenesis},dynamo,sts,assertPins:()=>true};
  assert.equal((await observeAdmin({...options,action:'observe-transition'})).observed,'PREDECESSOR_ACTIVE');
  const action='close-predecessor',request=administrativeAuthorityTransaction(v,action),intent={protocol:'POSTA_MAIN_CHECKPOINT_CAS_INTENT_V1',migrationId:'11111111-1111-4111-8111-111111111111',action,handoverSha256:v.digest,requestSha256:createHash('sha256').update(JSON.stringify(request)+'\n').digest('hex')};
  assert.deepEqual(request,administrativeAuthorityTransaction(v,action));
  await assert.rejects(observeAdmin({...options,action,intent:{...intent,requestSha256:'0'.repeat(64)}}));assert.equal(calls.filter(x=>x==='TransactWriteItemsCommand').length,0);
  wrongTable=true;await assert.rejects(observeAdmin({...options,action,intent}));wrongTable=false;assert.equal(calls.filter(x=>x==='TransactWriteItemsCommand').length,0);
  lose=true;await assert.rejects(observeAdmin({...options,action,intent}));assert.equal(calls.filter(x=>x==='TransactWriteItemsCommand').length,1);
  assert.equal((await observeAdmin({...options,action:'observe-transition'})).observed,'PREDECESSOR_CLOSED');
  assert.equal(calls.filter(x=>x==='TransactWriteItemsCommand').length,1);
 }finally{for(const[name,value]of Object.entries(previous))if(value===undefined)delete process.env[name];else process.env[name]=value;}
});
