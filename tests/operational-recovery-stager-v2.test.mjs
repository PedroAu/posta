import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	sign,
} from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { FRESHNESS_JOURNAL_SCHEMA } from "../server/intake/journal-schema.mjs";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import { deriveOperationalAuthorityGenerationGenesisV2 } from "../server/intake/operational-authority-generation-genesis-v2.mjs";
import {
	operationalAuthorityHandoverClosedSigningBytes,
	verifyOperationalAuthorityHandoverClosed,
} from "../server/intake/operational-authority-handover-closed-contract.mjs";
import {
	claimOperationalRecoveryHistoricalArchive,
	createOperationalRecoveryHistoricalArchiveFixture,
	loadOperationalRecoveryHistoricalArchiveFixture,
} from "../server/intake/operational-recovery-archive-engine.mjs";
import {
	inspectOperationalRecoveryGenerationGenesisColdV2Fixture,
	loadOperationalRecoveryGenerationGenesisColdV2Fixture,
} from "../server/intake/operational-recovery-generation-genesis-cold-loader-v2.mjs";
import {
	claimOperationalRecoveryGenerationGenesisPhaseV2Fixture,
	inspectOperationalRecoveryGenerationGenesisPhaseV2Fixture,
	installOperationalRecoveryGenerationGenesesV2Fixture,
} from "../server/intake/operational-recovery-generation-genesis-installer-v2.mjs";
import {
	claimOperationalRecoveryGenerationGenesisV2Fixture,
	prepareOperationalRecoveryGenerationGenesisV2Fixture,
} from "../server/intake/operational-recovery-generation-genesis-v2.mjs";
import {
	claimOperationalRecoveryGenerationInstallCandidateV2Fixture,
	claimOperationalRecoveryGenerationInstallCandidateV2ForGenesisFixture,
	inspectOperationalRecoveryGenerationInstallCandidateV2Fixture,
	prepareOperationalRecoveryGenerationInstallCandidateV2Fixture,
} from "../server/intake/operational-recovery-generation-install-candidate-v2.mjs";
import {
	claimOperationalRecoveryGenerationPackageV2Fixture,
	claimOperationalRecoveryGenerationPackageV2ForInstallationFixture,
	inspectOperationalRecoveryGenerationPackageV2Fixture,
	loadOperationalRecoveryGenerationPackageV2Fixture,
	prepareOperationalRecoveryGenerationPackageV2Fixture,
} from "../server/intake/operational-recovery-generation-package-v2.mjs";
import { prepareOperationalRecoveryJournalSealV2Fixture } from "../server/intake/operational-recovery-journal-seal-v2-engine.mjs";
import {
	finalizeOperationalRecoveryReplayV2,
	openOperationalRecoveryReplayV2Copies,
	prepareOperationalRecoveryReplayV2Fixture,
	sealOperationalRecoveryReplayV2Report,
} from "../server/intake/operational-recovery-replay-v2-engine.mjs";
import {
	claimOperationalRecoveryStagingV2,
	claimOperationalRecoveryStagingV2ForGenerationFixture,
	inspectOperationalRecoveryStagingV2,
	loadOperationalRecoveryStagingV2,
	loadOperationalRecoveryStagingV2Fixture,
	operationalRecoveryStagerV2ProductionIdentity,
	prepareOperationalRecoveryStagingV2Fixture,
	stageOperationalRecoveryV2,
} from "../server/intake/operational-recovery-stager-engine.mjs";
import {
	computeCandidateOrderedSpoolCommitment,
	computeOperationalOrderedSpoolCommitmentV2,
	prepareOperationalOrderedSpoolCheckpointV2ContextFixture,
} from "../server/intake/spool-checkpoint.mjs";
import { initializeManagedSpoolSchema } from "../server/intake/spool-schema.mjs";
import { initializeCandidateReceiptOrder } from "../server/intake/spool-sequence-candidate.mjs";
import { assertEmptyOrSqliteRuntimeWarning } from "./helpers/sqlite-runtime-stderr.mjs";

const originalEnvironment = Object.freeze({
	nodeEnv: process.env.NODE_ENV,
	testSlice: process.env.POSTA_TEST_SLICE,
});
before(() => {
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
});
after(() => {
	if (originalEnvironment.nodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = originalEnvironment.nodeEnv;
	if (originalEnvironment.testSlice === undefined)
		delete process.env.POSTA_TEST_SLICE;
	else process.env.POSTA_TEST_SLICE = originalEnvironment.testSlice;
});

const h = (character) => character.repeat(64);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value) => Buffer.from(`${JSON.stringify(value)}\n`);
const exactKey = (byte) => {
	const key = new Uint8Array(new ArrayBuffer(32));
	key.fill(byte);
	return key;
};
const identity = Object.freeze({
	installationId: "posta-rhcursos",
	mainStoreId: "main-store",
	spoolStoreId: "spool-store",
	oldGenerationId: "generation-old",
	newGenerationId: "generation-new",
	oldEpochId: "epoch-old",
	newEpochId: "epoch-new",
	oldPolicyVersion: "policy-old",
	newPolicyVersion: "policy-new",
});
const keys = Object.freeze({
	oldMain: Buffer.alloc(32, 1),
	oldSpool: Buffer.alloc(32, 2),
	newMain: Buffer.alloc(32, 3),
	newSpool: Buffer.alloc(32, 4),
});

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

