import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import {
	operationalAuthorityHandoverClosedSigningBytes,
	verifyOperationalAuthorityHandoverClosed,
} from "../server/intake/operational-authority-handover-closed-contract.mjs";
import {
	consumeOperationalRecoveryJournalSeal,
	destroyOperationalRecoveryJournalSeal,
	inspectOperationalRecoveryJournalSeal,
	prepareOperationalRecoveryJournalSealFixture,
} from "../server/intake/operational-recovery-journal-seal-engine.mjs";

const originalEnvironment = Object.freeze({
	nodeEnv: process.env.NODE_ENV,
	testSlice: process.env.POSTA_TEST_SLICE,
});
test.before(() => {
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
});
test.after(() => {
	if (originalEnvironment.nodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = originalEnvironment.nodeEnv;
	if (originalEnvironment.testSlice === undefined)
		delete process.env.POSTA_TEST_SLICE;
	else process.env.POSTA_TEST_SLICE = originalEnvironment.testSlice;
});

const h = (character) => character.repeat(64);
const canonical = (value) => Buffer.from(`${JSON.stringify(value)}\n`);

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
	);
}

function withDigests(value) {
	const oldDlqHeadBytes = Buffer.from(
		JSON.stringify([
			"posta/operational-authority-dlq-head/v2",
			value.installationId,
			value.oldDlqHead.form,
			value.oldDlqHead.state,
		]),
	);
	return Object.freeze({
		...value,
		oldGenerationRecordSha256: createHash("sha256")
			.update(generationRecordBytes(value, false))
			.digest("hex"),
		newGenerationRecordSha256: createHash("sha256")
			.update(generationRecordBytes(value, true))
			.digest("hex"),
		oldDlqHeadSha256: createHash("sha256")
			.update(oldDlqHeadBytes)
			.digest("hex"),
	});
}

function verifiedHandover() {
	const payload = withDigests({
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
	});
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const bytes = operationalAuthorityHandoverClosedSigningBytes(payload);
	const digest = createHash("sha256").update(bytes).digest("hex");
	return verifyOperationalAuthorityHandoverClosed({
		envelope: Object.freeze({
			payload,
			signature: sign(null, bytes, privateKey).toString("base64url"),
		}),
		publicKey,
		expectedDigest: digest,
	});
}

function fixture(overrides = {}) {
	const verified = verifiedHandover();
	const keyring = {
		version: 1,
		protocol: "OPERATIONAL_RECOVERY_JOURNAL_KEYRING_CLOSED_V1",
		handoverId: verified.payload.handoverId,
		entries: [
			["old-main-journal", "old-main-key", "generation-old", "epoch-old", 1],
			["old-spool-journal", "old-spool-key", "generation-old", "epoch-old", 2],
			["new-main-journal", "new-main-key", "generation-new", "epoch-new", 3],
			["new-spool-journal", "new-spool-key", "generation-new", "epoch-new", 4],
		].map(([purpose, keyId, generationId, epochId, byte]) => ({
			purpose,
			keyId,
			generationId,
			epochId,
			material: Buffer.alloc(32, byte).toString("base64url"),
		})),
	};
	const candidateKeyring = overrides.keyring ?? keyring;
	const keyringBytes = canonical(candidateKeyring);
	const manifest = {
		version: 1,
		protocol: "OPERATIONAL_RECOVERY_JOURNAL_SEAL_CLOSED_V1",
		handoverId: verified.payload.handoverId,
		installationId: verified.payload.installationId,
		storeId: verified.payload.storeId,
		oldGenerationId: verified.payload.oldGenerationId,
		newGenerationId: verified.payload.newGenerationId,
		oldEpochId: verified.payload.oldEpochId,
		newEpochId: verified.payload.newEpochId,
		oldPolicyVersion: "policy-old",
		newPolicyVersion: "policy-new",
		oldRootVersion: verified.payload.oldRootVersion,
		newRootVersion: verified.payload.newRootVersion,
		handoverDigest: verified.digest,
		handoverSignerDigest: verified.signerDigest,
		oldMainGenesis: {
			position: "0",
			version: "1",
			commitment: h("1"),
			snapshot: h("2"),
		},
		oldSpoolGenesis: {
			position: "0",
			version: "1",
			commitment: h("3"),
			snapshot: h("4"),
		},
		journalKeyringSha256: createHash("sha256")
			.update(keyringBytes)
			.digest("hex"),
		...overrides.manifest,
	};
	return {
		verified,
		manifest,
		keyring,
		manifestBytes: canonical(manifest),
		keyringBytes,
	};
}

function prepare(value = fixture()) {
	return prepareOperationalRecoveryJournalSealFixture({
		manifestBytes: value.manifestBytes,
		keyringBytes: value.keyringBytes,
		verifiedHandover: value.verified,
	});
}

