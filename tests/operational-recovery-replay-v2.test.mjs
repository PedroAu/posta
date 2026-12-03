import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
	claimOperationalRecoveryHistoricalArchive,
	createOperationalRecoveryHistoricalArchiveFixture,
	loadOperationalRecoveryHistoricalArchiveFixture,
} from "../server/intake/operational-recovery-archive-engine.mjs";
import {
	assertFinalizedOperationalRecoveryReplayV2StagingSource,
	assertOperationalRecoveryReplayV2CopiesPinned,
	claimFinalizedOperationalRecoveryReplayV2ForPhysicalStaging,
	claimFinalizedOperationalRecoveryReplayV2ForStaging,
	closeFinalizedOperationalRecoveryReplayV2StagingSource,
	finalizeOperationalRecoveryReplayV2,
	inspectFinalizedOperationalRecoveryReplayV2ForStaging,
	loadFinalizedOperationalRecoveryReplayV2,
	loadFinalizedOperationalRecoveryReplayV2Fixture,
	openFinalizedOperationalRecoveryReplayV2ForPhysicalStaging,
	openOperationalRecoveryReplayV2Copies,
	operationalRecoveryReplayV2ProductionIdentity,
	prepareOperationalRecoveryReplayV2Fixture,
	sealFinalizedOperationalRecoveryReplayV2StagingCopy,
	sealOperationalRecoveryReplayV2Report,
} from "../server/intake/operational-recovery-replay-v2-engine.mjs";

const originalEnvironment = Object.freeze({
	NODE_ENV: process.env.NODE_ENV,
	POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
});

before(() => {
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
});

