import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	operationalAuthorityHandoverClosedSigningBytes,
	verifyOperationalAuthorityHandoverClosed,
} from "../server/intake/operational-authority-handover-closed-contract.mjs";
import * as productionSurface from "../server/intake/operational-recovery-journal-seal-v2.mjs";
import {
	consumeOperationalRecoveryJournalSealV2,
	destroyOperationalRecoveryJournalSealV2,
	inspectOperationalRecoveryJournalSealV2,
	prepareOperationalRecoveryJournalSealV2Fixture,
	prepareOperationalRecoveryJournalSealV2FromPinnedCredentials,
} from "../server/intake/operational-recovery-journal-seal-v2-engine.mjs";
import {
	operationalRecoveryJournalSealV2LoaderProductionIdentity,
	prepareOperationalRecoveryJournalSealV2CredentialsFixture,
} from "../server/intake/operational-recovery-journal-seal-v2-loader-engine.mjs";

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

function verifiedHandover() {
	const base = {
		format: 1,
		protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2",
		handoverId: "11111111-1111-4111-8111-111111111111",
		installationId: "posta-rhcursos",
		storeId: "main-store",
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
	const oldDlqHeadBytes = Buffer.from(
		JSON.stringify([
			"posta/operational-authority-dlq-head/v2",
			base.installationId,
			base.oldDlqHead.form,
			base.oldDlqHead.state,
		]),
	);
	const payload = Object.freeze({
		...base,
		oldGenerationRecordSha256: createHash("sha256")
			.update(generationRecordBytes(base, false))
			.digest("hex"),
		newGenerationRecordSha256: createHash("sha256")
			.update(generationRecordBytes(base, true))
			.digest("hex"),
		oldDlqHeadSha256: createHash("sha256")
			.update(oldDlqHeadBytes)
			.digest("hex"),
	});
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const bytes = operationalAuthorityHandoverClosedSigningBytes(payload);
	return verifyOperationalAuthorityHandoverClosed({
		envelope: Object.freeze({
			payload,
			signature: sign(null, bytes, privateKey).toString("base64url"),
		}),
		publicKey,
		expectedDigest: createHash("sha256").update(bytes).digest("hex"),
	});
}

function fixture({
	manifest: manifestOverride,
	keyring: keyringOverride,
} = {}) {
	const verified = verifiedHandover();
	const keyring = {
		version: 2,
		protocol: "OPERATIONAL_RECOVERY_JOURNAL_KEYRING_CLOSED_V2",
		handoverId: verified.payload.handoverId,
		entries: [
			[
				"old-main-journal",
				"old-main-key",
				"main-store",
				"generation-old",
				"epoch-old",
				1,
			],
			[
				"old-spool-journal",
				"old-spool-key",
				"spool-store",
				"generation-old",
				"epoch-old",
				2,
			],
			[
				"new-main-journal",
				"new-main-key",
				"main-store",
				"generation-new",
				"epoch-new",
				3,
			],
			[
				"new-spool-journal",
				"new-spool-key",
				"spool-store",
				"generation-new",
				"epoch-new",
				4,
			],
		].map(([purpose, keyId, storeId, generationId, epochId, byte]) => ({
			purpose,
			keyId,
			storeId,
			generationId,
			epochId,
			material: Buffer.alloc(32, byte).toString("base64url"),
		})),
	};
	const candidateKeyring = keyringOverride ?? keyring;
	const keyringBytes = canonical(candidateKeyring);
	const manifest = {
		version: 2,
		protocol: "OPERATIONAL_RECOVERY_JOURNAL_SEAL_CLOSED_V2",
		handoverId: verified.payload.handoverId,
		installationId: verified.payload.installationId,
		mainStoreId: verified.payload.storeId,
		spoolStoreId: "spool-store",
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
		...manifestOverride,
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
	return prepareOperationalRecoveryJournalSealV2Fixture({
		manifestBytes: value.manifestBytes,
		keyringBytes: value.keyringBytes,
		verifiedHandover: value.verified,
	});
}

function credentialFixture(value = fixture()) {
	const parent = realpathSync(
		mkdtempSync(join(tmpdir(), "posta-journal-seal-v2-loader-")),
	);
	const credentialDirectory = join(parent, "credentials");
	mkdirSync(credentialDirectory, { mode: 0o700 });
	const identity = operationalRecoveryJournalSealV2LoaderProductionIdentity();
	const manifestPath = join(credentialDirectory, identity.manifest);
	const keyringPath = join(credentialDirectory, identity.keyring);
	writeFileSync(manifestPath, value.manifestBytes, { mode: 0o400 });
	writeFileSync(keyringPath, value.keyringBytes, { mode: 0o400 });
	chmodSync(credentialDirectory, 0o500);
	return {
		...value,
		parent,
		credentialDirectory,
		manifestPath,
		keyringPath,
	};
}

function cleanupCredentials(value) {
	try {
		chmodSync(value.credentialDirectory, 0o700);
	} catch {}
	rmSync(value.parent, { recursive: true, force: true });
}

test("V2 binds separate main and spool stores to four distinct journal keys", () => {
	const capability = prepare();
	assert.equal(Object.getPrototypeOf(capability), null);
	assert.equal(Object.isFrozen(capability), true);
	const session = consumeOperationalRecoveryJournalSealV2(capability);
	assert.throws(
		() => consumeOperationalRecoveryJournalSealV2(capability),
		/unavailable/,
	);
	const sealed = inspectOperationalRecoveryJournalSealV2(session);
	assert.equal(
		sealed.identity.protocol,
		"OPERATIONAL_RECOVERY_JOURNAL_SEAL_CLOSED_V2",
	);
	assert.equal(sealed.identity.mainStoreId, "main-store");
	assert.equal(sealed.identity.spoolStoreId, "spool-store");
	assert.equal(sealed.oldGenesis.main.position, "0");
	assert.equal(sealed.oldGenesis.spool.position, "0");
	assert.throws(
		() => inspectOperationalRecoveryJournalSealV2(session),
		/unavailable/,
	);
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
	assert.throws(
		() => sealed.keyProvider.read("old-main-journal"),
		/unavailable/,
	);
	assert.doesNotMatch(JSON.stringify(sealed), /AQEBAQ|AgICAg|AwMDAw|BAQEBA/);
	for (const gate of [
		"physicalTableBound",
		"authorityCurrent",
		"authorityHeadVerified",
		"recoveryValidated",
		"recoveryPermitted",
		"activationPermitted",
		"clean",
		"admission",
		"ack",
		"deletePermitted",
		"retryPermitted",
		"send",
		"productionReady",
	])
		assert.equal(sealed[gate], false, gate);
	Object.defineProperty(issued[0], "fill", {
		value: () => assert.fail("instance fill must not be used"),
	});
	destroyOperationalRecoveryJournalSealV2(session);
	for (const key of issued) assert.deepEqual(key, Buffer.alloc(32));
	assert.throws(
		() => inspectOperationalRecoveryJournalSealV2(session),
		/unavailable/,
	);
	assert.throws(
		() => sealed.keyProvider.read("old-main-journal"),
		/unavailable/,
	);
});

test("V2 rejects store swaps, generation drift, order and key aliases", () => {
	const base = fixture();
	const mutations = [];
	for (const mutate of [
		(keyring) => {
			keyring.entries[0].storeId = "spool-store";
		},
		(keyring) => {
			keyring.entries[1].storeId = "main-store";
		},
		(keyring) => {
			keyring.entries[2].generationId = "generation-old";
		},
		(keyring) => {
			keyring.entries[3].epochId = "epoch-old";
		},
		(keyring) => {
			keyring.entries[1].keyId = keyring.entries[0].keyId;
		},
		(keyring) => {
			keyring.entries[1].material = keyring.entries[0].material;
		},
		(keyring) => keyring.entries.reverse(),
	]) {
		const keyring = structuredClone(base.keyring);
		mutate(keyring);
		mutations.push(keyring);
	}
	for (const keyring of mutations)
		assert.throws(() => prepare(fixture({ keyring })), /unavailable/);
});

test("V2 rejects coerced identifiers and non-Uint8 byte views", () => {
	for (const manifest of [{ oldPolicyVersion: 7 }, { newPolicyVersion: 8 }])
		assert.throws(() => prepare(fixture({ manifest })), /unavailable/);

	const numericStore = fixture();
	const numericStoreKeyring = structuredClone(numericStore.keyring);
	numericStoreKeyring.entries[1].storeId = 7;
	numericStoreKeyring.entries[3].storeId = 7;
	assert.throws(
		() =>
			prepare(
				fixture({
					manifest: { spoolStoreId: 7 },
					keyring: numericStoreKeyring,
				}),
			),
		/unavailable/,
	);

	const numericKeyId = fixture();
	const numericKeyring = structuredClone(numericKeyId.keyring);
	numericKeyring.entries[0].keyId = 7;
	assert.throws(
		() => prepare(fixture({ keyring: numericKeyring })),
		/unavailable/,
	);

	const base = fixture();
	for (const manifestBytes of [
		new Proxy(new Uint8Array(base.manifestBytes), {}),
		new Int8Array(base.manifestBytes),
		new Uint16Array(base.manifestBytes.buffer.slice(0)),
		new DataView(base.manifestBytes.buffer.slice(0)),
	])
		assert.throws(
			() =>
				prepareOperationalRecoveryJournalSealV2Fixture({
					manifestBytes,
					keyringBytes: base.keyringBytes,
					verifiedHandover: base.verified,
				}),
			/unavailable/,
		);
});

test("V2 copies Uint8 subclasses intrinsically and wipes after close", () => {
	const base = fixture();
	class HostileBytes extends Uint8Array {}
	const manifestBytes = new HostileBytes(base.manifestBytes);
	const keyringBytes = new HostileBytes(base.keyringBytes);
	for (const bytes of [manifestBytes, keyringBytes]) {
		Object.defineProperty(bytes, "length", {
			get: () => assert.fail("instance length must not be read"),
		});
		Object.defineProperty(bytes, "values", {
			value: () => assert.fail("instance values must not be called"),
		});
	}
	const capability = prepareOperationalRecoveryJournalSealV2Fixture({
		manifestBytes,
		keyringBytes,
		verifiedHandover: base.verified,
	});
	const session = consumeOperationalRecoveryJournalSealV2(capability);
	const sealed = inspectOperationalRecoveryJournalSealV2(session);
	const issued = sealed.keyProvider.read("old-main-journal");
	const fill = Object.getOwnPropertyDescriptor(Uint8Array.prototype, "fill");
	Object.defineProperty(Uint8Array.prototype, "fill", {
		configurable: true,
		writable: true,
		value: () => assert.fail("live prototype fill must not be used"),
	});
	try {
		destroyOperationalRecoveryJournalSealV2(session);
	} finally {
		if (fill) Object.defineProperty(Uint8Array.prototype, "fill", fill);
		else delete Uint8Array.prototype.fill;
	}
	assert.deepEqual(issued, Buffer.alloc(32));
});

test("V2 is incompatible with V1 and rejects invalid store identities", () => {
	for (const manifest of [
		{ version: 1 },
		{ protocol: "OPERATIONAL_RECOVERY_JOURNAL_SEAL_CLOSED_V1" },
		{ mainStoreId: "other-main" },
		{ spoolStoreId: "main-store" },
		{ spoolStoreId: "bad/store" },
		{ handoverDigest: h("0") },
	])
		assert.throws(() => prepare(fixture({ manifest })), /unavailable/);
	const base = fixture();
	const keyring = structuredClone(base.keyring);
	keyring.version = 1;
	keyring.protocol = "OPERATIONAL_RECOVERY_JOURNAL_KEYRING_CLOSED_V1";
	assert.throws(() => prepare(fixture({ keyring })), /unavailable/);
});

test("V2 requires canonical nested schemas and exact top-level input", () => {
	const base = fixture();
	const reordered = fixture();
	reordered.manifest.oldSpoolGenesis = Object.fromEntries(
		Object.entries(reordered.manifest.oldSpoolGenesis).reverse(),
	);
	reordered.manifestBytes = canonical(reordered.manifest);
	assert.throws(() => prepare(reordered), /unavailable/);
	assert.throws(
		() =>
			prepareOperationalRecoveryJournalSealV2Fixture({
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
			() => prepareOperationalRecoveryJournalSealV2Fixture(invalid),
			/unavailable/,
		);
	assert.throws(
		() =>
			prepareOperationalRecoveryJournalSealV2Fixture({
				manifestBytes: base.manifestBytes,
				keyringBytes: base.keyringBytes,
				verifiedHandover: { ...base.verified },
			}),
		/unavailable/,
	);
});

test("V2 fixture remains unavailable outside the explicit local test slice", () => {
	const base = fixture();
	const previous = process.env.POSTA_TEST_SLICE;
	delete process.env.POSTA_TEST_SLICE;
	try {
		assert.throws(() => prepare(base), /unavailable/);
	} finally {
		if (previous === undefined) delete process.env.POSTA_TEST_SLICE;
		else process.env.POSTA_TEST_SLICE = previous;
	}
});

test("production journal loader is zero-argument and fixed to materialize systemd credentials", () => {
	assert.deepEqual(Object.keys(productionSurface), [
		"loadOperationalRecoveryJournalSealV2",
	]);
	assert.equal(
		productionSurface.loadOperationalRecoveryJournalSealV2.length,
		0,
	);
	const identity = operationalRecoveryJournalSealV2LoaderProductionIdentity();
	assert.deepEqual(identity, {
		unit: "posta-coordinator-recovery-staging-v2-materialize.service",
		credentialDirectory:
			"/run/credentials/posta-coordinator-recovery-staging-v2-materialize.service",
		manifest: "posta-recovery-journal-manifest-v2",
		keyring: "posta-recovery-journal-keyring-v2",
	});
	assert.throws(
		() => productionSurface.loadOperationalRecoveryJournalSealV2(),
		/unavailable/,
	);
});

test("pinned credentials compose only with a genuinely verified handover and are one-shot", () => {
	const f = credentialFixture();
	try {
		const pinned = prepareOperationalRecoveryJournalSealV2CredentialsFixture({
			credentialDirectory: f.credentialDirectory,
		});
		assert.equal(Object.getPrototypeOf(pinned), null);
		assert.equal(Object.isFrozen(pinned), true);
		assert.deepEqual(Object.keys(pinned), []);
		const capability =
			prepareOperationalRecoveryJournalSealV2FromPinnedCredentials({
				pinnedCredentials: pinned,
				verifiedHandover: f.verified,
			});
		assert.throws(
			() =>
				prepareOperationalRecoveryJournalSealV2FromPinnedCredentials({
					pinnedCredentials: pinned,
					verifiedHandover: f.verified,
				}),
			/unavailable/,
		);
		const session = consumeOperationalRecoveryJournalSealV2(capability);
		const sealed = inspectOperationalRecoveryJournalSealV2(session);
		const issued = sealed.keyProvider.read("new-main-journal");
		destroyOperationalRecoveryJournalSealV2(session);
		assert.deepEqual(issued, Buffer.alloc(32));
	} finally {
		cleanupCredentials(f);
	}

	const shape = credentialFixture();
	try {
		const pinned = prepareOperationalRecoveryJournalSealV2CredentialsFixture({
			credentialDirectory: shape.credentialDirectory,
		});
		assert.throws(
			() =>
				prepareOperationalRecoveryJournalSealV2FromPinnedCredentials({
					pinnedCredentials: { ...pinned },
					verifiedHandover: shape.verified,
				}),
			/unavailable/,
		);
		assert.throws(
			() =>
				prepareOperationalRecoveryJournalSealV2FromPinnedCredentials({
					pinnedCredentials: pinned,
					verifiedHandover: { ...shape.verified },
				}),
			/unavailable/,
		);
	} finally {
		cleanupCredentials(shape);
	}
});

test("credential drift invalidates the seal before key use and cannot be retried", () => {
	const f = credentialFixture();
	try {
		const pinned = prepareOperationalRecoveryJournalSealV2CredentialsFixture({
			credentialDirectory: f.credentialDirectory,
		});
		const capability =
			prepareOperationalRecoveryJournalSealV2FromPinnedCredentials({
				pinnedCredentials: pinned,
				verifiedHandover: f.verified,
			});
		chmodSync(f.credentialDirectory, 0o700);
		chmodSync(f.keyringPath, 0o600);
		chmodSync(f.credentialDirectory, 0o500);
		assert.throws(
			() => consumeOperationalRecoveryJournalSealV2(capability),
			/unavailable/,
		);
		assert.throws(
			() => consumeOperationalRecoveryJournalSealV2(capability),
			/unavailable/,
		);
	} finally {
		cleanupCredentials(f);
	}
});

test("credential permissions, links and configurable-looking fixture inputs fail closed", () => {
	const writable = credentialFixture();
	const linked = credentialFixture();
	const exact = credentialFixture();
	try {
		chmodSync(writable.credentialDirectory, 0o700);
		chmodSync(writable.manifestPath, 0o600);
		chmodSync(writable.credentialDirectory, 0o500);
		assert.throws(
			() =>
				prepareOperationalRecoveryJournalSealV2CredentialsFixture({
					credentialDirectory: writable.credentialDirectory,
				}),
			/unavailable/,
		);

		chmodSync(linked.credentialDirectory, 0o700);
		rmSync(linked.keyringPath);
		const outside = join(linked.parent, "outside-keyring");
		writeFileSync(outside, linked.keyringBytes, { mode: 0o400 });
		symlinkSync(outside, linked.keyringPath);
		chmodSync(linked.credentialDirectory, 0o500);
		assert.throws(
			() =>
				prepareOperationalRecoveryJournalSealV2CredentialsFixture({
					credentialDirectory: linked.credentialDirectory,
				}),
			/unavailable/,
		);

		assert.throws(
			() =>
				prepareOperationalRecoveryJournalSealV2CredentialsFixture({
					credentialDirectory: exact.credentialDirectory,
					extra: true,
				}),
			/unavailable/,
		);
		const accessor = {};
		Object.defineProperty(accessor, "credentialDirectory", {
			get: () => exact.credentialDirectory,
			enumerable: true,
		});
		assert.throws(
			() => prepareOperationalRecoveryJournalSealV2CredentialsFixture(accessor),
			/unavailable/,
		);
	} finally {
		cleanupCredentials(writable);
		cleanupCredentials(linked);
		cleanupCredentials(exact);
	}
});
