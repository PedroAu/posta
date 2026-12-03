import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import {
	deriveOperationalAuthorityGenerationGenesisV2,
	operationalAuthorityGenerationGenesisV2MessageBytes,
	verifyOperationalAuthorityGenerationGenesisV2,
} from "../server/intake/operational-authority-generation-genesis-v2.mjs";

const h = (character) => character.repeat(64);
const key = Buffer.alloc(32, 7);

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
	const head = value.oldDlqHead;
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-dlq-head/v2",
			value.installationId,
			head.form,
			head.state,
			...(head.form === "USED" ? [head.reservationId, head.operationKind] : []),
		]),
		"utf8",
	);
}

function withRecordDigests(value) {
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

const base = Object.freeze({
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
		commitment: h("0"),
		snapshot: h("f"),
	}),
	oldDlqHead: Object.freeze({ form: "INITIAL", state: "READY" }),
});

function prepared(overrides = {}) {
	const provisional = withRecordDigests({ ...base, ...overrides });
	const derived = deriveOperationalAuthorityGenerationGenesisV2(
		provisional,
		key,
	);
	return withRecordDigests({
		...provisional,
		newGenesis: Object.freeze({
			...provisional.newGenesis,
			commitment: derived.commitment,
		}),
	});
}

test("V2 derives a deterministic operational genesis under an exclusive HMAC domain", () => {
	const value = prepared();
	const message = operationalAuthorityGenerationGenesisV2MessageBytes(value);
	assert.deepEqual(JSON.parse(message), [
		"posta/operational-authority-generation-genesis/hmac-sha256/v2",
		value.format,
		value.protocol,
		value.handoverId,
		value.installationId,
		value.storeId,
		value.oldGenerationId,
		value.newGenerationId,
		value.oldEpochId,
		value.newEpochId,
		value.oldSessionId,
		value.newSessionId,
		value.oldRootVersion,
		value.newRootVersion,
		value.oldMainBindingDigest,
		value.newMainBindingDigest,
		value.oldDlqBindingDigest,
		value.newDlqBindingDigest,
		value.oldMainWitnessDigest,
		value.newMainWitnessDigest,
		value.oldDlqWitnessDigest,
		value.newDlqWitnessDigest,
		value.oldMainRootDigest,
		value.newMainRootDigest,
		value.oldDlqRootDigest,
		value.newDlqRootDigest,
		value.oldGenerationRecordSha256,
		value.oldDlqHeadSha256,
		value.table.account,
		value.table.region,
		value.table.tableName,
		value.table.tableId,
		value.oldHead.position,
		value.oldHead.version,
		value.oldHead.commitment,
		value.oldHead.snapshot,
		value.newGenesis.position,
		value.newGenesis.version,
		value.newGenesis.snapshot,
		value.oldDlqHead.form,
		value.oldDlqHead.state,
		null,
		null,
	]);
	const expected = createHmac("sha256", key).update(message).digest("hex");
	assert.deepEqual(deriveOperationalAuthorityGenerationGenesisV2(value, key), {
		position: "0",
		version: "42",
		commitment: expected,
		snapshot: h("f"),
	});
	assert.notEqual(
		createHmac("sha256", key)
			.update(
				Buffer.from(
					message
						.toString("utf8")
						.replace(
							"posta/operational-authority-generation-genesis/hmac-sha256/v2",
							"posta/generation-genesis/hmac-sha256/v1",
						),
				),
			)
			.digest("hex"),
		expected,
	);
	const instrumentedKey = new Uint8Array(32).fill(7);
	Object.defineProperties(instrumentedKey, {
		values: { value: () => assert.fail("instance values must not be called") },
		[Symbol.iterator]: {
			value: () => assert.fail("instance iterator must not be called"),
		},
	});
	assert.deepEqual(
		deriveOperationalAuthorityGenerationGenesisV2(value, instrumentedKey),
		deriveOperationalAuthorityGenerationGenesisV2(value, key),
	);
	assert.deepEqual(key, Buffer.alloc(32, 7));
});

