import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import * as publicSurface from "../server/intake/operational-recovery-archive.mjs";
import {
	claimOperationalRecoveryHistoricalArchive,
	createOperationalRecoveryHistoricalArchiveFixture,
	inspectOperationalRecoveryHistoricalArchive,
	loadOperationalRecoveryHistoricalArchiveFixture,
	operationalRecoveryArchiveProductionIdentity,
} from "../server/intake/operational-recovery-archive-engine.mjs";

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
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posta-archive-")));
	const sourceDirectory = join(root, "source");
	const archiveRoot = join(root, "archives");
	const credentialDirectory = join(root, "credentials");
	for (const directory of [sourceDirectory, archiveRoot, credentialDirectory]) {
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
	return {
		root,
		sourceDirectory,
		archiveRoot,
		credentialDirectory,
		mainBytes,
		spoolBytes,
	};
}

function cleanup(f) {
	try {
		chmodSync(f.credentialDirectory, 0o700);
	} catch {}
	try {
		chmodSync(f.sourceDirectory, 0o700);
	} catch {}
	rmSync(f.root, { recursive: true, force: true });
}

function archiveDirectory(f) {
	const entries = readdirSync(f.archiveRoot);
	assert.equal(entries.length, 1);
	return join(f.archiveRoot, entries[0]);
}

function create(f) {
	return createOperationalRecoveryHistoricalArchiveFixture({
		archiveRoot: f.archiveRoot,
		sourceDirectory: f.sourceDirectory,
	});
}

function inspect(capability) {
	return inspectOperationalRecoveryHistoricalArchive(
		claimOperationalRecoveryHistoricalArchive(capability),
	);
}

function installReference(f, referenceBytes) {
	writeProtected(
		join(f.credentialDirectory, "posta-recovery-archive-handoff-ref"),
		referenceBytes,
	);
	chmodSync(f.credentialDirectory, 0o500);
}

