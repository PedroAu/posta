import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	closeFreshnessJournalVerifier,
	createFreshnessJournalVerifier,
} from "../server/intake/freshness-journal-verifier.mjs";
import { FRESHNESS_JOURNAL_SCHEMA } from "../server/intake/journal-schema.mjs";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import {
	operationalAuthorityHandoverClosedSigningBytes,
	verifyOperationalAuthorityHandoverClosed,
} from "../server/intake/operational-authority-handover-closed-contract.mjs";
import {
	claimOperationalRecoveryReplayHandoff,
	prepareOperationalRecoveryReplayHandoffFixture,
} from "../server/intake/operational-recovery-handoff-loader-engine.mjs";
import {
	consumeOperationalRecoveryJournalSeal,
	prepareOperationalRecoveryJournalSealFixture,
} from "../server/intake/operational-recovery-journal-seal-engine.mjs";
import {
	claimOperationalRecoverySignedLink,
	inspectOperationalRecoverySignedLink,
	prepareOperationalRecoverySignedLink,
	verifyOperationalRecoverySignedLink,
} from "../server/intake/operational-recovery-signed-link.mjs";
import { computeCandidateOrderedSpoolCommitment } from "../server/intake/spool-checkpoint.mjs";
import { initializeManagedSpoolSchema } from "../server/intake/spool-schema.mjs";
import { initializeCandidateReceiptOrder } from "../server/intake/spool-sequence-candidate.mjs";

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
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value) => Buffer.from(`${JSON.stringify(value)}\n`);
const identities = Object.freeze({
	installationId: "posta-rhcursos",
	mainStoreId: "main",
	spoolStoreId: "spool",
	oldGenerationId: "generation-old",
	newGenerationId: "generation-new",
	oldEpochId: "epoch-old",
	newEpochId: "epoch-new",
	oldPolicyVersion: "policy-old",
	newPolicyVersion: "policy-new",
});
const materials = Object.freeze({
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

function verifiedHandover(oldHead, newGenesis) {
	const payload = {
		format: 1,
		protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2",
		handoverId: "11111111-1111-4111-8111-111111111111",
		installationId: identities.installationId,
		storeId: identities.mainStoreId,
		oldGenerationId: identities.oldGenerationId,
		newGenerationId: identities.newGenerationId,
		oldEpochId: identities.oldEpochId,
		newEpochId: identities.newEpochId,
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
		newGenesis,
		oldDlqHead: { form: "INITIAL", state: "READY" },
	};
	payload.oldGenerationRecordSha256 = sha256(
		generationRecordBytes(payload, false),
	);
	payload.newGenerationRecordSha256 = sha256(
		generationRecordBytes(payload, true),
	);
	payload.oldDlqHeadSha256 = sha256(
		Buffer.from(
			JSON.stringify([
				"posta/operational-authority-dlq-head/v2",
				payload.installationId,
				"INITIAL",
				"READY",
			]),
		),
	);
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

function mainJournal() {
	const db = new DatabaseSync(":memory:");
	db.exec(`CREATE TABLE jobs(id TEXT,tenant TEXT,email TEXT,status TEXT);
		CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT);
		CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT, UNIQUE(tenant,email));
		CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT);
		${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
	const identity = {
		installationId: identities.installationId,
		storeId: identities.mainStoreId,
		generationId: identities.oldGenerationId,
		epochId: identities.oldEpochId,
		policyVersion: identities.oldPolicyVersion,
	};
	const options = {
		db,
		...identity,
		integrityKey: materials.oldMain,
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
	return { db, identity, options, genesis };
}

function spoolJournal() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
	initializeManagedSpoolSchema(db);
	initializeCandidateReceiptOrder(db);
	db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
	db.exec("COMMIT");
	const identity = {
		installationId: identities.installationId,
		storeId: identities.spoolStoreId,
		generationId: identities.oldGenerationId,
		epochId: identities.oldEpochId,
		policyVersion: identities.oldPolicyVersion,
	};
	const options = {
		db,
		...identity,
		integrityKey: materials.oldSpool,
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
	return { db, identity, options, genesis };
}

function verifier(journal, resourceKind, orderedSpool) {
	return createFreshnessJournalVerifier({
		db: journal.db,
		...journal.identity,
		integrityKey:
			resourceKind === "main" ? materials.oldMain : materials.oldSpool,
		genesis: journal.genesis,
		maxRows: 1_000,
		maxBytes: 1_000_000,
		maxJournalEntries: 100,
		resourceKind,
		orderedSpool,
		assertFence: () => true,
	});
}

function seal(
	verified,
	oldMainGenesis,
	oldSpoolGenesis,
	keyMaterials = materials,
) {
	const keyring = {
		version: 1,
		protocol: "OPERATIONAL_RECOVERY_JOURNAL_KEYRING_CLOSED_V1",
		handoverId: verified.payload.handoverId,
		entries: [
			["old-main-journal", "old-main-key", keyMaterials.oldMain],
			["old-spool-journal", "old-spool-key", keyMaterials.oldSpool],
			["new-main-journal", "new-main-key", keyMaterials.newMain],
			["new-spool-journal", "new-spool-key", keyMaterials.newSpool],
		].map(([purpose, keyId, material]) => ({
			purpose,
			keyId,
			generationId: purpose.startsWith("old-")
				? identities.oldGenerationId
				: identities.newGenerationId,
			epochId: purpose.startsWith("old-")
				? identities.oldEpochId
				: identities.newEpochId,
			material: material.toString("base64url"),
		})),
	};
	const keyringBytes = canonical(keyring);
	const manifest = {
		version: 1,
		protocol: "OPERATIONAL_RECOVERY_JOURNAL_SEAL_CLOSED_V1",
		handoverId: verified.payload.handoverId,
		installationId: verified.payload.installationId,
		storeId: verified.payload.storeId,
		oldGenerationId: identities.oldGenerationId,
		newGenerationId: identities.newGenerationId,
		oldEpochId: identities.oldEpochId,
		newEpochId: identities.newEpochId,
		oldPolicyVersion: identities.oldPolicyVersion,
		newPolicyVersion: identities.newPolicyVersion,
		oldRootVersion: verified.payload.oldRootVersion,
		newRootVersion: verified.payload.newRootVersion,
		handoverDigest: verified.digest,
		handoverSignerDigest: verified.signerDigest,
		oldMainGenesis,
		oldSpoolGenesis,
		journalKeyringSha256: sha256(keyringBytes),
	};
	return consumeOperationalRecoveryJournalSeal(
		prepareOperationalRecoveryJournalSealFixture({
			manifestBytes: canonical(manifest),
			keyringBytes,
			verifiedHandover: verified,
		}),
	);
}

function durableHandoff() {
	const parent = realpathSync(mkdtempSync(join(tmpdir(), "posta-link-")));
	const workspaceRoot = join(parent, "workspaces");
	const credentialDirectory = join(parent, "credentials");
	const workspaceId = "recovery-abcdef";
	const workspace = join(workspaceRoot, workspaceId);
	for (const directory of [workspaceRoot, credentialDirectory, workspace])
		mkdirSync(directory, { mode: 0o700 });
	const main = Buffer.from("synthetic replayed main\n");
	const spool = Buffer.from("synthetic replayed spool\n");
	const dirty = Buffer.from(
		'{"boot":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","generation":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","invocation":"cccccccccccccccccccccccccccccccc","v":1}\n',
	);
	const manifest = {
		version: 1,
		installationId: identities.installationId,
		storeId: identities.mainStoreId,
		generationId: identities.oldGenerationId,
		epochId: identities.oldEpochId,
		policyVersion: identities.oldPolicyVersion,
		rootDigest: h("1"),
		bindingDigest: h("2"),
		mainSha256: h("3"),
		spoolSha256: h("4"),
		dirtySha256: sha256(dirty),
	};
	const manifestBytes = canonical(manifest);
	const report = {
		version: 1,
		phase: "COPY_REPLAYED_CLOSED",
		installationId: identities.installationId,
		tenantId: "tenant-a",
		generationId: identities.oldGenerationId,
		policyVersion: identities.oldPolicyVersion,
		startedAt: "2026-11-30T12:00:00.000Z",
		finishedAt: "2026-11-30T12:00:01.000Z",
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
		copies: {
			mainSha256: sha256(main),
			spoolSha256: sha256(spool),
			dirtySha256: sha256(dirty),
			mainSize: main.length,
			spoolSize: spool.length,
		},
	};
	const reportBytes = canonical(report);
	const handoff = {
		version: 1,
		protocol: "OPERATIONAL_RECOVERY_REPLAY_HANDOFF_CLOSED_V1",
		workspaceId,
		installationId: identities.installationId,
		storeId: identities.mainStoreId,
		generationId: identities.oldGenerationId,
		epochId: identities.oldEpochId,
		policyVersion: identities.oldPolicyVersion,
		inventoryManifestSha256: sha256(manifestBytes),
		sourceMainSha256: manifest.mainSha256,
		sourceSpoolSha256: manifest.spoolSha256,
		dirtySha256: manifest.dirtySha256,
		replayReportSha256: sha256(reportBytes),
		replayedMainSha256: sha256(main),
		replayedSpoolSha256: sha256(spool),
		phase: "COPY_REPLAYED_CLOSED",
	};
	const handoffBytes = canonical(handoff);
	for (const [name, bytes, mode] of [
		["main.sqlite", main, 0o600],
		["spool.sqlite", spool, 0o600],
		["generation.dirty", dirty, 0o600],
		["manifest.json", manifestBytes, 0o400],
		[
			"reconciliation.required",
			Buffer.from("POSTA_RECOVERY_RECONCILIATION_REQUIRED_V1\n"),
			0o400,
		],
		[
			"replay.claimed",
			Buffer.from("POSTA_RECOVERY_REPLAY_CLAIMED_V1\n"),
			0o400,
		],
		["replay-report.json", reportBytes, 0o400],
		["replay-handoff.json", handoffBytes, 0o400],
	])
		writeFileSync(join(workspace, name), bytes, { mode });
	writeFileSync(
		join(credentialDirectory, "posta-recovery-replay-handoff-ref"),
		canonical({
			version: 1,
			protocol: "OPERATIONAL_RECOVERY_REPLAY_HANDOFF_REF_CLOSED_V1",
			workspaceId,
			handoffSha256: sha256(handoffBytes),
		}),
		{ mode: 0o400 },
	);
	chmodSync(credentialDirectory, 0o500);
	const capability = prepareOperationalRecoveryReplayHandoffFixture({
		workspaceRoot,
		credentialDirectory,
	});
	return {
		parent,
		credentialDirectory,
		handoff,
		session: claimOperationalRecoveryReplayHandoff(capability),
	};
}

function cleanupHandoff(state) {
	try {
		chmodSync(state.credentialDirectory, 0o700);
	} catch {}
	rmSync(state.parent, { recursive: true, force: true });
}

function fixture() {
	const main = mainJournal();
	const spool = spoolJournal();
	const newMainGenesis = {
		position: "0",
		version: "2",
		commitment: h("f"),
		snapshot: h("0"),
	};
	const newSpoolGenesis = {
		position: "0",
		version: "2",
		commitment: h("5"),
		snapshot: h("6"),
	};
	const verified = verifiedHandover(main.genesis, newMainGenesis);
	const handoff = durableHandoff();
	return { main, spool, newSpoolGenesis, verified, handoff };
}

function cleanup(f) {
	try {
		if (f.main.db.isTransaction) f.main.db.exec("ROLLBACK");
	} catch {}
	try {
		if (f.spool.db.isTransaction) f.spool.db.exec("ROLLBACK");
	} catch {}
	try {
		f.main.db.close();
	} catch {}
	try {
		f.spool.db.close();
	} catch {}
	cleanupHandoff(f.handoff);
}

async function prepare(f, keyMaterials = materials) {
	const historicalMainVerifier = verifier(f.main, "main", false);
	const historicalSpoolVerifier = verifier(f.spool, "spool", true);
	f.main.db.exec("BEGIN");
	f.spool.db.exec("BEGIN");
	try {
		return await prepareOperationalRecoverySignedLink({
			verifiedHandover: f.verified,
			journalSealSession: seal(
				f.verified,
				f.main.genesis,
				f.spool.genesis,
				keyMaterials,
			),
			replayHandoffSession: f.handoff.session,
			historicalMainVerifier,
			historicalSpoolVerifier,
			newSpoolGenesis: f.newSpoolGenesis,
		});
	} finally {
		if (f.main.db.isTransaction) f.main.db.exec("ROLLBACK");
		if (f.spool.db.isTransaction) f.spool.db.exec("ROLLBACK");
		for (const capability of [
			historicalMainVerifier,
			historicalSpoolVerifier,
		]) {
			try {
				closeFreshnessJournalVerifier(capability);
			} catch {}
		}
	}
}

test("signed link binds historical main/spool verification and distinct replay hashes", async () => {
	const f = fixture();
	try {
		const capability = await prepare(f);
		assert.equal(Object.getPrototypeOf(capability), null);
		assert.equal(Object.isFrozen(capability), true);
		const session = claimOperationalRecoverySignedLink(capability);
		assert.throws(
			() => claimOperationalRecoverySignedLink(capability),
			/unavailable/,
		);
		const result = inspectOperationalRecoverySignedLink(session);
		assert.equal(result.protocol, "OPERATIONAL_RECOVERY_SIGNED_LINK_CLOSED_V1");
		assert.equal(result.signaturesVerified, true);
		assert.equal(result.journalChainsVerifiedLocallyAtSigning, true);
		assert.equal(result.signedArtifactHashesBound, true);
		assert.equal(result.historicalArtifactBindingVerified, false);
		assert.equal(result.preReplayCopyIdentityVerified, false);
		assert.deepEqual(result.statement.oldMainHead, f.main.genesis);
		assert.deepEqual(result.statement.oldSpoolHead, f.spool.genesis);
		assert.deepEqual(
			result.statement.newMainGenesis,
			f.verified.payload.newGenesis,
		);
		assert.deepEqual(result.statement.newSpoolGenesis, f.newSpoolGenesis);
		assert.equal(
			result.statement.historicalMainSha256,
			f.handoff.handoff.sourceMainSha256,
		);
		assert.notEqual(
			result.statement.historicalMainSha256,
			result.statement.replayedMainSha256,
		);
		assert.notEqual(
			result.statement.historicalSpoolSha256,
			result.statement.replayedSpoolSha256,
		);
		assert.equal(JSON.stringify(result).includes(f.handoff.parent), false);
		const link = JSON.parse(result.linkBytes);
		assert.notEqual(link.mainSignature, link.spoolSignature);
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
			assert.equal(result[gate], false, gate);
	} finally {
		cleanup(f);
	}
});

test("a freshly loaded handoff and seal verify the durable canonical link", async () => {
	const source = fixture();
	let bytes;
	try {
		const signed = await prepare(source);
		bytes = inspectOperationalRecoverySignedLink(
			claimOperationalRecoverySignedLink(signed),
		).linkBytes;
	} finally {
		cleanup(source);
	}
	const f = fixture();
	try {
		const verified = verifyOperationalRecoverySignedLink({
			linkBytes: bytes,
			verifiedHandover: source.verified,
			journalSealSession: seal(
				source.verified,
				f.main.genesis,
				f.spool.genesis,
			),
			replayHandoffSession: f.handoff.session,
		});
		const result = inspectOperationalRecoverySignedLink(
			claimOperationalRecoverySignedLink(verified),
		);
		assert.equal(result.linkSha256, sha256(bytes));
		assert.equal(result.signaturesVerified, true);
		assert.equal(result.journalChainsVerifiedLocallyAtSigning, false);
	} finally {
		bytes?.fill(0);
		cleanup(f);
	}
});

test("tampering, non-canonical bytes and historical head drift fail closed", async () => {
	const source = fixture();
	let bytes;
	try {
		const signed = await prepare(source);
		bytes = inspectOperationalRecoverySignedLink(
			claimOperationalRecoverySignedLink(signed),
		).linkBytes;
	} finally {
		cleanup(source);
	}
	for (const mutate of [
		(value) => ({ ...value, historicalMainSha256: h("9") }),
		(value) => ({
			...value,
			mainSignature: value.spoolSignature,
			spoolSignature: value.mainSignature,
		}),
		(value) => Object.fromEntries(Object.entries(value).reverse()),
	]) {
		const f = fixture();
		try {
			const changed = canonical(mutate(JSON.parse(bytes)));
			assert.throws(
				() =>
					verifyOperationalRecoverySignedLink({
						linkBytes: changed,
						verifiedHandover: f.verified,
						journalSealSession: seal(
							f.verified,
							f.main.genesis,
							f.spool.genesis,
						),
						replayHandoffSession: f.handoff.session,
					}),
				/unavailable/,
			);
		} finally {
			cleanup(f);
		}
	}
	const f = fixture();
	try {
		f.main.db
			.prepare("UPDATE posta_freshness_head SET commitment=? WHERE singleton=1")
			.run(h("8"));
		await assert.rejects(prepare(f), /unavailable/);
	} finally {
		bytes.fill(0);
		cleanup(f);
	}
});

test("new spool genesis must advance the preserved spool head by exactly one version", async () => {
	for (const version of ["0", "1", "3"]) {
		const f = fixture();
		try {
			f.newSpoolGenesis.version = version;
			await assert.rejects(prepare(f), /unavailable/);
		} finally {
			cleanup(f);
		}
	}
	const overflow = fixture();
	try {
		const maximum = ((1n << 64n) - 1n).toString();
		overflow.spool.genesis.version = maximum;
		overflow.spool.db
			.prepare("UPDATE posta_freshness_head SET version=? WHERE singleton=1")
			.run(maximum);
		overflow.newSpoolGenesis.version = maximum;
		await assert.rejects(prepare(overflow), /unavailable/);
	} finally {
		cleanup(overflow);
	}
});

test("historical verifiers must use the exact old keys from the journal seal", async () => {
	const f = fixture();
	try {
		await assert.rejects(
			prepare(f, {
				...materials,
				oldMain: Buffer.alloc(32, 9),
			}),
			/unavailable/,
		);
	} finally {
		cleanup(f);
	}
});