test("verification confirms only the derived genesis and leaves every operational gate closed", () => {
	const result = verifyOperationalAuthorityGenerationGenesisV2(prepared(), key);
	assert.equal(result.newGenesisVerified, true);
	for (const field of [
		"physicalTableBound",
		"authorityCurrent",
		"authorityHeadVerified",
		"recoveryValidated",
		"recoveryPermitted",
		"activationPermitted",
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
	assert.equal(Object.isFrozen(result), true);
	assert.equal(Object.isFrozen(result.newGenesis), true);
});

test("fixed-field serialization is independent of object insertion order and binds operational context", () => {
	const value = prepared();
	const reordered = Object.fromEntries(Object.entries(value).reverse());
	reordered.table = Object.fromEntries(Object.entries(value.table).reverse());
	reordered.oldHead = Object.fromEntries(
		Object.entries(value.oldHead).reverse(),
	);
	reordered.newGenesis = Object.fromEntries(
		Object.entries(value.newGenesis).reverse(),
	);
	reordered.oldDlqHead = Object.fromEntries(
		Object.entries(value.oldDlqHead).reverse(),
	);
	assert.deepEqual(
		operationalAuthorityGenerationGenesisV2MessageBytes(reordered),
		operationalAuthorityGenerationGenesisV2MessageBytes(value),
	);
	const changed = prepared({ storeId: "another-store" });
	assert.notDeepEqual(
		operationalAuthorityGenerationGenesisV2MessageBytes(changed),
		operationalAuthorityGenerationGenesisV2MessageBytes(value),
	);
	const used = prepared({
		oldDlqHead: Object.freeze({
			form: "USED",
			state: "READY",
			reservationId: "55555555-5555-4555-8555-555555555555",
			operationKind: "read",
		}),
	});
	assert.notDeepEqual(
		operationalAuthorityGenerationGenesisV2MessageBytes(used),
		operationalAuthorityGenerationGenesisV2MessageBytes(value),
	);
});

test("wrong keys, altered genesis and malformed key material fail closed", () => {
	const value = prepared();
	assert.throws(
		() =>
			verifyOperationalAuthorityGenerationGenesisV2(value, Buffer.alloc(32, 8)),
		/unavailable/,
	);
	const altered = withRecordDigests({
		...value,
		newGenesis: Object.freeze({ ...value.newGenesis, snapshot: h("a") }),
	});
	assert.throws(
		() => verifyOperationalAuthorityGenerationGenesisV2(altered, key),
		/unavailable/,
	);
	class EmptyKeyClaimingLength extends Uint8Array {
		get byteLength() {
			return 32;
		}
	}
	for (const invalid of [
		undefined,
		"key",
		Buffer.alloc(31),
		Buffer.alloc(33),
		new EmptyKeyClaimingLength(0),
		new Proxy(new Uint8Array(32), {}),
		new Int8Array(32),
		new Uint16Array(32),
		new Float64Array(32),
		new DataView(new ArrayBuffer(32)),
	])
		assert.throws(
			() => deriveOperationalAuthorityGenerationGenesisV2(value, invalid),
			/unavailable/,
		);
});

test("capture rejects extras, accessors and proxies before using key material", () => {
	const value = prepared();
	assert.throws(
		() =>
			deriveOperationalAuthorityGenerationGenesisV2(
				{ ...value, unexpected: true },
				key,
			),
		/unavailable/,
	);
	const accessor = { ...value };
	Object.defineProperty(accessor, "storeId", { get: () => value.storeId });
	assert.throws(
		() => deriveOperationalAuthorityGenerationGenesisV2(accessor, key),
		/unavailable/,
	);
	const nestedAccessor = { ...value, newGenesis: { ...value.newGenesis } };
	Object.defineProperty(nestedAccessor.newGenesis, "snapshot", {
		get: () => value.newGenesis.snapshot,
	});
	assert.throws(
		() => deriveOperationalAuthorityGenerationGenesisV2(nestedAccessor, key),
		/unavailable/,
	);
	assert.throws(
		() =>
			deriveOperationalAuthorityGenerationGenesisV2(new Proxy(value, {}), key),
		/unavailable/,
	);
});