test("historical archive seals distinct pre-replay inodes and keeps every gate closed", () => {
	const f = fixture();
	try {
		const capability = create(f);
		const directory = archiveDirectory(f);
		assert.deepEqual(readdirSync(directory).sort(), [
			"archive-handoff.json",
			"archive-main.sqlite",
			"archive-manifest.json",
			"archive-spool.sqlite",
			"archive.sealed",
			"generation.dirty",
			"inventory-manifest.json",
		]);
		const sourceMain = statSync(join(f.sourceDirectory, "main.sqlite"));
		const sourceSpool = statSync(join(f.sourceDirectory, "spool.sqlite"));
		const archiveMain = statSync(join(directory, "archive-main.sqlite"));
		const archiveSpool = statSync(join(directory, "archive-spool.sqlite"));
		assert.notEqual(
			`${sourceMain.dev}:${sourceMain.ino}`,
			`${archiveMain.dev}:${archiveMain.ino}`,
		);
		assert.notEqual(
			`${sourceSpool.dev}:${sourceSpool.ino}`,
			`${archiveSpool.dev}:${archiveSpool.ino}`,
		);
		assert.notEqual(
			`${archiveMain.dev}:${archiveMain.ino}`,
			`${archiveSpool.dev}:${archiveSpool.ino}`,
		);
		const result = inspect(capability);
		assert.equal(
			result.protocol,
			"OPERATIONAL_RECOVERY_ARCHIVE_HANDOFF_CLOSED_V1",
		);
		assert.equal(result.historicalArchiveSealed, true);
		assert.equal(result.preReplayCopyIdentityVerified, false);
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
			assert.equal(result[gate], false);
		assert.equal("path" in result, false);
		assert.equal("db" in result, false);
		assert.equal("key" in result, false);
		assert.throws(
			() => claimOperationalRecoveryHistoricalArchive(capability),
			/historical archive unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("archive reloads from one fixed canonical reference and consumes sessions once", () => {
	const f = fixture();
	try {
		const created = inspect(create(f));
		installReference(f, created.referenceBytes);
		const loaded = loadOperationalRecoveryHistoricalArchiveFixture({
			archiveRoot: f.archiveRoot,
			credentialDirectory: f.credentialDirectory,
		});
		const session = claimOperationalRecoveryHistoricalArchive(loaded);
		const result = inspectOperationalRecoveryHistoricalArchive(session);
		assert.equal(result.archiveHandoffSha256, created.archiveHandoffSha256);
		assert.equal(result.mainSha256, sha256(f.mainBytes));
		assert.equal(result.spoolSha256, sha256(f.spoolBytes));
		assert.throws(
			() => inspectOperationalRecoveryHistoricalArchive(session),
			/historical archive unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("credential drift poisons the loaded capability and errors stay path-free", () => {
	const f = fixture();
	try {
		const created = inspect(create(f));
		installReference(f, created.referenceBytes);
		const loaded = loadOperationalRecoveryHistoricalArchiveFixture({
			archiveRoot: f.archiveRoot,
			credentialDirectory: f.credentialDirectory,
		});
		chmodSync(f.credentialDirectory, 0o700);
		const referencePath = join(
			f.credentialDirectory,
			"posta-recovery-archive-handoff-ref",
		);
		chmodSync(referencePath, 0o600);
		writeFileSync(referencePath, Buffer.from("changed\n"));
		chmodSync(referencePath, 0o400);
		chmodSync(f.credentialDirectory, 0o500);
		assert.throws(
			() => claimOperationalRecoveryHistoricalArchive(loaded),
			(error) =>
				error.message ===
					"operational recovery historical archive unavailable" &&
				!error.message.includes(f.root),
		);
		assert.throws(
			() => claimOperationalRecoveryHistoricalArchive(loaded),
			/historical archive unavailable/,
		);
		assert.throws(
			() =>
				loadOperationalRecoveryHistoricalArchiveFixture({
					archiveRoot: join(f.root, "missing"),
					credentialDirectory: f.credentialDirectory,
				}),
			(error) =>
				error.message ===
					"operational recovery historical archive unavailable" &&
				!error.message.includes(f.root),
		);
	} finally {
		cleanup(f);
	}
});

test("permission, inode, byte and sidecar drift invalidate an archive", () => {
	for (const mutate of [
		(directory) => chmodSync(join(directory, "archive-main.sqlite"), 0o600),
		(directory) =>
			writeProtected(
				join(directory, "archive-main.sqlite-wal"),
				Buffer.from("wal"),
			),
		(directory) => {
			const path = join(directory, "archive-main.sqlite");
			const old = join(directory, "archive-main.sqlite.old");
			renameSync(path, old);
			copyFileSync(old, path);
			chmodSync(path, 0o400);
			rmSync(old);
		},
	]) {
		const f = fixture();
		try {
			const capability = create(f);
			mutate(archiveDirectory(f));
			assert.throws(
				() => claimOperationalRecoveryHistoricalArchive(capability),
				/historical archive unavailable/,
			);
		} finally {
			cleanup(f);
		}
	}
});

test("missing final seal and replayed substitution cannot be loaded as history", () => {
	const f = fixture();
	try {
		const created = inspect(create(f));
		installReference(f, created.referenceBytes);
		const directory = archiveDirectory(f);
		rmSync(join(directory, "archive.sealed"));
		assert.throws(
			() =>
				loadOperationalRecoveryHistoricalArchiveFixture({
					archiveRoot: f.archiveRoot,
					credentialDirectory: f.credentialDirectory,
				}),
			/historical archive unavailable/,
		);
		writeProtected(
			join(directory, "archive.sealed"),
			Buffer.from("POSTA_RECOVERY_ARCHIVE_SEALED_V1\n"),
		);
		chmodSync(f.credentialDirectory, 0o700);
		chmodSync(join(directory, "archive-main.sqlite"), 0o600);
		writeFileSync(
			join(directory, "archive-main.sqlite"),
			Buffer.from("replayed-main"),
		);
		chmodSync(join(directory, "archive-main.sqlite"), 0o400);
		chmodSync(f.credentialDirectory, 0o500);
		assert.throws(
			() =>
				loadOperationalRecoveryHistoricalArchiveFixture({
					archiveRoot: f.archiveRoot,
					credentialDirectory: f.credentialDirectory,
				}),
			/historical archive unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("source aliases and unexpected source entries fail before a usable archive", () => {
	for (const mutate of [
		(f) => {
			chmodSync(f.sourceDirectory, 0o700);
			writeProtected(
				join(f.sourceDirectory, "main.sqlite-wal"),
				Buffer.from("wal"),
			);
			chmodSync(f.sourceDirectory, 0o500);
		},
		(f) => {
			chmodSync(f.sourceDirectory, 0o700);
			rmSync(join(f.sourceDirectory, "spool.sqlite"));
			linkSync(
				join(f.sourceDirectory, "main.sqlite"),
				join(f.sourceDirectory, "spool.sqlite"),
			);
			chmodSync(f.sourceDirectory, 0o500);
		},
	]) {
		const f = fixture();
		try {
			mutate(f);
			assert.throws(() => create(f), /historical archive unavailable/);
			assert.equal(readdirSync(f.archiveRoot).length, 0);
		} finally {
			cleanup(f);
		}
	}
});

test("fixture capture rejects extras, accessors and proxies while production stays zero-argument", () => {
	const f = fixture();
	let calls = 0;
	try {
		assert.throws(
			() =>
				createOperationalRecoveryHistoricalArchiveFixture({
					archiveRoot: f.archiveRoot,
					get sourceDirectory() {
						calls += 1;
						return f.sourceDirectory;
					},
				}),
			/historical archive unavailable/,
		);
		assert.equal(calls, 0);
		assert.throws(
			() =>
				createOperationalRecoveryHistoricalArchiveFixture({
					archiveRoot: f.archiveRoot,
					sourceDirectory: f.sourceDirectory,
					extra: true,
				}),
			/historical archive unavailable/,
		);
		assert.throws(
			() =>
				createOperationalRecoveryHistoricalArchiveFixture(
					new Proxy(
						{
							archiveRoot: f.archiveRoot,
							sourceDirectory: f.sourceDirectory,
						},
						{},
					),
				),
			/historical archive unavailable/,
		);
		assert.equal(
			publicSurface.loadOperationalRecoveryHistoricalArchive.length,
			0,
		);
		assert.equal(
			publicSurface.claimOperationalRecoveryHistoricalArchive.length,
			1,
		);
		assert.equal(
			publicSurface.inspectOperationalRecoveryHistoricalArchive.length,
			1,
		);
		assert.deepEqual(
			Object.keys(operationalRecoveryArchiveProductionIdentity()).sort(),
			["archiveRoot", "credentialDirectory", "unit"],
		);
		assert.throws(
			() => publicSurface.loadOperationalRecoveryHistoricalArchive(),
			/historical archive unavailable/,
		);
	} finally {
		cleanup(f);
	}
});