test("sealed journal capability binds four distinct keys to the verified V2 handover", () => {
	const capability = prepare();
	assert.equal(Object.getPrototypeOf(capability), null);
	assert.equal(Object.isFrozen(capability), true);
	const session = consumeOperationalRecoveryJournalSeal(capability);
	assert.throws(
		() => consumeOperationalRecoveryJournalSeal(capability),
		/unavailable/,
	);
	const sealed = inspectOperationalRecoveryJournalSeal(session);
	assert.equal(
		sealed.identity.protocol,
		"OPERATIONAL_RECOVERY_JOURNAL_SEAL_CLOSED_V1",
	);
	assert.equal(sealed.identity.oldGenerationId, "generation-old");
	assert.equal(sealed.oldGenesis.main.position, "0");
	assert.equal(sealed.oldGenesis.spool.position, "0");
	const issued = [
		sealed.keyProvider.read("old-main-journal"),
		sealed.keyProvider.read("old-spool-journal"),
		sealed.keyProvider.read("new-main-journal"),
		sealed.keyProvider.read("new-spool-journal"),
	];
	assert.deepEqual(
		issued.map((key) => key[0]),
		[1, 2, 3, 4],
	);
	assert.doesNotMatch(JSON.stringify(sealed), /AQEBAQ|AgICAg|AwMDAw|BAQEBA/);
	Object.defineProperty(issued[0], "fill", {
		value: () => assert.fail("instance fill must not be called"),
	});
	for (const gate of [
		"physicalTableBound",
		"authorityCurrent",
		"authorityHeadVerified",
		"recoveryValidated",
		"recoveryPermitted",
		"activationPermitted",
		"admission",
		"ack",
		"deletePermitted",
		"retryPermitted",
		"send",
		"productionReady",
	])
		assert.equal(sealed[gate], false, gate);
	destroyOperationalRecoveryJournalSeal(session);
	for (const key of issued) assert.deepEqual(key, Buffer.alloc(32));
	assert.throws(
		() => inspectOperationalRecoveryJournalSeal(session),
		/unavailable/,
	);
	assert.throws(
		() => sealed.keyProvider.read("old-main-journal"),
		/unavailable/,
	);
});

test("aliases, wrong identity, order and keyring digest fail closed", () => {
	const base = fixture();
	const alias = structuredClone(base.keyring);
	alias.entries[1].material = alias.entries[0].material;
	const wrongGeneration = structuredClone(base.keyring);
	wrongGeneration.entries[0].generationId = "generation-new";
	const reordered = structuredClone(base.keyring);
	reordered.entries.reverse();
	const duplicateKeyId = structuredClone(base.keyring);
	duplicateKeyId.entries[1].keyId = duplicateKeyId.entries[0].keyId;
	for (const keyring of [alias, wrongGeneration, reordered, duplicateKeyId])
		assert.throws(() => prepare(fixture({ keyring })), /unavailable/);
	const reorderedHead = fixture();
	reorderedHead.manifest.oldMainGenesis = Object.fromEntries(
		Object.entries(reorderedHead.manifest.oldMainGenesis).reverse(),
	);
	reorderedHead.manifestBytes = canonical(reorderedHead.manifest);
	assert.throws(() => prepare(reorderedHead), /unavailable/);
	assert.throws(
		() => prepare(fixture({ manifest: { handoverDigest: h("0") } })),
		/unavailable/,
	);
	assert.throws(
		() =>
			prepareOperationalRecoveryJournalSealFixture({
				manifestBytes: base.manifestBytes,
				keyringBytes: Buffer.concat([base.keyringBytes, Buffer.from(" ")]),
				verifiedHandover: base.verified,
			}),
		/unavailable/,
	);
});

test("extras, accessors, proxies and unverified handovers are rejected", () => {
	const base = fixture();
	assert.throws(
		() =>
			prepareOperationalRecoveryJournalSealFixture({
				manifestBytes: base.manifestBytes,
				keyringBytes: base.keyringBytes,
				verifiedHandover: base.verified,
				extra: true,
			}),
		/unavailable/,
	);
	const accessor = {
		manifestBytes: base.manifestBytes,
		keyringBytes: base.keyringBytes,
		verifiedHandover: base.verified,
	};
	Object.defineProperty(accessor, "manifestBytes", {
		get: () => base.manifestBytes,
	});
	for (const invalid of [accessor, new Proxy(accessor, {})])
		assert.throws(
			() => prepareOperationalRecoveryJournalSealFixture(invalid),
			/unavailable/,
		);
	assert.throws(
		() =>
			prepareOperationalRecoveryJournalSealFixture({
				manifestBytes: base.manifestBytes,
				keyringBytes: base.keyringBytes,
				verifiedHandover: { ...base.verified },
			}),
		/unavailable/,
	);
	assert.throws(
		() =>
			prepareOperationalRecoveryJournalSealFixture({
				manifestBytes: new Proxy(new Uint8Array(base.manifestBytes), {}),
				keyringBytes: base.keyringBytes,
				verifiedHandover: base.verified,
			}),
		/unavailable/,
	);
});
