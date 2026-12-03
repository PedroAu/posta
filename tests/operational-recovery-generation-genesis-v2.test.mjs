import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { deriveOperationalAuthorityGenerationGenesisV2 } from "../server/intake/operational-authority-generation-genesis-v2.mjs";
import {
	operationalAuthorityHandoverClosedSigningBytes,
	verifyOperationalAuthorityHandoverClosed,
} from "../server/intake/operational-authority-handover-closed-contract.mjs";
import {
	claimOperationalRecoveryGenerationGenesisV2Fixture,
	inspectOperationalRecoveryGenerationGenesisV2Fixture,
	openOperationalRecoveryGenerationGenesisV2Fixture,
	prepareOperationalRecoveryGenerationGenesisV2Fixture,
} from "../server/intake/operational-recovery-generation-genesis-v2.mjs";

const originalEnvironment = Object.freeze({
	nodeEnv: process.env.NODE_ENV,
	testSlice: process.env.POSTA_TEST_SLICE,
});
process.env.NODE_ENV = "test";
process.env.POSTA_TEST_SLICE = "1";
process.once("exit", () => {
	if (originalEnvironment.nodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = originalEnvironment.nodeEnv;
	if (originalEnvironment.testSlice === undefined)
		delete process.env.POSTA_TEST_SLICE;
	else process.env.POSTA_TEST_SLICE = originalEnvironment.testSlice;
});

const h = (character) => character.repeat(64);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const exactKey = (byte) => {
	const key = new Uint8Array(new ArrayBuffer(32));
	key.fill(byte);
	return key;
};
const mainKey = exactKey(3);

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

function recordDigests(value) {
	return {
		...value,
		oldGenerationRecordSha256: sha256(generationRecordBytes(value, false)),
		newGenerationRecordSha256: sha256(generationRecordBytes(value, true)),
		oldDlqHeadSha256: sha256(
			Buffer.from(
				JSON.stringify([
					"posta/operational-authority-dlq-head/v2",
					value.installationId,
					"INITIAL",
					"READY",
				]),
			),
		),
	};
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
			commitment: h("0"),
			snapshot: h("f"),
		},
		oldDlqHead: { form: "INITIAL", state: "READY" },
	};
	const provisional = recordDigests(base);
	const genesis = deriveOperationalAuthorityGenerationGenesisV2(
		provisional,
		mainKey,
	);
	const payload = recordDigests({ ...provisional, newGenesis: genesis });
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const bytes = operationalAuthorityHandoverClosedSigningBytes(payload);
	return verifyOperationalAuthorityHandoverClosed({
		envelope: {
			payload,
			signature: sign(null, bytes, privateKey).toString("base64url"),
		},
		publicKey,
		expectedDigest: sha256(bytes),
	});
}

function journalIdentity(verified) {
	return {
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
	};
}

function stagingProof(overrides = {}) {
	return {
		protocol: "OPERATIONAL_RECOVERY_STAGING_CLOSED_V2",
		stagingId: "staging-v2-abcdef",
		archiveId: "archive-abcdef",
		workspaceId: "recovery-v2-abcdef",
		archiveHandoffSha256: h("1"),
		replayFinalizedSha256: h("2"),
		linkSha256: h("3"),
		manifestSha256: h("4"),
		sealedSha256: h("5"),
		historicalArtifactBindingVerified: true,
		preReplayCopyIdentityVerified: true,
		stagedCopyBound: true,
		physicalTableBound: false,
		authorityCurrent: false,
		authorityHeadVerified: false,
		recoveryValidated: false,
		recoveryPermitted: false,
		activationPermitted: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		retryPermitted: false,
		send: false,
		production: false,
		productionReady: false,
		...overrides,
	};
}

function fixture(overrides = {}) {
	const verified = overrides.verifiedHandover ?? verifiedHandover();
	return {
		verifiedHandover: verified,
		journalIdentity: overrides.journalIdentity ?? journalIdentity(verified),
		stagingProof: overrides.stagingProof ?? stagingProof(),
		oldSpoolHead: overrides.oldSpoolHead ?? {
			position: "9",
			version: "21",
			commitment: h("6"),
			snapshot: h("7"),
		},
		stagedMainSnapshot:
			overrides.stagedMainSnapshot ?? verified.payload.newGenesis.snapshot,
		stagedSpoolSnapshot: overrides.stagedSpoolSnapshot ?? h("8"),
		newMainIntegrityKey: overrides.newMainIntegrityKey ?? exactKey(3),
		newSpoolIntegrityKey: overrides.newSpoolIntegrityKey ?? exactKey(4),
	};
}

test("fixture derives a hypothetical spool genesis without claiming staging provenance", () => {
	const first = prepareOperationalRecoveryGenerationGenesisV2Fixture(fixture());
	assert.equal(Object.getPrototypeOf(first), null);
	const opened = openOperationalRecoveryGenerationGenesisV2Fixture(
		claimOperationalRecoveryGenerationGenesisV2Fixture(first),
	);
	assert.equal(opened.mainGenesis.position, "0");
	assert.equal(opened.mainGenesis.version, "42");
	assert.equal(opened.spoolGenesis.position, "0");
	assert.equal(opened.spoolGenesis.version, "22");
	assert.equal(opened.spoolGenesis.snapshot, h("8"));
	assert.match(opened.spoolGenesis.commitment, /^[a-f0-9]{64}$/);
	assert.equal(opened.identity.stagingId, "staging-v2-abcdef");
	assert.equal(opened.stagingPackageBound, false);
	assert.match(opened.bindingSha256, /^[a-f0-9]{64}$/);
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
		"production",
		"productionReady",
	])
		assert.equal(opened[gate], false, gate);
	assert.equal("key" in opened, false);
	assert.equal("path" in opened, false);
});

