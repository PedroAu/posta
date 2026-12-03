import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as publicSurface from "../server/intake/operational-recovery-handoff-loader.mjs";
import {
	claimOperationalRecoveryReplayHandoff,
	inspectOperationalRecoveryReplayHandoff,
	prepareOperationalRecoveryReplayHandoffFixture,
} from "../server/intake/operational-recovery-handoff-loader-engine.mjs";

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

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value) => Buffer.from(`${JSON.stringify(value)}\n`);

function fixture({ reportOverrides = {}, reverseCopies = false } = {}) {
	const parent = realpathSync(
		mkdtempSync(join(tmpdir(), "posta-replay-handoff-loader-")),
	);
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
		installationId: "posta-rhcursos",
		storeId: "main",
		generationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		epochId: "epoch-old",
		policyVersion: "policy-old",
		rootDigest: "1".repeat(64),
		bindingDigest: "2".repeat(64),
		mainSha256: "3".repeat(64),
		spoolSha256: "4".repeat(64),
		dirtySha256: sha256(dirty),
	};
	const manifestBytes = canonical(manifest);
	const report = {
		version: 1,
		phase: "COPY_REPLAYED_CLOSED",
		installationId: manifest.installationId,
		tenantId: "tenant-a",
		generationId: manifest.generationId,
		policyVersion: manifest.policyVersion,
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
	Object.assign(report, reportOverrides);
	if (reverseCopies)
		report.copies = Object.fromEntries(Object.entries(report.copies).reverse());
	const reportBytes = canonical(report);
	const handoff = {
		version: 1,
		protocol: "OPERATIONAL_RECOVERY_REPLAY_HANDOFF_CLOSED_V1",
		workspaceId,
		installationId: manifest.installationId,
		storeId: manifest.storeId,
		generationId: manifest.generationId,
		epochId: manifest.epochId,
		policyVersion: manifest.policyVersion,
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
	const reference = {
		version: 1,
		protocol: "OPERATIONAL_RECOVERY_REPLAY_HANDOFF_REF_CLOSED_V1",
		workspaceId,
		handoffSha256: sha256(handoffBytes),
	};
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
	const referencePath = join(
		credentialDirectory,
		"posta-recovery-replay-handoff-ref",
	);
	writeFileSync(referencePath, canonical(reference), { mode: 0o400 });
	chmodSync(credentialDirectory, 0o500);
	return {
		parent,
		workspaceRoot,
		credentialDirectory,
		workspace,
		referencePath,
		handoff,
	};
}

function cleanup(state) {
	try {
		chmodSync(state.credentialDirectory, 0o700);
	} catch {}
	rmSync(state.parent, { recursive: true, force: true });
}

function load(state) {
	return prepareOperationalRecoveryReplayHandoffFixture({
		workspaceRoot: state.workspaceRoot,
		credentialDirectory: state.credentialDirectory,
	});
}

test("durable handoff reloads through an opaque one-shot capability with every gate closed", () => {
	const f = fixture();
	try {
		const capability = load(f);
		assert.equal(Object.getPrototypeOf(capability), null);
		assert.equal(Object.isFrozen(capability), true);
		assert.deepEqual(Object.keys(capability), []);
		const session = claimOperationalRecoveryReplayHandoff(capability);
		assert.equal(Object.getPrototypeOf(session), null);
		assert.equal(Object.isFrozen(session), true);
		assert.throws(
			() => claimOperationalRecoveryReplayHandoff(capability),
			/unavailable/,
		);
		const result = inspectOperationalRecoveryReplayHandoff(session);
		assert.equal(result.protocol, f.handoff.protocol);
		assert.equal(result.workspaceId, f.handoff.workspaceId);
		assert.equal(
			result.inventoryManifestSha256,
			f.handoff.inventoryManifestSha256,
		);
		assert.equal(result.sourceMainSha256, f.handoff.sourceMainSha256);
		assert.equal(result.sourceSpoolSha256, f.handoff.sourceSpoolSha256);
		assert.equal(result.dirtySha256, f.handoff.dirtySha256);
		assert.equal(result.replayedMainSha256, f.handoff.replayedMainSha256);
		assert.equal(result.replayedSpoolSha256, f.handoff.replayedSpoolSha256);
		assert.equal(
			Object.values(result).some((value) => `${value}`.startsWith("/")),
			false,
		);
		for (const gate of [
			"clean",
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
			assert.equal(result[gate], false, gate);
	} finally {
		cleanup(f);
	}
});

test("a changed replay file invalidates the capability before claim", () => {
	const f = fixture();
	try {
		const capability = load(f);
		writeFileSync(join(f.workspace, "main.sqlite"), "changed replayed main\n", {
			mode: 0o600,
		});
		assert.throws(
			() => claimOperationalRecoveryReplayHandoff(capability),
			(error) => {
				assert.equal(error.message, "operational recovery handoff unavailable");
				assert.equal(error.message.includes(f.workspace), false);
				return true;
			},
		);
	} finally {
		cleanup(f);
	}
});

test("marker metadata drift and missing files fail with a closed path-free error", () => {
	const markerDrift = fixture();
	const missing = fixture();
	try {
		const capability = load(markerDrift);
		const marker = join(markerDrift.workspace, "replay.claimed");
		const bytes = readFileSync(marker);
		chmodSync(marker, 0o600);
		writeFileSync(marker, bytes);
		chmodSync(marker, 0o400);
		assert.throws(
			() => claimOperationalRecoveryReplayHandoff(capability),
			/unavailable/,
		);
		rmSync(join(missing.workspace, "replay-report.json"));
		assert.throws(
			() => load(missing),
			(error) => {
				assert.equal(error.message, "operational recovery handoff unavailable");
				assert.equal(error.message.includes(missing.workspace), false);
				return true;
			},
		);
	} finally {
		cleanup(markerDrift);
		cleanup(missing);
	}
});

test("wrong references, noncanonical handoffs, extra files and sidecars fail closed", () => {
	for (const mutate of [
		(f) => {
			chmodSync(f.credentialDirectory, 0o700);
			chmodSync(f.referencePath, 0o600);
			const reference = JSON.parse(readFileSync(f.referencePath, "utf8"));
			reference.handoffSha256 = "0".repeat(64);
			writeFileSync(f.referencePath, canonical(reference), { mode: 0o400 });
			chmodSync(f.referencePath, 0o400);
			chmodSync(f.credentialDirectory, 0o500);
		},
		(f) => {
			chmodSync(join(f.workspace, "replay-handoff.json"), 0o600);
		},
		(f) => {
			writeFileSync(join(f.workspace, "unexpected"), "x", { mode: 0o600 });
		},
		(f) => {
			writeFileSync(join(f.workspace, "main.sqlite-wal"), "x", { mode: 0o600 });
		},
	]) {
		const f = fixture();
		try {
			mutate(f);
			assert.throws(() => load(f), /unavailable/);
		} finally {
			cleanup(f);
		}
	}
});

test("impossible counters and noncanonical nested copy fields fail closed", () => {
	for (const options of [
		{ reportOverrides: { deferred: 1 } },
		{ reportOverrides: { examined: 101, applied: 101 } },
		{ reportOverrides: { examined: 1 } },
		{ reverseCopies: true },
	]) {
		const f = fixture(options);
		try {
			assert.throws(() => load(f), /unavailable/);
		} finally {
			cleanup(f);
		}
	}
});

test("symlinked replay files and writable credential directory fail closed", () => {
	const linked = fixture();
	const writable = fixture();
	try {
		const target = join(linked.parent, "outside-main");
		writeFileSync(target, "outside", { mode: 0o600 });
		rmSync(join(linked.workspace, "main.sqlite"));
		symlinkSync(target, join(linked.workspace, "main.sqlite"));
		assert.throws(() => load(linked), /unavailable/);
		chmodSync(writable.credentialDirectory, 0o700);
		assert.throws(() => load(writable), /unavailable/);
	} finally {
		cleanup(linked);
		cleanup(writable);
	}
});

test("production surface is fixed, zero-argument and unavailable outside its systemd identity", () => {
	assert.deepEqual(Object.keys(publicSurface), [
		"claimOperationalRecoveryReplayHandoff",
		"inspectOperationalRecoveryReplayHandoff",
		"loadOperationalRecoveryReplayHandoff",
	]);
	assert.equal(publicSurface.loadOperationalRecoveryReplayHandoff.length, 0);
	assert.equal(publicSurface.claimOperationalRecoveryReplayHandoff.length, 1);
	assert.equal(publicSurface.inspectOperationalRecoveryReplayHandoff.length, 1);
	assert.throws(
		() => publicSurface.loadOperationalRecoveryReplayHandoff(),
		/unavailable/,
	);
});