function verifiedHandover(oldHead, newSnapshot = h("0")) {
	const base = {
		format: 1,
		protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2",
		handoverId: "11111111-1111-4111-8111-111111111111",
		installationId: identity.installationId,
		storeId: identity.mainStoreId,
		oldGenerationId: identity.oldGenerationId,
		newGenerationId: identity.newGenerationId,
		oldEpochId: identity.oldEpochId,
		newEpochId: identity.newEpochId,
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
		oldHead,
		newGenesis: {
			position: "0",
			version: "2",
			commitment: h("f"),
			snapshot: newSnapshot,
		},
		oldDlqHead: { form: "INITIAL", state: "READY" },
	};
	const provisional = {
		...base,
		oldGenerationRecordSha256: sha256(generationRecordBytes(base, false)),
		newGenerationRecordSha256: sha256(generationRecordBytes(base, true)),
		oldDlqHeadSha256: sha256(
			Buffer.from(
				JSON.stringify([
					"posta/operational-authority-dlq-head/v2",
					base.installationId,
					"INITIAL",
					"READY",
				]),
			),
		),
	};
	const finalBase = {
		...base,
		newGenesis: deriveOperationalAuthorityGenerationGenesisV2(
			provisional,
			keys.newMain,
		),
	};
	const payload = {
		...finalBase,
		oldGenerationRecordSha256: provisional.oldGenerationRecordSha256,
		newGenerationRecordSha256: sha256(generationRecordBytes(finalBase, true)),
		oldDlqHeadSha256: provisional.oldDlqHeadSha256,
	};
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

function createMain(path) {
	const db = new DatabaseSync(path);
	db.exec(`CREATE TABLE jobs(id TEXT,tenant TEXT,email TEXT,status TEXT);
		CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT);
		CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT, UNIQUE(tenant,email));
		CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT);
		${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
	const options = {
		db,
		installationId: identity.installationId,
		storeId: identity.mainStoreId,
		generationId: identity.oldGenerationId,
		epochId: identity.oldEpochId,
		policyVersion: identity.oldPolicyVersion,
		integrityKey: keys.oldMain,
		assertFence: () => true,
		maxRows: 1_000,
		maxBytes: 1_000_000,
	};
	db.exec("BEGIN");
	const snapshot = computeMainCommitment(options).commitment;
	db.exec("ROLLBACK");
	const genesis = {
		position: "0",
		version: "1",
		commitment: h("d"),
		snapshot,
	};
	db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(
		genesis.position,
		genesis.version,
		genesis.commitment,
		genesis.snapshot,
	);
	db.close();
	chmodSync(path, 0o400);
	return genesis;
}

function createSpool(path) {
	const db = new DatabaseSync(path);
	db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
	initializeManagedSpoolSchema(db);
	initializeCandidateReceiptOrder(db);
	db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
	db.exec("COMMIT");
	const options = {
		db,
		installationId: identity.installationId,
		storeId: identity.spoolStoreId,
		generationId: identity.oldGenerationId,
		epochId: identity.oldEpochId,
		policyVersion: identity.oldPolicyVersion,
		integrityKey: keys.oldSpool,
		assertFence: () => true,
		maxRows: 1_000,
		maxBytes: 1_000_000,
	};
	db.exec("BEGIN");
	const snapshot = computeCandidateOrderedSpoolCommitment(options).commitment;
	db.exec("ROLLBACK");
	const genesis = {
		position: "0",
		version: "1",
		commitment: h("e"),
		snapshot,
	};
	db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(
		genesis.position,
		genesis.version,
		genesis.commitment,
		genesis.snapshot,
	);
	db.close();
	chmodSync(path, 0o400);
	return genesis;
}

function report() {
	return {
		version: 1,
		phase: "COPY_REPLAYED_CLOSED",
		installationId: identity.installationId,
		tenantId: "tenant-a",
		generationId: identity.oldGenerationId,
		policyVersion: identity.oldPolicyVersion,
		startedAt: "2026-12-01T12:00:00.000Z",
		finishedAt: "2026-12-01T12:00:01.000Z",
		batchLimit: 100,
		examined: 0,
		applied: 0,
		alreadyApplied: 0,
		quarantined: 0,
		deferred: 0,
		reconciliationRequired: true,
		clean: false,
		authorityCurrent: false,
		authorityHeadVerified: false,
		physicalTableBound: false,
		externalOutcomeConfirmed: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
		productionReady: false,
	};
}

function journalSeal(f, overrides = {}, materialOverrides = {}) {
	const material = { ...keys, ...materialOverrides };
	const entries = [
		[
			"old-main-journal",
			"old-main-key",
			identity.mainStoreId,
			identity.oldGenerationId,
			identity.oldEpochId,
			material.oldMain,
		],
		[
			"old-spool-journal",
			"old-spool-key",
			identity.spoolStoreId,
			identity.oldGenerationId,
			identity.oldEpochId,
			material.oldSpool,
		],
		[
			"new-main-journal",
			"new-main-key",
			identity.mainStoreId,
			identity.newGenerationId,
			identity.newEpochId,
			material.newMain,
		],
		[
			"new-spool-journal",
			"new-spool-key",
			identity.spoolStoreId,
			identity.newGenerationId,
			identity.newEpochId,
			material.newSpool,
		],
	].map(([purpose, keyId, storeId, generationId, epochId, material]) => ({
		purpose,
		keyId,
		storeId,
		generationId,
		epochId,
		material: material.toString("base64url"),
	}));
	const keyringBytes = canonical({
		version: 2,
		protocol: "OPERATIONAL_RECOVERY_JOURNAL_KEYRING_CLOSED_V2",
		handoverId: f.verified.payload.handoverId,
		entries,
	});
	const manifest = {
		version: 2,
		protocol: "OPERATIONAL_RECOVERY_JOURNAL_SEAL_CLOSED_V2",
		handoverId: f.verified.payload.handoverId,
		installationId: identity.installationId,
		mainStoreId: identity.mainStoreId,
		spoolStoreId: identity.spoolStoreId,
		oldGenerationId: identity.oldGenerationId,
		newGenerationId: identity.newGenerationId,
		oldEpochId: identity.oldEpochId,
		newEpochId: identity.newEpochId,
		oldPolicyVersion: identity.oldPolicyVersion,
		newPolicyVersion: identity.newPolicyVersion,
		oldRootVersion: f.verified.payload.oldRootVersion,
		newRootVersion: f.verified.payload.newRootVersion,
		handoverDigest: f.verified.digest,
		handoverSignerDigest: f.verified.signerDigest,
		oldMainGenesis: f.mainGenesis,
		oldSpoolGenesis: f.spoolGenesis,
		journalKeyringSha256: sha256(keyringBytes),
		...overrides,
	};
	return prepareOperationalRecoveryJournalSealV2Fixture({
		manifestBytes: canonical(manifest),
		keyringBytes,
		verifiedHandover: f.verified,
	});
}

function archiveReference(f) {
	const directory = join(f.archiveRoot, readdirSync(f.archiveRoot)[0]);
	const handoff = readFileSync(join(directory, "archive-handoff.json"));
	return canonical({
		version: 1,
		protocol: "OPERATIONAL_RECOVERY_ARCHIVE_REFERENCE_CLOSED_V1",
		archiveId: JSON.parse(handoff).archiveId,
		handoffSha256: sha256(handoff),
	});
}

function loadArchiveSession(f) {
	return claimOperationalRecoveryHistoricalArchive(
		loadOperationalRecoveryHistoricalArchiveFixture({
			archiveRoot: f.archiveRoot,
			credentialDirectory: f.archiveCredentials,
		}),
	);
}

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posta-stager-v2-")));
	const source = join(root, "source");
	const archiveRoot = join(root, "archives");
	const workspaceRoot = join(root, "workspaces");
	const stagingRoot = join(root, "staged");
	const archiveCredentials = join(root, "archive-credentials");
	for (const directory of [
		source,
		archiveRoot,
		workspaceRoot,
		stagingRoot,
		archiveCredentials,
	])
		mkdirSync(directory, { mode: 0o700 });
	const mainGenesis = createMain(join(source, "main.sqlite"));
	const spoolGenesis = createSpool(join(source, "spool.sqlite"));
	const dirty = Buffer.from("POSTA_RECOVERY_DIRTY_V1\n");
	writeFileSync(join(source, "generation.dirty"), dirty, { mode: 0o400 });
	const inventory = {
		version: 1,
		installationId: identity.installationId,
		storeId: identity.mainStoreId,
		generationId: identity.oldGenerationId,
		epochId: identity.oldEpochId,
		policyVersion: identity.oldPolicyVersion,
		rootDigest: h("1"),
		bindingDigest: h("2"),
		mainSha256: sha256(readFileSync(join(source, "main.sqlite"))),
		spoolSha256: sha256(readFileSync(join(source, "spool.sqlite"))),
		dirtySha256: sha256(dirty),
	};
	writeFileSync(join(source, "inventory-manifest.json"), canonical(inventory), {
		mode: 0o400,
	});
	chmodSync(source, 0o500);
	createOperationalRecoveryHistoricalArchiveFixture({
		archiveRoot,
		sourceDirectory: source,
	});
	const referenceBytes = archiveReference({ archiveRoot });
	writeFileSync(
		join(archiveCredentials, "posta-recovery-archive-handoff-ref"),
		referenceBytes,
		{ mode: 0o400 },
	);
	chmodSync(archiveCredentials, 0o500);
	const replay = prepareOperationalRecoveryReplayV2Fixture({
		archiveSession: loadArchiveSession({ archiveRoot, archiveCredentials }),
		workspaceRoot,
	});
	openOperationalRecoveryReplayV2Copies(replay);
	const finalized = finalizeOperationalRecoveryReplayV2(
		replay,
		sealOperationalRecoveryReplayV2Report(replay, report()),
	);
	const verified = verifiedHandover(mainGenesis);
	return {
		root,
		source,
		archiveRoot,
		workspaceRoot,
		stagingRoot,
		archiveCredentials,
		mainGenesis,
		spoolGenesis,
		verified,
		replayCapability: finalized.handoverCapability,
	};
}

function cleanup(f) {
	for (const directory of [f.source, f.archiveCredentials])
		try {
			chmodSync(directory, 0o700);
		} catch {}
	rmSync(f.root, { recursive: true, force: true });
}

async function stage(f, overrides = {}) {
	return prepareOperationalRecoveryStagingV2Fixture({
		archiveSession: loadArchiveSession(f),
		replayCapability: f.replayCapability,
		verifiedHandover: f.verified,
		journalSealCapability: journalSeal(f),
		stagingRoot: f.stagingRoot,
		crashAfter: "",
		...overrides,
	});
}

test("stager V2 binds archive, replay, journals and fresh staged inodes before sealing", async () => {
	const f = fixture();
	try {
		const result = await stage(f);
		const directory = join(f.stagingRoot, result.stagingId);
		assert.deepEqual(readdirSync(directory).sort(), [
			"generation.dirty",
			"main.sqlite",
			"new-genesis.required",
			"reconciliation.required",
			"recovery-link-v2.json",
			"spool.sqlite",
			"staging-manifest-v2.json",
			"staging.sealed",
		]);
		const replayDirectory = join(
			f.workspaceRoot,
			readdirSync(f.workspaceRoot)[0],
		);
		for (const name of ["main.sqlite", "spool.sqlite"]) {
			const replay = lstatSync(join(replayDirectory, name));
			const staged = lstatSync(join(directory, name));
			assert.notEqual(
				`${replay.dev}:${replay.ino}`,
				`${staged.dev}:${staged.ino}`,
			);
			assert.equal(
				sha256(readFileSync(join(replayDirectory, name))),
				sha256(readFileSync(join(directory, name))),
			);
		}
		const link = JSON.parse(
			readFileSync(join(directory, "recovery-link-v2.json"), "utf8"),
		);
		assert.equal(link.mainStoreId, identity.mainStoreId);
		assert.equal(link.spoolStoreId, identity.spoolStoreId);
		assert.equal(
			link.archiveMainSha256,
			sha256(
				readFileSync(
					join(
						f.archiveRoot,
						readdirSync(f.archiveRoot)[0],
						"archive-main.sqlite",
					),
				),
			),
		);
		assert.equal(
			link.replayedMainSha256,
			sha256(readFileSync(join(replayDirectory, "main.sqlite"))),
		);
		assert.match(link.journalSealBindingSha256, /^[a-f0-9]{64}$/);
		assert.match(link.mainVerificationKey, /^[A-Za-z0-9_-]{59}$/);
		assert.match(link.spoolVerificationKey, /^[A-Za-z0-9_-]{59}$/);
		const directlyReusedMainKey = createPublicKey(
			createPrivateKey({
				key: Buffer.concat([
					Buffer.from("302e020100300506032b657004220420", "hex"),
					keys.newMain,
				]),
				format: "der",
				type: "pkcs8",
			}),
		)
			.export({ format: "der", type: "spki" })
			.toString("base64url");
		const directlyReusedSpoolKey = createPublicKey(
			createPrivateKey({
				key: Buffer.concat([
					Buffer.from("302e020100300506032b657004220420", "hex"),
					keys.newSpool,
				]),
				format: "der",
				type: "pkcs8",
			}),
		)
			.export({ format: "der", type: "spki" })
			.toString("base64url");
		assert.notEqual(link.mainVerificationKey, directlyReusedMainKey);
		assert.notEqual(link.spoolVerificationKey, directlyReusedSpoolKey);
		assert.notEqual(link.mainVerificationKey, link.spoolVerificationKey);
		assert.match(link.mainSignature, /^[A-Za-z0-9_-]{86}$/);
		assert.match(link.spoolSignature, /^[A-Za-z0-9_-]{86}$/);
		const inspected = inspectOperationalRecoveryStagingV2(
			claimOperationalRecoveryStagingV2(result.capability),
		);
		assert.equal(inspected.historicalArtifactBindingVerified, true);
		assert.equal(inspected.preReplayCopyIdentityVerified, true);
		assert.equal(inspected.stagedCopyBound, true);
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
			assert.equal(inspected[gate], false, gate);
		assert.equal("path" in inspected, false);
		assert.throws(
			() => claimOperationalRecoveryStagingV2(result.capability),
			/unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("cold reload revalidates the full physical package and rejects V1 references", async () => {
	const f = fixture();
	try {
		const result = await stage(f);
		const loaded = loadOperationalRecoveryStagingV2Fixture({
			stagingRoot: f.stagingRoot,
			referenceBytes: result.referenceBytes,
		});
		const inspected = inspectOperationalRecoveryStagingV2(
			claimOperationalRecoveryStagingV2(loaded),
		);
		assert.equal(inspected.stagingId, result.stagingId);
		const v1 = Buffer.from(
			result.referenceBytes
				.toString("utf8")
				.replace('"version":2', '"version":1')
				.replace("REFERENCE_CLOSED_V2", "REFERENCE_CLOSED_V1"),
		);
		assert.throws(
			() =>
				loadOperationalRecoveryStagingV2Fixture({
					stagingRoot: f.stagingRoot,
					referenceBytes: v1,
				}),
			/unavailable/,
		);
		assert.throws(
			() => loadOperationalRecoveryStagingV2("caller-input"),
			/unavailable/,
		);
		await assert.rejects(
			() =>
				stageOperationalRecoveryV2({
					archiveSession: Object.freeze({}),
					replayCapability: Object.freeze({}),
					verifiedHandover: Object.freeze({}),
					journalSealCapability: Object.freeze({}),
				}),
			/unavailable/,
		);
		assert.deepEqual(operationalRecoveryStagerV2ProductionIdentity(), {
			archiveRoot: "/var/lib/posta-recovery/archives",
			replayRoot: "/var/lib/posta-recovery/workspaces-v2",
			stagingRoot: "/var/lib/posta-recovery/staged-v2",
			materializerCredentialDirectory:
				"/run/credentials/posta-coordinator-recovery-staging-v2-materialize.service",
			validatorCredentialDirectory:
				"/run/credentials/posta-coordinator-recovery-staging-v2-only.service",
			materializerUnit:
				"posta-coordinator-recovery-staging-v2-materialize.service",
			validatorUnit: "posta-coordinator-recovery-staging-v2-only.service",
		});
	} finally {
		cleanup(f);
	}
});

test("fixed production surface exposes no fixture or internal physical bridge", async () => {
	const surface = await import(
		"../server/intake/operational-recovery-stager.mjs"
	);
	assert.deepEqual(Object.keys(surface).sort(), [
		"claimOperationalRecoveryStagingV2",
		"inspectOperationalRecoveryStagingV2",
		"loadOperationalRecoveryStagingV2",
		"operationalRecoveryStagerV2ProductionIdentity",
		"stageOperationalRecoveryV2",
	]);
});

test("cold reload rejects causal drift and unverifiable link signatures", async (t) => {
	for (const mutation of ["causality", "signature"]) {
		await t.test(mutation, async () => {
			const f = fixture();
			try {
				const result = await stage(f);
				const directory = join(f.stagingRoot, result.stagingId);
				let reference = JSON.parse(result.referenceBytes);
				if (mutation === "causality") {
					const manifestPath = join(directory, "staging-manifest-v2.json");
					const sealedPath = join(directory, "staging.sealed");
					const manifest = JSON.parse(readFileSync(manifestPath));
					manifest.archiveId = "archive-causal-drift";
					chmodSync(manifestPath, 0o600);
					writeFileSync(manifestPath, canonical(manifest), { mode: 0o400 });
					chmodSync(manifestPath, 0o400);
					const sealed = JSON.parse(readFileSync(sealedPath));
					sealed.archiveId = manifest.archiveId;
					sealed.manifestSha256 = sha256(canonical(manifest));
					chmodSync(sealedPath, 0o600);
					writeFileSync(sealedPath, canonical(sealed), { mode: 0o400 });
					chmodSync(sealedPath, 0o400);
					reference = {
						...reference,
						archiveId: manifest.archiveId,
						sealedSha256: sha256(canonical(sealed)),
					};
				} else {
					const linkPath = join(directory, "recovery-link-v2.json");
					const manifestPath = join(directory, "staging-manifest-v2.json");
					const sealedPath = join(directory, "staging.sealed");
					const link = JSON.parse(readFileSync(linkPath));
					link.mainSignature = `${
						link.mainSignature.startsWith("A") ? "B" : "A"
					}${link.mainSignature.slice(1)}`;
					chmodSync(linkPath, 0o600);
					writeFileSync(linkPath, canonical(link), { mode: 0o400 });
					chmodSync(linkPath, 0o400);
					const manifest = JSON.parse(readFileSync(manifestPath));
					manifest.linkSha256 = sha256(canonical(link));
					chmodSync(manifestPath, 0o600);
					writeFileSync(manifestPath, canonical(manifest), { mode: 0o400 });
					chmodSync(manifestPath, 0o400);
					const sealed = JSON.parse(readFileSync(sealedPath));
					sealed.linkSha256 = manifest.linkSha256;
					sealed.manifestSha256 = sha256(canonical(manifest));
					chmodSync(sealedPath, 0o600);
					writeFileSync(sealedPath, canonical(sealed), { mode: 0o400 });
					chmodSync(sealedPath, 0o400);
					reference = { ...reference, sealedSha256: sha256(canonical(sealed)) };
				}
				assert.throws(
					() =>
						loadOperationalRecoveryStagingV2Fixture({
							stagingRoot: f.stagingRoot,
							referenceBytes: canonical(reference),
						}),
					/unavailable/,
				);
			} finally {
				cleanup(f);
			}
		});
	}
});

test("drift, sidecars, inode replacement and same-size no-op substitution are rejected on cold reload", async (t) => {
	for (const mutation of ["drift", "sidecar", "inode", "substitution"]) {
		await t.test(mutation, async () => {
			const f = fixture();
			try {
				const result = await stage(f);
				const directory = join(f.stagingRoot, result.stagingId);
				if (mutation === "drift")
					chmodSync(join(directory, "staging-manifest-v2.json"), 0o600);
				if (mutation === "sidecar")
					writeFileSync(join(directory, "main.sqlite-wal"), "x");
				if (mutation === "inode") {
					const path = join(directory, "main.sqlite");
					const replacement = join(directory, ".replacement");
					writeFileSync(replacement, readFileSync(path), { mode: 0o600 });
					renameSync(replacement, path);
				}
				if (mutation === "substitution") {
					const path = join(directory, "main.sqlite");
					const bytes = readFileSync(path);
					bytes[0] ^= 1;
					chmodSync(path, 0o600);
					writeFileSync(path, bytes, { mode: 0o600 });
				}
				assert.throws(
					() =>
						loadOperationalRecoveryStagingV2Fixture({
							stagingRoot: f.stagingRoot,
							referenceBytes: result.referenceBytes,
						}),
					/unavailable/,
				);
			} finally {
				cleanup(f);
			}
		});
	}
});

test("every modeled crash boundary before staging.sealed remains unconsumable", async (t) => {
	for (const crashAfter of [
		"archive-copied",
		"history-verified",
		"stores-copied",
		"predecessors-synced",
	]) {
		await t.test(crashAfter, async () => {
			const f = fixture();
			try {
				await assert.rejects(() => stage(f, { crashAfter }), /unavailable/);
				for (const directory of readdirSync(f.stagingRoot)) {
					assert.equal(
						readdirSync(join(f.stagingRoot, directory)).includes(
							"staging.sealed",
						),
						false,
					);
					assert.throws(
						() =>
							loadOperationalRecoveryStagingV2Fixture({
								stagingRoot: f.stagingRoot,
								referenceBytes: canonical({
									version: 2,
									protocol: "OPERATIONAL_RECOVERY_STAGING_REFERENCE_CLOSED_V2",
									stagingId: directory,
									archiveId: "archive-unsealed",
									workspaceId: "recovery-v2-unsealed",
									archiveHandoffSha256: h("1"),
									replayFinalizedSha256: h("2"),
									sealedSha256: h("3"),
								}),
							}),
						/unavailable/,
					);
				}
			} finally {
				cleanup(f);
			}
		});
	}
});

test("store, key, genesis, handover signer and old-head mismatches fail closed before a seal exists", async (t) => {
	for (const mismatch of ["store", "key", "genesis", "signer", "old-head"]) {
		await t.test(mismatch, async () => {
			const f = fixture();
			try {
				if (mismatch === "store") {
					assert.throws(
						() => journalSeal(f, { mainStoreId: "other-main" }),
						/unavailable/,
					);
					return;
				}
				if (mismatch === "old-head")
					f.verified = verifiedHandover({
						...f.mainGenesis,
						commitment: h("a"),
					});
				const badSeal =
					mismatch === "key"
						? journalSeal(f, {}, { oldMain: Buffer.alloc(32, 9) })
						: journalSeal(
								f,
								mismatch === "genesis"
									? { oldMainGenesis: { ...f.mainGenesis, commitment: h("a") } }
									: {},
							);
				if (mismatch === "signer") f.verified = verifiedHandover(f.mainGenesis);
				await assert.rejects(
					() =>
						prepareOperationalRecoveryStagingV2Fixture({
							archiveSession: loadArchiveSession(f),
							replayCapability: f.replayCapability,
							verifiedHandover: f.verified,
							journalSealCapability: badSeal,
							stagingRoot: f.stagingRoot,
							crashAfter: "",
						}),
					/unavailable/,
				);
				for (const directory of readdirSync(f.stagingRoot))
					assert.equal(
						readdirSync(join(f.stagingRoot, directory)).includes(
							"staging.sealed",
						),
						false,
					);
			} finally {
				cleanup(f);
			}
		});
	}
});

async function prepareGenerationPredecessor(f) {
	const staged = await stage(f);
	const generationRoot = join(f.root, "generations");
	const installationRoot = join(f.root, "generation-installed");
	mkdirSync(generationRoot, { mode: 0o700 });
	mkdirSync(installationRoot, { mode: 0o700 });
	const packaged = prepareOperationalRecoveryGenerationPackageV2Fixture({
		stagingSource: claimOperationalRecoveryStagingV2ForGenerationFixture(
			loadOperationalRecoveryStagingV2Fixture({
				stagingRoot: f.stagingRoot,
				referenceBytes: staged.referenceBytes,
			}),
		),
		generationRoot,
		crashAfter: "",
	});
	const predecessor = inspectOperationalRecoveryGenerationPackageV2Fixture(
		claimOperationalRecoveryGenerationPackageV2Fixture(packaged),
	);
	const predecessorSource =
		claimOperationalRecoveryGenerationPackageV2ForInstallationFixture(
			loadOperationalRecoveryGenerationPackageV2Fixture({
				generationRoot,
				referenceBytes: predecessor.referenceBytes,
			}),
		);
	return {
		staged,
		generationRoot,
		installationRoot,
		predecessor,
		predecessorSource,
	};
}

test("generation package copies sealed staging into new inodes and remains closed", async () => {
	const f = fixture();
	try {
		const staged = await stage(f);
		const generationRoot = join(f.root, "generations");
		mkdirSync(generationRoot, { mode: 0o700 });
		const stagingCapability = loadOperationalRecoveryStagingV2Fixture({
			stagingRoot: f.stagingRoot,
			referenceBytes: staged.referenceBytes,
		});
		const stagingSource =
			claimOperationalRecoveryStagingV2ForGenerationFixture(stagingCapability);
		const packageCapability =
			prepareOperationalRecoveryGenerationPackageV2Fixture({
				stagingSource,
				generationRoot,
				crashAfter: "",
			});
		assert.throws(
			() =>
				prepareOperationalRecoveryGenerationPackageV2Fixture({
					stagingSource,
					generationRoot,
					crashAfter: "",
				}),
			/unavailable/,
		);
		const result = inspectOperationalRecoveryGenerationPackageV2Fixture(
			claimOperationalRecoveryGenerationPackageV2Fixture(packageCapability),
		);
		const directory = join(generationRoot, result.generationPackageId);
		assert.deepEqual(readdirSync(directory).sort(), [
			"authority-finalization.required",
			"generation-link-v2.json",
			"generation-manifest-v2.json",
			"generation.claimed",
			"generation.dirty",
			"generation.sealed",
			"main.sqlite",
			"predecessor-staging-ref.json",
			"reconciliation.required",
			"spool.sqlite",
		]);
		const stagedDirectory = join(f.stagingRoot, staged.stagingId);
		for (const name of ["main.sqlite", "spool.sqlite"]) {
			const source = lstatSync(join(stagedDirectory, name));
			const generation = lstatSync(join(directory, name));
			assert.notEqual(
				`${source.dev}:${source.ino}`,
				`${generation.dev}:${generation.ino}`,
			);
			assert.equal(
				sha256(readFileSync(join(stagedDirectory, name))),
				sha256(readFileSync(join(directory, name))),
			);
		}
		assert.equal(result.generationPackageMaterialized, true);
		assert.equal(result.generationGenesesInstalled, false);
		assert.equal(result.generationPackageBound, false);
		assert.equal(result.generationColdReopened, false);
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
			assert.equal(result[gate], false, gate);
		const cold = inspectOperationalRecoveryGenerationPackageV2Fixture(
			claimOperationalRecoveryGenerationPackageV2Fixture(
				loadOperationalRecoveryGenerationPackageV2Fixture({
					generationRoot,
					referenceBytes: result.referenceBytes,
				}),
			),
		);
		assert.equal(cold.generationPackageId, result.generationPackageId);
		assert.equal(cold.sealedSha256, result.sealedSha256);
	} finally {
		cleanup(f);
	}
});

test("generation install candidate descends from the sealed copy without mutating it", async () => {
	const f = fixture();
	try {
		const prepared = await prepareGenerationPredecessor(f);
		const predecessorDirectory = join(
			prepared.generationRoot,
			prepared.predecessor.generationPackageId,
		);
		const predecessorSealPath = join(predecessorDirectory, "generation.sealed");
		const predecessorSealHash = sha256(readFileSync(predecessorSealPath));
		const candidateCapability =
			prepareOperationalRecoveryGenerationInstallCandidateV2Fixture({
				predecessorSource: prepared.predecessorSource,
				installationRoot: prepared.installationRoot,
				crashAfter: "",
			});
		assert.throws(
			() =>
				prepareOperationalRecoveryGenerationInstallCandidateV2Fixture({
					predecessorSource: prepared.predecessorSource,
					installationRoot: prepared.installationRoot,
					crashAfter: "",
				}),
			/unavailable/,
		);
		const result =
			inspectOperationalRecoveryGenerationInstallCandidateV2Fixture(
				claimOperationalRecoveryGenerationInstallCandidateV2Fixture(
					candidateCapability,
				),
			);
		const candidateDirectory = join(
			prepared.installationRoot,
			result.candidateId,
		);
		assert.deepEqual(readdirSync(candidateDirectory).sort(), [
			"authority-finalization.required",
			"cold-reopen.required",
			"generation-install-candidate.sealed",
			"generation-install-lineage-v2.json",
			"generation-install.claimed",
			"generation-install.dirty",
			"genesis-installation.required",
			"main.sqlite",
			"predecessor-generation-ref.json",
			"reconciliation.required",
			"spool.sqlite",
		]);
		for (const name of ["main.sqlite", "spool.sqlite"]) {
			const predecessorStat = lstatSync(join(predecessorDirectory, name));
			const candidateStat = lstatSync(join(candidateDirectory, name));
			assert.notEqual(
				`${predecessorStat.dev}:${predecessorStat.ino}`,
				`${candidateStat.dev}:${candidateStat.ino}`,
			);
			assert.equal(
				sha256(readFileSync(join(predecessorDirectory, name))),
				sha256(readFileSync(join(candidateDirectory, name))),
			);
		}
		assert.equal(
			sha256(readFileSync(predecessorSealPath)),
			predecessorSealHash,
		);
		assert.equal(
			result.predecessorPackageId,
			prepared.predecessor.generationPackageId,
		);
		assert.equal(result.generationDescendantCandidateMaterialized, true);
		assert.equal(result.generationGenesesInstalled, false);
		assert.equal(result.generationPackageBound, false);
		assert.equal(result.generationColdReopened, false);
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
			assert.equal(result[gate], false, gate);
	} finally {
		cleanup(f);
	}
});

test("install candidate rejects fake provenance and post-seal sidecars", async () => {
	const f = fixture();
	try {
		const fakeRoot = join(f.root, "fake-install");
		mkdirSync(fakeRoot, { mode: 0o700 });
		assert.throws(
			() =>
				prepareOperationalRecoveryGenerationInstallCandidateV2Fixture({
					predecessorSource: Object.freeze(Object.create(null)),
					installationRoot: fakeRoot,
					crashAfter: "",
				}),
			/unavailable/,
		);
		assert.deepEqual(readdirSync(fakeRoot), []);
		const prepared = await prepareGenerationPredecessor(f);
		const capability =
			prepareOperationalRecoveryGenerationInstallCandidateV2Fixture({
				predecessorSource: prepared.predecessorSource,
				installationRoot: prepared.installationRoot,
				crashAfter: "",
			});
		const [candidateId] = readdirSync(prepared.installationRoot);
		writeFileSync(
			join(prepared.installationRoot, candidateId, "main.sqlite-wal"),
			"forged",
		);
		assert.throws(
			() =>
				claimOperationalRecoveryGenerationInstallCandidateV2Fixture(capability),
			/unavailable/,
		);
		assert.throws(
			() =>
				claimOperationalRecoveryGenerationInstallCandidateV2Fixture(capability),
			/unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("every install-candidate crash boundary stays unsealed and leaves the predecessor valid", async (t) => {
	for (const crashAfter of ["claimed", "stores-copied", "predecessors-synced"])
		await t.test(crashAfter, async () => {
			const f = fixture();
			try {
				const prepared = await prepareGenerationPredecessor(f);
				assert.throws(
					() =>
						prepareOperationalRecoveryGenerationInstallCandidateV2Fixture({
							predecessorSource: prepared.predecessorSource,
							installationRoot: prepared.installationRoot,
							crashAfter,
						}),
					/unavailable/,
				);
				const directories = readdirSync(prepared.installationRoot);
				assert.equal(directories.length, 1);
				assert.equal(
					readdirSync(join(prepared.installationRoot, directories[0])).includes(
						"generation-install-candidate.sealed",
					),
					false,
				);
				const reloaded = inspectOperationalRecoveryGenerationPackageV2Fixture(
					claimOperationalRecoveryGenerationPackageV2Fixture(
						loadOperationalRecoveryGenerationPackageV2Fixture({
							generationRoot: prepared.generationRoot,
							referenceBytes: prepared.predecessor.referenceBytes,
						}),
					),
				);
				assert.equal(reloaded.sealedSha256, prepared.predecessor.sealedSha256);
			} finally {
				cleanup(f);
			}
		});
});

test("every generation package crash boundary remains unsealed and cold-unloadable", async (t) => {
	for (const crashAfter of ["claimed", "stores-copied", "predecessors-synced"])
		await t.test(crashAfter, async () => {
			const f = fixture();
			try {
				const staged = await stage(f);
				const generationRoot = join(f.root, "generations");
				mkdirSync(generationRoot, { mode: 0o700 });
				const source = claimOperationalRecoveryStagingV2ForGenerationFixture(
					loadOperationalRecoveryStagingV2Fixture({
						stagingRoot: f.stagingRoot,
						referenceBytes: staged.referenceBytes,
					}),
				);
				assert.throws(
					() =>
						prepareOperationalRecoveryGenerationPackageV2Fixture({
							stagingSource: source,
							generationRoot,
							crashAfter,
						}),
					/unavailable/,
				);
				const directories = readdirSync(generationRoot);
				assert.equal(directories.length, 1);
				assert.equal(
					readdirSync(join(generationRoot, directories[0])).includes(
						"generation.sealed",
					),
					false,
				);
				assert.throws(
					() =>
						loadOperationalRecoveryGenerationPackageV2Fixture({
							generationRoot,
							referenceBytes: canonical({
								version: 2,
								protocol: "OPERATIONAL_RECOVERY_GENERATION_REFERENCE_CLOSED_V2",
								generationPackageId: directories[0],
								sealedSha256: h("1"),
							}),
						}),
					/unavailable/,
				);
			} finally {
				cleanup(f);
			}
		});
});

test("generation cold load rejects drift without changing sealed staging", async () => {
	const f = fixture();
	try {
		const staged = await stage(f);
		const generationRoot = join(f.root, "generations");
		mkdirSync(generationRoot, { mode: 0o700 });
		const packaged = prepareOperationalRecoveryGenerationPackageV2Fixture({
			stagingSource: claimOperationalRecoveryStagingV2ForGenerationFixture(
				loadOperationalRecoveryStagingV2Fixture({
					stagingRoot: f.stagingRoot,
					referenceBytes: staged.referenceBytes,
				}),
			),
			generationRoot,
			crashAfter: "",
		});
		const result = inspectOperationalRecoveryGenerationPackageV2Fixture(
			claimOperationalRecoveryGenerationPackageV2Fixture(packaged),
		);
		const stagedSeal = join(f.stagingRoot, staged.stagingId, "staging.sealed");
		const stagedSealHash = sha256(readFileSync(stagedSeal));
		const path = join(
			generationRoot,
			result.generationPackageId,
			"generation-link-v2.json",
		);
		chmodSync(path, 0o600);
		assert.throws(
			() =>
				loadOperationalRecoveryGenerationPackageV2Fixture({
					generationRoot,
					referenceBytes: result.referenceBytes,
				}),
			/unavailable/,
		);
		assert.equal(sha256(readFileSync(stagedSeal)), stagedSealHash);
	} finally {
		cleanup(f);
	}
});

test("generation cold load rejects semantically forged metadata with a rehashed chain", async () => {
	const f = fixture();
	try {
		const staged = await stage(f);
		const generationRoot = join(f.root, "generations");
		mkdirSync(generationRoot, { mode: 0o700 });
		const packaged = prepareOperationalRecoveryGenerationPackageV2Fixture({
			stagingSource: claimOperationalRecoveryStagingV2ForGenerationFixture(
				loadOperationalRecoveryStagingV2Fixture({
					stagingRoot: f.stagingRoot,
					referenceBytes: staged.referenceBytes,
				}),
			),
			generationRoot,
			crashAfter: "",
		});
		const result = inspectOperationalRecoveryGenerationPackageV2Fixture(
			claimOperationalRecoveryGenerationPackageV2Fixture(packaged),
		);
		const directory = join(generationRoot, result.generationPackageId);
		const rewrite = (name, value) => {
			const path = join(directory, name);
			chmodSync(path, 0o600);
			writeFileSync(path, canonical(value));
			chmodSync(path, 0o400);
			return sha256(readFileSync(path));
		};
		const link = JSON.parse(
			readFileSync(join(directory, "generation-link-v2.json"), "utf8"),
		);
		link.protocol = "FORGED_OPERATIONAL_GENERATION_LINK";
		const linkSha256 = rewrite("generation-link-v2.json", link);
		const manifest = JSON.parse(
			readFileSync(join(directory, "generation-manifest-v2.json"), "utf8"),
		);
		manifest.linkSha256 = linkSha256;
		const manifestSha256 = rewrite("generation-manifest-v2.json", manifest);
		const sealed = JSON.parse(
			readFileSync(join(directory, "generation.sealed"), "utf8"),
		);
		sealed.linkSha256 = linkSha256;
		sealed.manifestSha256 = manifestSha256;
		const sealedSha256 = rewrite("generation.sealed", sealed);
		const reference = JSON.parse(result.referenceBytes.toString("utf8"));
		reference.sealedSha256 = sealedSha256;
		assert.throws(
			() =>
				loadOperationalRecoveryGenerationPackageV2Fixture({
					generationRoot,
					referenceBytes: canonical(reference),
				}),
			/unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

function checkpointInstalledCandidate(candidateDirectory) {
	const common = {
		installationId: identity.installationId,
		generationId: identity.newGenerationId,
		epochId: identity.newEpochId,
		policyVersion: identity.newPolicyVersion,
		assertFence: () => true,
		maxRows: 1_000,
		maxBytes: 1_000_000,
	};
	const main = new DatabaseSync(join(candidateDirectory, "main.sqlite"), {
		readOnly: true,
	});
	let mainSnapshot;
	try {
		main.exec("BEGIN");
		mainSnapshot = computeMainCommitment({
			...common,
			db: main,
			storeId: identity.mainStoreId,
			integrityKey: keys.newMain,
		}).commitment;
		main.exec("ROLLBACK");
	} finally {
		main.close();
	}
	const spool = new DatabaseSync(join(candidateDirectory, "spool.sqlite"), {
		readOnly: true,
	});
	let spoolSnapshot;
	try {
		spool.exec("PRAGMA foreign_keys=ON; BEGIN");
		spoolSnapshot = computeOperationalOrderedSpoolCommitmentV2(
			prepareOperationalOrderedSpoolCheckpointV2ContextFixture({
				...common,
				db: spool,
				storeId: identity.spoolStoreId,
				integrityKey: keys.newSpool,
			}),
		).commitment;
		spool.exec("ROLLBACK");
	} finally {
		spool.close();
	}
	return { mainSnapshot, spoolSnapshot };
}

function generationGenesisSession(f, staged, snapshots, stagingOverrides = {}) {
	const verified = verifiedHandover(f.mainGenesis, snapshots.mainSnapshot);
	const staging = { ...staged, ...stagingOverrides };
	const stagingProof = Object.fromEntries(
		[
			"protocol",
			"stagingId",
			"archiveId",
			"workspaceId",
			"archiveHandoffSha256",
			"replayFinalizedSha256",
			"linkSha256",
			"manifestSha256",
			"sealedSha256",
			"historicalArtifactBindingVerified",
			"preReplayCopyIdentityVerified",
			"stagedCopyBound",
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
		].map((field) => [field, staging[field]]),
	);
	const journalIdentity = {
		version: 2,
		protocol: "OPERATIONAL_RECOVERY_JOURNAL_SEAL_CLOSED_V2",
		handoverId: verified.payload.handoverId,
		installationId: identity.installationId,
		mainStoreId: identity.mainStoreId,
		spoolStoreId: identity.spoolStoreId,
		oldGenerationId: identity.oldGenerationId,
		newGenerationId: identity.newGenerationId,
		oldEpochId: identity.oldEpochId,
		newEpochId: identity.newEpochId,
		oldPolicyVersion: identity.oldPolicyVersion,
		newPolicyVersion: identity.newPolicyVersion,
		oldRootVersion: verified.payload.oldRootVersion,
		newRootVersion: verified.payload.newRootVersion,
		handoverDigest: verified.digest,
		handoverSignerDigest: verified.signerDigest,
		oldMainGenesis: f.mainGenesis,
		oldSpoolGenesis: f.spoolGenesis,
	};
	return claimOperationalRecoveryGenerationGenesisV2Fixture(
		prepareOperationalRecoveryGenerationGenesisV2Fixture({
			verifiedHandover: verified,
			journalIdentity,
			stagingProof,
			oldSpoolHead: f.spoolGenesis,
			stagedMainSnapshot: snapshots.mainSnapshot,
			stagedSpoolSnapshot: snapshots.spoolSnapshot,
			newMainIntegrityKey: exactKey(3),
			newSpoolIntegrityKey: exactKey(4),
		}),
	);
}

async function prepareGenesisInstallation(f) {
	const prepared = await prepareGenerationPredecessor(f);
	const candidateCapability =
		prepareOperationalRecoveryGenerationInstallCandidateV2Fixture({
			predecessorSource: prepared.predecessorSource,
			installationRoot: prepared.installationRoot,
			crashAfter: "",
		});
	const candidateId = readdirSync(prepared.installationRoot)[0];
	const candidateDirectory = join(prepared.installationRoot, candidateId);
	const snapshots = checkpointInstalledCandidate(candidateDirectory);
	const genesisRoot = join(f.root, "generation-genesis-installed");
	mkdirSync(genesisRoot, { mode: 0o700 });
	return {
		...prepared,
		candidateId,
		candidateDirectory,
		candidateCapability,
		genesisRoot,
		genesisSession: generationGenesisSession(f, prepared.staged, snapshots),
	};
}

function databaseHead(path) {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		return {
			head: db.prepare("SELECT * FROM posta_freshness_head").get(),
			logs: db.prepare("SELECT COUNT(*) count FROM posta_freshness_log").get()
				.count,
		};
	} finally {
		db.close();
	}
}

function directoryFingerprint(path) {
	return readdirSync(path)
		.sort()
		.map((name) => {
			const entry = join(path, name);
			const stat = lstatSync(entry);
			return stat.isFile()
				? `${name}:${stat.dev}:${stat.ino}:${sha256(readFileSync(entry))}`
				: `${name}:${stat.dev}:${stat.ino}:directory`;
		})
		.join("\n");
}

function installerInput(prepared, overrides = {}) {
	return {
		candidateSource:
			claimOperationalRecoveryGenerationInstallCandidateV2ForGenesisFixture(
				prepared.candidateCapability,
			),
		genesisSession: prepared.genesisSession,
		installationRoot: prepared.genesisRoot,
		newMainIntegrityKey: exactKey(3),
		newSpoolIntegrityKey: exactKey(4),
		assertFence: () => true,
		maxRows: 1_000,
		maxBytes: 1_000_000,
		maxJournalEntries: 1_000,
		crashAfter: "",
		beforeValidatedMarker: () => undefined,
		beforeSpoolValidation: () => undefined,
		beforeValidatedRename: () => undefined,
		afterValidatedFsync: () => undefined,
		...overrides,
	};
}

test("genesis installer commits operational heads in a new descendant without mutating either sealed predecessor", async () => {
	const f = fixture();
	try {
		const prepared = await prepareGenesisInstallation(f);
		const candidateHashes = Object.fromEntries(
			[
				"main.sqlite",
				"spool.sqlite",
				"generation-install-candidate.sealed",
			].map((name) => [
				name,
				sha256(readFileSync(join(prepared.candidateDirectory, name))),
			]),
		);
		const packageDirectory = join(
			prepared.generationRoot,
			prepared.predecessor.generationPackageId,
		);
		const packageHashes = Object.fromEntries(
			["main.sqlite", "spool.sqlite", "generation.sealed"].map((name) => [
				name,
				sha256(readFileSync(join(packageDirectory, name))),
			]),
		);
		const phaseCapability =
			await installOperationalRecoveryGenerationGenesesV2Fixture({
				candidateSource:
					claimOperationalRecoveryGenerationInstallCandidateV2ForGenesisFixture(
						prepared.candidateCapability,
					),
				genesisSession: prepared.genesisSession,
				installationRoot: prepared.genesisRoot,
				newMainIntegrityKey: exactKey(3),
				newSpoolIntegrityKey: exactKey(4),
				assertFence: () => true,
				maxRows: 1_000,
				maxBytes: 1_000_000,
				maxJournalEntries: 1_000,
				crashAfter: "",
				beforeValidatedMarker: () => undefined,
				beforeSpoolValidation: () => undefined,
				beforeValidatedRename: () => undefined,
				afterValidatedFsync: () => undefined,
			});
		const result = inspectOperationalRecoveryGenerationGenesisPhaseV2Fixture(
			claimOperationalRecoveryGenerationGenesisPhaseV2Fixture(phaseCapability),
		);
		const installedDirectory = join(
			prepared.genesisRoot,
			result.installedCandidateId,
		);
		assert.deepEqual(readdirSync(installedDirectory).sort(), [
			"authority-finalization.required",
			"cold-reopen.required",
			"generation-genesis.validated.sealed",
			"generation-installation.dirty",
			"genesis-installation.started",
			"genesis-installation.validated",
			"main-genesis.installed",
			"main.sqlite",
			"reconciliation.required",
			"spool-genesis.installed",
			"spool.sqlite",
		]);
		assert.equal(result.generationGenesesInstalled, true);
		assert.equal(result.mainJournalVerified, true);
		assert.equal(result.spoolJournalVerified, true);
		assert.equal(
			result.spoolCheckpointProtocol,
			"OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2",
		);
		assert.equal(result.generationPackageBound, false);
		assert.equal(result.generationColdReopened, false);
		assert.equal(result.finalSealProduced, false);
		assert.match(result.phaseSealSha256, /^[a-f0-9]{64}$/);
		assert.deepEqual(JSON.parse(result.referenceBytes), {
			version: 2,
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_PHASE_REFERENCE_CLOSED_V2",
			installedCandidateId: result.installedCandidateId,
			phaseSealSha256: result.phaseSealSha256,
		});
		const validatedBytes = readFileSync(
			join(installedDirectory, "genesis-installation.validated"),
		);
		const validated = JSON.parse(validatedBytes);
		assert.equal(result.validatedSha256, sha256(validatedBytes));
		assert.equal(validated.stagingId, prepared.staged.stagingId);
		assert.equal(validated.stagingSealedSha256, prepared.staged.sealedSha256);
		assert.equal(validated.generationColdReopened, false);
		assert.equal(validated.finalSealProduced, false);
		assert.match(validated.mainSha256, /^[a-f0-9]{64}$/);
		assert.match(validated.spoolSha256, /^[a-f0-9]{64}$/);
		assert.equal(
			readdirSync(installedDirectory).includes("generation.sealed"),
			false,
		);
		for (const [kind, genesis] of [
			["main", result.mainGenesis],
			["spool", result.spoolGenesis],
		]) {
			const installed = databaseHead(
				join(installedDirectory, `${kind}.sqlite`),
			);
			assert.deepEqual({ ...installed.head }, { singleton: 1, ...genesis });
			assert.equal(installed.logs, 0);
		}
		for (const [name, before] of Object.entries(candidateHashes))
			assert.equal(
				sha256(readFileSync(join(prepared.candidateDirectory, name))),
				before,
			);
		for (const [name, before] of Object.entries(packageHashes))
			assert.equal(sha256(readFileSync(join(packageDirectory, name))), before);
	} finally {
		cleanup(f);
	}
});

test("a crash after the main commit leaves a non-sealed partial descendant and the sealed candidate untouched", async () => {
	const f = fixture();
	try {
		const prepared = await prepareGenesisInstallation(f);
		const candidateMainHash = sha256(
			readFileSync(join(prepared.candidateDirectory, "main.sqlite")),
		);
		await assert.rejects(
			() =>
				installOperationalRecoveryGenerationGenesesV2Fixture({
					candidateSource:
						claimOperationalRecoveryGenerationInstallCandidateV2ForGenesisFixture(
							prepared.candidateCapability,
						),
					genesisSession: prepared.genesisSession,
					installationRoot: prepared.genesisRoot,
					newMainIntegrityKey: exactKey(3),
					newSpoolIntegrityKey: exactKey(4),
					assertFence: () => true,
					maxRows: 1_000,
					maxBytes: 1_000_000,
					maxJournalEntries: 1_000,
					crashAfter: "main-committed",
					beforeValidatedMarker: () => undefined,
					beforeSpoolValidation: () => undefined,
					beforeValidatedRename: () => undefined,
					afterValidatedFsync: () => undefined,
				}),
			/unavailable/,
		);
		const partialDirectory = join(
			prepared.genesisRoot,
			readdirSync(prepared.genesisRoot)[0],
		);
		const names = readdirSync(partialDirectory);
		assert.equal(names.includes("main-genesis.installed"), true);
		assert.equal(names.includes("spool-genesis.installed"), false);
		assert.equal(names.includes("generation.sealed"), false);
		assert.equal(names.includes("generation-genesis.validated.sealed"), false);
		assert.equal(names.includes("cold-reopen.required"), true);
		assert.equal(
			sha256(readFileSync(join(prepared.candidateDirectory, "main.sqlite"))),
			candidateMainHash,
		);
	} finally {
		cleanup(f);
	}
});

test("a crash after the spool commit still cannot produce a final seal or cold-reopen claim", async () => {
	const f = fixture();
	try {
		const prepared = await prepareGenesisInstallation(f);
		await assert.rejects(
			() =>
				installOperationalRecoveryGenerationGenesesV2Fixture({
					candidateSource:
						claimOperationalRecoveryGenerationInstallCandidateV2ForGenesisFixture(
							prepared.candidateCapability,
						),
					genesisSession: prepared.genesisSession,
					installationRoot: prepared.genesisRoot,
					newMainIntegrityKey: exactKey(3),
					newSpoolIntegrityKey: exactKey(4),
					assertFence: () => true,
					maxRows: 1_000,
					maxBytes: 1_000_000,
					maxJournalEntries: 1_000,
					crashAfter: "spool-committed",
					beforeValidatedMarker: () => undefined,
					beforeSpoolValidation: () => undefined,
					beforeValidatedRename: () => undefined,
					afterValidatedFsync: () => undefined,
				}),
			/unavailable/,
		);
		const partialDirectory = join(
			prepared.genesisRoot,
			readdirSync(prepared.genesisRoot)[0],
		);
		const names = readdirSync(partialDirectory);
		assert.equal(names.includes("main-genesis.installed"), true);
		assert.equal(names.includes("spool-genesis.installed"), true);
		assert.equal(names.includes("generation.sealed"), false);
		assert.equal(names.includes("generation-genesis.validated.sealed"), false);
		assert.equal(names.includes("cold-reopen.required"), true);
		assert.equal(names.includes("generation.cold-reopened"), false);
	} finally {
		cleanup(f);
	}
});

test("installer rejects candidate, package and staging roots before creating a descendant", async (t) => {
	for (const target of ["candidate", "package", "staging"])
		await t.test(target, async () => {
			const f = fixture();
			try {
				const prepared = await prepareGenesisInstallation(f);
				const paths = {
					candidate: prepared.candidateDirectory,
					package: join(
						prepared.generationRoot,
						prepared.predecessor.generationPackageId,
					),
					staging: join(f.stagingRoot, prepared.staged.stagingId),
				};
				const before = directoryFingerprint(paths[target]);
				await assert.rejects(
					() =>
						installOperationalRecoveryGenerationGenesesV2Fixture(
							installerInput(prepared, {
								installationRoot: paths[target],
							}),
						),
					/unavailable/,
				);
				assert.equal(directoryFingerprint(paths[target]), before);
			} finally {
				cleanup(f);
			}
		});
});

test("a root swapped to the candidate by the fence is rejected without touching the candidate", async () => {
	const f = fixture();
	try {
		const prepared = await prepareGenesisInstallation(f);
		const candidateBefore = directoryFingerprint(prepared.candidateDirectory);
		const displacedRoot = `${prepared.genesisRoot}-displaced`;
		let swapped = false;
		await assert.rejects(
			() =>
				installOperationalRecoveryGenerationGenesesV2Fixture(
					installerInput(prepared, {
						assertFence: () => {
							if (!swapped) {
								renameSync(prepared.genesisRoot, displacedRoot);
								symlinkSync(prepared.candidateDirectory, prepared.genesisRoot);
								swapped = true;
							}
							return true;
						},
					}),
				),
			/unavailable/,
		);
		assert.equal(swapped, true);
		assert.equal(
			directoryFingerprint(prepared.candidateDirectory),
			candidateBefore,
		);
		assert.deepEqual(readdirSync(displacedRoot), []);
	} finally {
		cleanup(f);
	}
});

test("installer rejects a genesis capability from a different staging lineage", async () => {
	const f = fixture();
	try {
		const prepared = await prepareGenesisInstallation(f);
		const snapshots = checkpointInstalledCandidate(prepared.candidateDirectory);
		prepared.genesisSession = generationGenesisSession(
			f,
			prepared.staged,
			snapshots,
			{
				stagingId: "staging-v2-chain-b",
				sealedSha256: h("9"),
			},
		);
		await assert.rejects(
			() =>
				installOperationalRecoveryGenerationGenesesV2Fixture(
					installerInput(prepared),
				),
			/unavailable/,
		);
		assert.deepEqual(readdirSync(prepared.genesisRoot), []);
	} finally {
		cleanup(f);
	}
});

test("wrong and swapped journal keys cannot install or validate a genesis", async (t) => {
	for (const kind of ["wrong", "swapped"])
		await t.test(kind, async () => {
			const f = fixture();
			try {
				const prepared = await prepareGenesisInstallation(f);
				await assert.rejects(
					() =>
						installOperationalRecoveryGenerationGenesesV2Fixture(
							installerInput(prepared, {
								newMainIntegrityKey:
									kind === "wrong" ? exactKey(9) : exactKey(4),
								newSpoolIntegrityKey:
									kind === "wrong" ? exactKey(4) : exactKey(3),
							}),
						),
					/unavailable/,
				);
				const partial = join(
					prepared.genesisRoot,
					readdirSync(prepared.genesisRoot)[0],
				);
				const names = readdirSync(partial);
				assert.equal(names.includes("main-genesis.installed"), false);
				assert.equal(names.includes("genesis-installation.validated"), false);
				assert.equal(names.includes("generation.sealed"), false);
				assert.equal(
					names.includes("generation-genesis.validated.sealed"),
					false,
				);
			} finally {
				cleanup(f);
			}
		});
});

test("database substitution after both reopens prevents the durable validated marker", async () => {
	const f = fixture();
	try {
		const prepared = await prepareGenesisInstallation(f);
		await assert.rejects(
			() =>
				installOperationalRecoveryGenerationGenesesV2Fixture(
					installerInput(prepared, {
						beforeValidatedMarker: ({ mainPath }) => {
							const replacement = `${mainPath}.replacement`;
							writeFileSync(replacement, readFileSync(mainPath), {
								mode: 0o600,
							});
							renameSync(replacement, mainPath);
						},
					}),
				),
			/unavailable/,
		);
		const partial = join(
			prepared.genesisRoot,
			readdirSync(prepared.genesisRoot)[0],
		);
		assert.equal(
			readdirSync(partial).includes("genesis-installation.validated"),
			false,
		);
		assert.equal(readdirSync(partial).includes("generation.sealed"), false);
		assert.equal(
			readdirSync(partial).includes("generation-genesis.validated.sealed"),
			false,
		);
	} finally {
		cleanup(f);
	}
});

test("in-place main drift during spool validation is rejected against the pre-validation pin", async () => {
	const f = fixture();
	try {
		const prepared = await prepareGenesisInstallation(f);
		await assert.rejects(
			() =>
				installOperationalRecoveryGenerationGenesesV2Fixture(
					installerInput(prepared, {
						beforeSpoolValidation: ({ mainPath }) => {
							const bytes = readFileSync(mainPath);
							bytes[bytes.length - 1] ^= 1;
							writeFileSync(mainPath, bytes);
						},
					}),
				),
			/unavailable/,
		);
		const partial = join(
			prepared.genesisRoot,
			readdirSync(prepared.genesisRoot)[0],
		);
		assert.equal(
			readdirSync(partial).includes("genesis-installation.validated"),
			false,
		);
		assert.equal(readdirSync(partial).includes("generation.sealed"), false);
		assert.equal(
			readdirSync(partial).includes("generation-genesis.validated.sealed"),
			false,
		);
	} finally {
		cleanup(f);
	}
});

test("commit and fsync crash boundaries never create a validated marker or final seal", async (t) => {
	for (const crashAfter of [
		"main-commit-before-fsync",
		"main-fsynced-before-marker",
		"spool-commit-before-fsync",
		"spool-fsynced-before-marker",
		"validated-pending-synced",
		"validated-renamed-before-directory-fsync",
	])
		await t.test(crashAfter, async () => {
			const f = fixture();
			try {
				const prepared = await prepareGenesisInstallation(f);
				await assert.rejects(
					() =>
						installOperationalRecoveryGenerationGenesesV2Fixture(
							installerInput(prepared, { crashAfter }),
						),
					/unavailable/,
				);
				const partial = join(
					prepared.genesisRoot,
					readdirSync(prepared.genesisRoot)[0],
				);
				const names = readdirSync(partial);
				assert.equal(
					names.includes("genesis-installation.validated"),
					crashAfter === "validated-renamed-before-directory-fsync",
				);
				assert.equal(names.includes("generation.sealed"), false);
				assert.equal(names.includes("cold-reopen.required"), true);
			} finally {
				cleanup(f);
			}
		});
});

test("pending and validated marker substitution are detected by exact marker pins", async (t) => {
	for (const phase of ["pending", "validated"])
		await t.test(phase, async () => {
			const f = fixture();
			try {
				const prepared = await prepareGenesisInstallation(f);
				const replace = (path) => {
					const replacement = `${path}.replacement`;
					writeFileSync(replacement, readFileSync(path), { mode: 0o400 });
					renameSync(replacement, path);
				};
				await assert.rejects(
					() =>
						installOperationalRecoveryGenerationGenesesV2Fixture(
							installerInput(prepared, {
								beforeValidatedRename:
									phase === "pending"
										? ({ pendingPath }) => replace(pendingPath)
										: () => undefined,
								afterValidatedFsync:
									phase === "validated"
										? ({ validatedPath }) => replace(validatedPath)
										: () => undefined,
							}),
						),
					/unavailable/,
				);
				const partial = join(
					prepared.genesisRoot,
					readdirSync(prepared.genesisRoot)[0],
				);
				assert.equal(readdirSync(partial).includes("generation.sealed"), false);
			} finally {
				cleanup(f);
			}
		});
});

test("phase seal reference capability is canonical and strictly one-shot", async () => {
	const f = fixture();
	try {
		const prepared = await prepareGenesisInstallation(f);
		const capability =
			await installOperationalRecoveryGenerationGenesesV2Fixture(
				installerInput(prepared),
			);
		assert.equal(Object.getPrototypeOf(capability), null);
		const session =
			claimOperationalRecoveryGenerationGenesisPhaseV2Fixture(capability);
		assert.throws(
			() => claimOperationalRecoveryGenerationGenesisPhaseV2Fixture(capability),
			/unavailable/,
		);
		const result =
			inspectOperationalRecoveryGenerationGenesisPhaseV2Fixture(session);
		assert.equal(
			result.referenceBytes.toString("utf8"),
			`${JSON.stringify({
				version: 2,
				protocol:
					"OPERATIONAL_RECOVERY_GENERATION_GENESIS_PHASE_REFERENCE_CLOSED_V2",
				installedCandidateId: result.installedCandidateId,
				phaseSealSha256: result.phaseSealSha256,
			})}\n`,
		);
		assert.throws(
			() => inspectOperationalRecoveryGenerationGenesisPhaseV2Fixture(session),
			/unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("real installer phase is accepted by the independent cold loader with every operational gate closed", async () => {
	const f = fixture();
	try {
		const prepared = await prepareGenesisInstallation(f);
		const phaseCapability =
			await installOperationalRecoveryGenerationGenesesV2Fixture(
				installerInput(prepared),
			);
		const phase = inspectOperationalRecoveryGenerationGenesisPhaseV2Fixture(
			claimOperationalRecoveryGenerationGenesisPhaseV2Fixture(phaseCapability),
		);
		const environment = {
			...process.env,
			NODE_ENV: "test",
			POSTA_TEST_SLICE: "1",
		};
		delete environment.AWS_LAMBDA_FUNCTION_NAME;
		const child = spawnSync(
			process.execPath,
			[
				join(
					process.cwd(),
					"tests/helpers/run-operational-recovery-generation-genesis-cold-loader-v2-subprocess.mjs",
				),
			],
			{
				cwd: process.cwd(),
				env: environment,
				encoding: "utf8",
				input: JSON.stringify({
					installationRoot: prepared.genesisRoot,
					referenceBase64: phase.referenceBytes.toString("base64"),
					mainKeyHex: Buffer.from(exactKey(3)).toString("hex"),
					spoolKeyHex: Buffer.from(exactKey(4)).toString("hex"),
				}),
				timeout: 10_000,
			},
		);
		assert.equal(child.status, 0, child.stderr);
		assertEmptyOrSqliteRuntimeWarning(child.stderr);
		assert.deepEqual(JSON.parse(child.stdout), {
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_COLD_REOPENED_FIXTURE_V2",
			fixtureOnly: true,
			provenanceVerified: false,
			generationColdReopened: true,
			gatesClosed: true,
		});
		const coldCapability =
			await loadOperationalRecoveryGenerationGenesisColdV2Fixture({
				installationRoot: prepared.genesisRoot,
				referenceBytes: phase.referenceBytes,
				newMainIntegrityKey: exactKey(3),
				newSpoolIntegrityKey: exactKey(4),
				assertFence: () => true,
				maxRows: 1_000,
				maxBytes: 1_000_000,
				maxJournalEntries: 1_000,
			});
		const cold =
			inspectOperationalRecoveryGenerationGenesisColdV2Fixture(coldCapability);
		assert.equal(
			cold.protocol,
			"OPERATIONAL_RECOVERY_GENERATION_GENESIS_COLD_REOPENED_FIXTURE_V2",
		);
		assert.equal(cold.phaseSealValidated, true);
		assert.equal(cold.mainJournalVerified, true);
		assert.equal(cold.spoolJournalVerified, true);
		assert.equal(cold.generationGenesesInstalled, true);
		assert.equal(cold.generationColdReopened, true);
		assert.equal(
			cold.spoolCheckpointProtocol,
			"OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2",
		);
		for (const gate of [
			"generationPackageBound",
			"finalSealProduced",
			"stagingPackageBound",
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
			assert.equal(cold[gate], false, gate);
		assert.throws(
			() =>
				inspectOperationalRecoveryGenerationGenesisColdV2Fixture(
					coldCapability,
				),
			/unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("phase seal crash boundaries never emit a reference capability", async (t) => {
	for (const crashAfter of [
		"phase-seal-before-fsync",
		"phase-seal-after-fsync",
	])
		await t.test(crashAfter, async () => {
			const f = fixture();
			try {
				const prepared = await prepareGenesisInstallation(f);
				await assert.rejects(
					() =>
						installOperationalRecoveryGenerationGenesesV2Fixture(
							installerInput(prepared, { crashAfter }),
						),
					/unavailable/,
				);
				const partial = join(
					prepared.genesisRoot,
					readdirSync(prepared.genesisRoot)[0],
				);
				const names = readdirSync(partial);
				assert.equal(
					names.includes("generation-genesis.validated.sealed"),
					true,
				);
				assert.equal(names.includes("generation.sealed"), false);
				assert.equal(
					names.some((name) => name.includes("reference")),
					false,
				);
			} finally {
				cleanup(f);
			}
		});
});

test("phase capability rejects semantic-chain rehash and database drift", async (t) => {
	for (const mutation of ["chain-rehash", "database"])
		await t.test(mutation, async () => {
			const f = fixture();
			try {
				const prepared = await prepareGenesisInstallation(f);
				const capability =
					await installOperationalRecoveryGenerationGenesesV2Fixture(
						installerInput(prepared),
					);
				const directory = join(
					prepared.genesisRoot,
					readdirSync(prepared.genesisRoot)[0],
				);
				if (mutation === "chain-rehash") {
					const markerPath = join(directory, "generation-installation.dirty");
					const changed = Buffer.from(
						"POSTA_RECOVERY_GENERATION_GENESIS_DIRTY_X2\n",
					);
					chmodSync(markerPath, 0o600);
					writeFileSync(markerPath, changed);
					chmodSync(markerPath, 0o400);
					const sealPath = join(
						directory,
						"generation-genesis.validated.sealed",
					);
					const seal = JSON.parse(readFileSync(sealPath));
					seal.dirtySha256 = sha256(changed);
					chmodSync(sealPath, 0o600);
					writeFileSync(sealPath, canonical(seal));
					chmodSync(sealPath, 0o400);
				} else {
					const mainPath = join(directory, "main.sqlite");
					const bytes = readFileSync(mainPath);
					bytes[bytes.length - 1] ^= 1;
					writeFileSync(mainPath, bytes);
				}
				assert.throws(
					() =>
						claimOperationalRecoveryGenerationGenesisPhaseV2Fixture(capability),
					/unavailable/,
				);
			} finally {
				cleanup(f);
			}
		});
});

test("genesis installer is unavailable in production and Lambda contexts", async () => {
	const before = {
		nodeEnv: process.env.NODE_ENV,
		lambda: process.env.AWS_LAMBDA_FUNCTION_NAME,
	};
	try {
		process.env.NODE_ENV = "production";
		await assert.rejects(
			() => installOperationalRecoveryGenerationGenesesV2Fixture({}),
			/unavailable/,
		);
		assert.throws(
			() =>
				inspectOperationalRecoveryGenerationGenesisPhaseV2Fixture(
					Object.freeze(Object.create(null)),
				),
			/unavailable/,
		);
		assert.throws(
			() =>
				claimOperationalRecoveryGenerationGenesisPhaseV2Fixture(
					Object.freeze(Object.create(null)),
				),
			/unavailable/,
		);
		process.env.NODE_ENV = "test";
		process.env.AWS_LAMBDA_FUNCTION_NAME = "fixture";
		await assert.rejects(
			() => installOperationalRecoveryGenerationGenesesV2Fixture({}),
			/unavailable/,
		);
		assert.throws(
			() =>
				claimOperationalRecoveryGenerationGenesisPhaseV2Fixture(
					Object.freeze(Object.create(null)),
				),
			/unavailable/,
		);
	} finally {
		if (before.nodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = before.nodeEnv;
		if (before.lambda === undefined)
			delete process.env.AWS_LAMBDA_FUNCTION_NAME;
		else process.env.AWS_LAMBDA_FUNCTION_NAME = before.lambda;
	}
});

test("generation package fixture is unavailable in production and Lambda contexts", () => {
	const before = {
		nodeEnv: process.env.NODE_ENV,
		lambda: process.env.AWS_LAMBDA_FUNCTION_NAME,
	};
	try {
		process.env.NODE_ENV = "production";
		assert.throws(
			() =>
				prepareOperationalRecoveryGenerationPackageV2Fixture({
					stagingSource: Object.freeze({}),
					generationRoot: "/tmp",
					crashAfter: "",
				}),
			/unavailable/,
		);
		assert.throws(
			() =>
				prepareOperationalRecoveryGenerationInstallCandidateV2Fixture({
					predecessorSource: Object.freeze({}),
					installationRoot: "/tmp",
					crashAfter: "",
				}),
			/unavailable/,
		);
		process.env.NODE_ENV = "test";
		process.env.AWS_LAMBDA_FUNCTION_NAME = "fixture";
		assert.throws(
			() =>
				loadOperationalRecoveryGenerationPackageV2Fixture({
					generationRoot: "/tmp",
					referenceBytes: Buffer.from("{}\n"),
				}),
			/unavailable/,
		);
		assert.throws(
			() =>
				prepareOperationalRecoveryGenerationInstallCandidateV2Fixture({
					predecessorSource: Object.freeze({}),
					installationRoot: "/tmp",
					crashAfter: "",
				}),
			/unavailable/,
		);
	} finally {
		if (before.nodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = before.nodeEnv;
		if (before.lambda === undefined)
			delete process.env.AWS_LAMBDA_FUNCTION_NAME;
		else process.env.AWS_LAMBDA_FUNCTION_NAME = before.lambda;
	}
});