test("capabilities and sessions are one-shot and inspection remains opaque", () => {
	const capability = prepareOperationalRecoveryGenerationGenesisV2Fixture(
		fixture(),
	);
	const session =
		claimOperationalRecoveryGenerationGenesisV2Fixture(capability);
	assert.throws(
		() => claimOperationalRecoveryGenerationGenesisV2Fixture(capability),
		/unavailable/,
	);
	const inspected =
		inspectOperationalRecoveryGenerationGenesisV2Fixture(session);
	assert.equal(inspected.mainGenesisVerified, true);
	assert.equal(inspected.spoolGenesisDerived, true);
	assert.equal(inspected.stagingPackageBound, false);
	assert.equal("mainGenesis" in inspected, false);
	assert.equal("spoolGenesis" in inspected, false);
	assert.throws(
		() => inspectOperationalRecoveryGenerationGenesisV2Fixture(session),
		/unavailable/,
	);
});

test("derivation is deterministic and changes under staged-package drift", () => {
	const open = (value) =>
		openOperationalRecoveryGenerationGenesisV2Fixture(
			claimOperationalRecoveryGenerationGenesisV2Fixture(
				prepareOperationalRecoveryGenerationGenesisV2Fixture(value),
			),
		);
	const verified = verifiedHandover();
	const one = open(fixture({ verifiedHandover: verified }));
	const two = open(fixture({ verifiedHandover: verified }));
	assert.equal(one.spoolGenesis.commitment, two.spoolGenesis.commitment);
	assert.equal(one.bindingSha256, two.bindingSha256);
	const changed = open(
		fixture({
			verifiedHandover: verified,
			stagingProof: stagingProof({ sealedSha256: h("9") }),
		}),
	);
	assert.notEqual(one.spoolGenesis.commitment, changed.spoolGenesis.commitment);
	assert.notEqual(one.bindingSha256, changed.bindingSha256);
});

test("identity drift, open staging gates, bad snapshots and aliased keys fail closed", () => {
	const verified = verifiedHandover();
	for (const value of [
		fixture({
			verifiedHandover: verified,
			journalIdentity: {
				...journalIdentity(verified),
				newGenerationId: "generation-drift",
			},
		}),
		fixture({ stagingProof: stagingProof({ authorityCurrent: true }) }),
		fixture({ stagedMainSnapshot: h("0") }),
		fixture({ newSpoolIntegrityKey: exactKey(3) }),
		fixture({
			oldSpoolHead: {
				position: "0",
				version: "18446744073709551615",
				commitment: h("1"),
				snapshot: h("2"),
			},
		}),
	])
		assert.throws(
			() => prepareOperationalRecoveryGenerationGenesisV2Fixture(value),
			/unavailable/,
		);
});

test("accessors, proxies, extra fields and non-exact byte views are rejected", () => {
	const accessor = fixture();
	Object.defineProperty(accessor, "stagedSpoolSnapshot", {
		get: () => h("8"),
		enumerable: true,
	});
	const extra = { ...fixture(), extra: true };
	const bufferKey = fixture({ newMainIntegrityKey: Buffer.alloc(32, 3) });
	const offset = new Uint8Array(new ArrayBuffer(33), 1, 32);
	offset.fill(4);
	for (const value of [
		accessor,
		extra,
		new Proxy(fixture(), {}),
		bufferKey,
		fixture({ newSpoolIntegrityKey: offset }),
	])
		assert.throws(
			() => prepareOperationalRecoveryGenerationGenesisV2Fixture(value),
			/unavailable/,
		);
});

test("fixture exports are unavailable outside the explicit test slice", () => {
	const nodeEnv = process.env.NODE_ENV;
	const testSlice = process.env.POSTA_TEST_SLICE;
	const lambdaName = process.env.AWS_LAMBDA_FUNCTION_NAME;
	try {
		delete process.env.POSTA_TEST_SLICE;
		assert.throws(
			() => prepareOperationalRecoveryGenerationGenesisV2Fixture(fixture()),
			/unavailable/,
		);
		process.env.POSTA_TEST_SLICE = "1";
		process.env.NODE_ENV = "production";
		assert.throws(
			() => prepareOperationalRecoveryGenerationGenesisV2Fixture(fixture()),
			/unavailable/,
		);
		process.env.NODE_ENV = "test";
		process.env.AWS_LAMBDA_FUNCTION_NAME = "forbidden";
		assert.throws(
			() => prepareOperationalRecoveryGenerationGenesisV2Fixture(fixture()),
			/unavailable/,
		);
	} finally {
		if (lambdaName === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME;
		else process.env.AWS_LAMBDA_FUNCTION_NAME = lambdaName;
		process.env.NODE_ENV = nodeEnv;
		process.env.POSTA_TEST_SLICE = testSlice;
	}
});