after(() => {
	for (const [key, value] of Object.entries(originalEnvironment)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value) => Buffer.from(`${JSON.stringify(value)}\n`);

function writeProtected(path, bytes, mode = 0o400) {
	writeFileSync(path, bytes, { mode });
	chmodSync(path, mode);
}

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posta-replay-v2-")));
	const sourceDirectory = join(root, "source");
	const archiveRoot = join(root, "archives");
	const workspaceRoot = join(root, "workspaces");
	for (const directory of [sourceDirectory, archiveRoot, workspaceRoot]) {
		mkdirSync(directory, { mode: 0o700 });
		chmodSync(directory, 0o700);
	}
	const mainBytes = Buffer.from("historical-main-v1");
	const spoolBytes = Buffer.from("historical-spool-v1");
	const dirtyBytes = Buffer.from("POSTA_RECOVERY_DIRTY_V1\n");
	const inventory = Object.freeze({
		version: 1,
		installationId: "installation",
		storeId: "main-store",
		generationId: "generation-old",
		epochId: "epoch-old",
		policyVersion: "policy-old",
		rootDigest: "1".repeat(64),
		bindingDigest: "2".repeat(64),
		mainSha256: sha256(mainBytes),
		spoolSha256: sha256(spoolBytes),
		dirtySha256: sha256(dirtyBytes),
	});
	writeProtected(join(sourceDirectory, "main.sqlite"), mainBytes);
	writeProtected(join(sourceDirectory, "spool.sqlite"), spoolBytes);
	writeProtected(join(sourceDirectory, "generation.dirty"), dirtyBytes);
	writeProtected(
		join(sourceDirectory, "inventory-manifest.json"),
		canonical(inventory),
	);
	chmodSync(sourceDirectory, 0o500);
	const archiveCapability = createOperationalRecoveryHistoricalArchiveFixture({
		archiveRoot,
		sourceDirectory,
	});
	return {
		root,
		sourceDirectory,
		archiveRoot,
		workspaceRoot,
		mainBytes,
		spoolBytes,
		archiveSession:
			claimOperationalRecoveryHistoricalArchive(archiveCapability),
	};
}

function cleanup(f) {
	try {
		chmodSync(f.sourceDirectory, 0o700);
	} catch {}
	try {
		chmodSync(join(f.root, "credentials"), 0o700);
	} catch {}
	rmSync(f.root, { recursive: true, force: true });
}

function createWorkspace(f) {
	return prepareOperationalRecoveryReplayV2Fixture({
		archiveSession: f.archiveSession,
		workspaceRoot: f.workspaceRoot,
	});
}

function onlyDirectory(root) {
	const entries = readdirSync(root);
	assert.equal(entries.length, 1);
	return join(root, entries[0]);
}

function archiveDirectory(f) {
	return onlyDirectory(f.archiveRoot);
}

function workspaceDirectory(f) {
	return onlyDirectory(f.workspaceRoot);
}

function report(overrides = {}) {
	return {
		version: 1,
		phase: "COPY_REPLAYED_CLOSED",
		installationId: "installation",
		tenantId: "tenant",
		generationId: "generation-old",
		policyVersion: "policy-old",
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
		...overrides,
	};
}

test("replay V2 is causally claimed from a sealed archive on fresh inodes", () => {
	const f = fixture();
	try {
		const workspace = createWorkspace(f);
		const archive = archiveDirectory(f);
		const directory = workspaceDirectory(f);
		assert.deepEqual(readdirSync(directory).sort(), [
			"archive-reference.json",
			"generation.dirty",
			"inventory-manifest.json",
			"main.sqlite",
			"reconciliation.required",
			"replay.claimed",
			"spool.sqlite",
		]);
		for (const [archived, replayed] of [
			["archive-main.sqlite", "main.sqlite"],
			["archive-spool.sqlite", "spool.sqlite"],
		]) {
			const source = lstatSync(join(archive, archived));
			const copy = lstatSync(join(directory, replayed));
			assert.notEqual(`${source.dev}:${source.ino}`, `${copy.dev}:${copy.ino}`);
		}
		const claim = JSON.parse(
			readFileSync(join(directory, "replay.claimed"), "utf8"),
		);
		assert.equal(
			claim.protocol,
			"OPERATIONAL_RECOVERY_REPLAY_CLAIMED_CLOSED_V2",
		);
		assert.equal(claim.sourceMainSha256, sha256(f.mainBytes));
		assert.equal(claim.sourceSpoolSha256, sha256(f.spoolBytes));
		assert.ok(
			lstatSync(join(archive, "archive.sealed")).mtimeMs <=
				lstatSync(join(directory, "replay.claimed")).mtimeMs,
		);
		const opened = openOperationalRecoveryReplayV2Copies(workspace);
		assert.equal(opened.sourceHashes.main, sha256(f.mainBytes));
		assert.equal(
			assertOperationalRecoveryReplayV2CopiesPinned(workspace),
			true,
		);
		const result = finalizeOperationalRecoveryReplayV2(
			workspace,
			sealOperationalRecoveryReplayV2Report(workspace, report()),
		);
		assert.ok(
			lstatSync(join(directory, "replay-handoff.json")).mtimeMs <=
				lstatSync(join(directory, "replay.finalized")).mtimeMs,
		);
		assert.ok(result.finalizedSha256);
		const session = claimFinalizedOperationalRecoveryReplayV2ForStaging(
			result.handoverCapability,
		);
		const inspected =
			inspectFinalizedOperationalRecoveryReplayV2ForStaging(session);
		assert.equal(
			inspected.handoff.protocol,
			"OPERATIONAL_RECOVERY_REPLAY_HANDOFF_CLOSED_V2",
		);
		assert.equal(inspected.handoff.sourceMainSha256, sha256(f.mainBytes));
		assert.equal(inspected.handoff.replayedMainSha256, sha256(f.mainBytes));
		assert.equal(
			inspected.handoff.claimSha256,
			sha256(readFileSync(join(directory, "replay.claimed"))),
		);
		assert.equal(inspected.archiveCausalityRecorded, true);
		for (const [key, value] of Object.entries(inspected)) {
			if (
				[
					"handoff",
					"handoffSha256",
					"replayReportSha256",
					"replayedMainSha256",
					"replayedSpoolSha256",
					"archiveCausalityRecorded",
				].includes(key)
			)
				continue;
			assert.equal(value, false, key);
		}
		assert.equal("path" in inspected, false);
		assert.throws(
			() => inspectFinalizedOperationalRecoveryReplayV2ForStaging(session),
			/replay v2 unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("a blocked replay leaves a durable report but never emits a handoff", () => {
	const f = fixture();
	try {
		const workspace = createWorkspace(f);
		const archive = archiveDirectory(f);
		const before = {
			main: sha256(readFileSync(join(archive, "archive-main.sqlite"))),
			spool: sha256(readFileSync(join(archive, "archive-spool.sqlite"))),
		};
		openOperationalRecoveryReplayV2Copies(workspace);
		const result = finalizeOperationalRecoveryReplayV2(
			workspace,
			sealOperationalRecoveryReplayV2Report(
				workspace,
				report({
					phase: "COPY_REPLAY_BLOCKED",
					blocker: "REPLAY_UNCERTAIN",
				}),
			),
		);
		assert.equal("handoverCapability" in result, false);
		assert.equal("handoffSha256" in result, false);
		assert.deepEqual(readdirSync(workspaceDirectory(f)).sort(), [
			"archive-reference.json",
			"generation.dirty",
			"inventory-manifest.json",
			"main.sqlite",
			"reconciliation.required",
			"replay-report.json",
			"replay.claimed",
			"spool.sqlite",
		]);
		assert.deepEqual(
			{
				main: sha256(readFileSync(join(archive, "archive-main.sqlite"))),
				spool: sha256(readFileSync(join(archive, "archive-spool.sqlite"))),
			},
			before,
		);
		assert.throws(
			() => sealOperationalRecoveryReplayV2Report(workspace, report()),
			/replay v2 unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("archive drift, replay sidecars and inode substitution poison the V2 package", () => {
	for (const poison of [
		(f) => {
			const path = join(archiveDirectory(f), "archive-main.sqlite");
			chmodSync(path, 0o600);
			writeFileSync(path, Buffer.from("archive-drift"));
			chmodSync(path, 0o400);
		},
		(f) => writeFileSync(join(workspaceDirectory(f), "main.sqlite-wal"), "x"),
		(f) => chmodSync(join(archiveDirectory(f), "archive-main.sqlite"), 0o600),
		(f) =>
			writeFileSync(join(archiveDirectory(f), "archive-main.sqlite-wal"), "x"),
		(f) =>
			renameSync(
				join(archiveDirectory(f), "archive-main.sqlite"),
				join(archiveDirectory(f), "archive-main.renamed"),
			),
		(f) => {
			const directory = workspaceDirectory(f);
			const path = join(directory, "main.sqlite");
			const replacement = join(directory, "replacement");
			writeFileSync(replacement, f.mainBytes, { mode: 0o600 });
			chmodSync(replacement, 0o600);
			renameSync(replacement, path);
		},
	]) {
		const f = fixture();
		try {
			const workspace = createWorkspace(f);
			poison(f);
			assert.throws(
				() => openOperationalRecoveryReplayV2Copies(workspace),
				(error) =>
					error.message === "operational recovery replay v2 unavailable" &&
					!error.message.includes(f.root),
			);
		} finally {
			cleanup(f);
		}
	}
});

test("a write-boundary failure consumes the V2 package and cannot be retried", () => {
	const f = fixture();
	try {
		const workspace = createWorkspace(f);
		const directory = workspaceDirectory(f);
		openOperationalRecoveryReplayV2Copies(workspace);
		const reportCapability = sealOperationalRecoveryReplayV2Report(
			workspace,
			report(),
		);
		chmodSync(directory, 0o500);
		assert.throws(
			() => finalizeOperationalRecoveryReplayV2(workspace, reportCapability),
			/replay v2 unavailable/,
		);
		chmodSync(directory, 0o700);
		assert.equal(readdirSync(directory).includes("replay-handoff.json"), false);
		assert.throws(
			() =>
				finalizeOperationalRecoveryReplayV2(
					workspace,
					sealOperationalRecoveryReplayV2Report(workspace, report()),
				),
			/replay v2 unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("fixture capture and reports reject extras, accessors and V1-shaped promotion", () => {
	const f = fixture();
	try {
		assert.throws(
			() =>
				prepareOperationalRecoveryReplayV2Fixture({
					archiveSession: f.archiveSession,
					workspaceRoot: f.workspaceRoot,
					extra: true,
				}),
			/replay v2 unavailable/,
		);
	} finally {
		cleanup(f);
	}
	const f2 = fixture();
	try {
		const workspace = createWorkspace(f2);
		openOperationalRecoveryReplayV2Copies(workspace);
		let invoked = 0;
		const accessorReport = { ...report() };
		Object.defineProperty(accessorReport, "phase", {
			enumerable: true,
			get() {
				invoked += 1;
				return "COPY_REPLAYED_CLOSED";
			},
		});
		assert.throws(
			() => sealOperationalRecoveryReplayV2Report(workspace, accessorReport),
			/replay v2 unavailable/,
		);
		assert.equal(invoked, 0);
		assert.throws(
			() =>
				sealOperationalRecoveryReplayV2Report(workspace, {
					...report(),
					extra: true,
				}),
			/replay v2 unavailable/,
		);
		assert.throws(
			() =>
				sealOperationalRecoveryReplayV2Report(workspace, {
					...report(),
					phase: "COPY_REPLAYED_CLOSED_V1",
				}),
			/replay v2 unavailable/,
		);
	} finally {
		cleanup(f2);
	}
});

test("a finalized V2 handoff cold-loads only after archive revalidation", () => {
	const f = fixture();
	try {
		const workspace = createWorkspace(f);
		const directory = workspaceDirectory(f);
		openOperationalRecoveryReplayV2Copies(workspace);
		const finalized = finalizeOperationalRecoveryReplayV2(
			workspace,
			sealOperationalRecoveryReplayV2Report(workspace, report()),
		);
		const credentialDirectory = join(f.root, "credentials");
		mkdirSync(credentialDirectory, { mode: 0o700 });
		writeProtected(
			join(credentialDirectory, "posta-recovery-archive-handoff-ref"),
			readFileSync(join(directory, "archive-reference.json")),
		);
		chmodSync(credentialDirectory, 0o500);
		const archive = loadOperationalRecoveryHistoricalArchiveFixture({
			archiveRoot: f.archiveRoot,
			credentialDirectory,
		});
		const coldCapability = loadFinalizedOperationalRecoveryReplayV2Fixture({
			archiveSession: claimOperationalRecoveryHistoricalArchive(archive),
			workspaceRoot: f.workspaceRoot,
			referenceBytes: finalized.referenceBytes,
		});
		const cold = inspectFinalizedOperationalRecoveryReplayV2ForStaging(
			claimFinalizedOperationalRecoveryReplayV2ForStaging(coldCapability),
		);
		assert.equal(cold.handoffSha256, finalized.handoffSha256);
		assert.equal(
			cold.handoff.protocol,
			"OPERATIONAL_RECOVERY_REPLAY_HANDOFF_CLOSED_V2",
		);
		assert.equal(cold.archiveCausalityRecorded, true);
		assert.throws(
			() => claimFinalizedOperationalRecoveryReplayV2ForStaging(coldCapability),
			/replay v2 unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("cold load rejects a handoff left without the exclusive final seal", () => {
	const f = fixture();
	try {
		const workspace = createWorkspace(f);
		const directory = workspaceDirectory(f);
		openOperationalRecoveryReplayV2Copies(workspace);
		const finalized = finalizeOperationalRecoveryReplayV2(
			workspace,
			sealOperationalRecoveryReplayV2Report(workspace, report()),
		);
		const credentialDirectory = join(f.root, "credentials");
		mkdirSync(credentialDirectory, { mode: 0o700 });
		writeProtected(
			join(credentialDirectory, "posta-recovery-archive-handoff-ref"),
			readFileSync(join(directory, "archive-reference.json")),
		);
		chmodSync(credentialDirectory, 0o500);
		rmSync(join(directory, "replay.finalized"));
		const archive = loadOperationalRecoveryHistoricalArchiveFixture({
			archiveRoot: f.archiveRoot,
			credentialDirectory,
		});
		assert.throws(
			() =>
				loadFinalizedOperationalRecoveryReplayV2Fixture({
					archiveSession: claimOperationalRecoveryHistoricalArchive(archive),
					workspaceRoot: f.workspaceRoot,
					referenceBytes: finalized.referenceBytes,
				}),
			/replay v2 unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("production cold loader is zero-argument and bound to fixed identities", () => {
	const identity = operationalRecoveryReplayV2ProductionIdentity();
	assert.deepEqual(identity, {
		workspaceRoot: "/var/lib/posta-recovery/workspaces-v2",
		credentialDirectory:
			"/run/credentials/posta-coordinator-recovery-staging-v2-materialize.service",
		unit: "posta-coordinator-recovery-replay-v2-only.service",
		stagingUnit: "posta-coordinator-recovery-staging-v2-materialize.service",
	});
	assert.equal(Object.isFrozen(identity), true);
	assert.equal(loadFinalizedOperationalRecoveryReplayV2.length, 0);
	assert.throws(
		() => loadFinalizedOperationalRecoveryReplayV2({}),
		(error) =>
			error.message === "operational recovery replay v2 unavailable" &&
			!error.message.includes("/var/lib"),
	);
});

test("physical stager bridge is path-free, one-shot and pins finalized bytes", () => {
	const f = fixture();
	try {
		const workspace = createWorkspace(f);
		const directory = workspaceDirectory(f);
		openOperationalRecoveryReplayV2Copies(workspace);
		const finalized = finalizeOperationalRecoveryReplayV2(
			workspace,
			sealOperationalRecoveryReplayV2Report(workspace, report()),
		);
		const source = claimFinalizedOperationalRecoveryReplayV2ForPhysicalStaging(
			finalized.handoverCapability,
		);
		assert.throws(
			() =>
				claimFinalizedOperationalRecoveryReplayV2ForStaging(
					finalized.handoverCapability,
				),
			/replay v2 unavailable/,
		);
		const opened =
			openFinalizedOperationalRecoveryReplayV2ForPhysicalStaging(source);
		assert.equal(opened.hashes.replayedMainSha256, sha256(opened.bytes.main));
		assert.equal(opened.hashes.replayedSpoolSha256, sha256(opened.bytes.spool));
		assert.equal(opened.hashes.finalizedSha256, sha256(opened.bytes.finalized));
		const claim = JSON.parse(opened.bytes.claim.toString("utf8"));
		assert.equal(opened.stats.main.inode, claim.mainCopyInode);
		assert.equal(opened.stats.spool.inode, claim.spoolCopyInode);
		assert.equal(opened.stats.main.mode, 0o600);
		assert.equal(opened.stats.spool.mode, 0o600);
		assert.equal(opened.stats.main.size, opened.bytes.main.length);
		assert.equal(opened.stats.spool.size, opened.bytes.spool.length);
		assert.equal("path" in opened, false);
		assert.equal("db" in opened, false);
		assert.equal("callback" in opened, false);
		assert.throws(
			() => openFinalizedOperationalRecoveryReplayV2ForPhysicalStaging(source),
			/replay v2 unavailable/,
		);
		const released = Object.values(opened.bytes);
		assert.equal(
			sealFinalizedOperationalRecoveryReplayV2StagingCopy(source),
			true,
		);
		for (const bytes of released)
			assert.equal(
				bytes.every((byte) => byte === 0),
				true,
			);
		assert.equal(
			assertFinalizedOperationalRecoveryReplayV2StagingSource(source),
			true,
		);
		const reportPath = join(directory, "replay-report.json");
		chmodSync(reportPath, 0o600);
		writeFileSync(reportPath, Buffer.from("drift"));
		chmodSync(reportPath, 0o400);
		assert.throws(
			() => assertFinalizedOperationalRecoveryReplayV2StagingSource(source),
			/replay v2 unavailable/,
		);
		closeFinalizedOperationalRecoveryReplayV2StagingSource(source);
		assert.throws(
			() => closeFinalizedOperationalRecoveryReplayV2StagingSource(source),
			/replay v2 unavailable/,
		);
	} finally {
		cleanup(f);
	}
});
