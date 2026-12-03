// Test-only installer for the two recovery generation genesis rows. It consumes
// a branded sealed candidate, copies its stores into a further descendant and
// mutates only that unsealed copy. Main and spool commit independently. No final
// package seal, cold-reopen claim, authority, recovery, ACK or send permission
// is produced here.
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	renameSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { types as utilTypes } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import {
	createFreshnessJournalVerifier,
	inspectFreshnessJournal,
	prepareOperationalOrderedSpoolJournalV2ValidationFixture,
	validateOperationalOrderedSpoolJournalV2Fixture,
} from "./freshness-journal-verifier.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";
import { computeMainCommitment } from "./main-checkpoint.mjs";
import { openOperationalRecoveryGenerationGenesisV2Fixture } from "./operational-recovery-generation-genesis-v2.mjs";
import { openOperationalRecoveryGenerationInstallCandidateV2ForGenesisFixture } from "./operational-recovery-generation-install-candidate-v2.mjs";
import {
	computeOperationalOrderedSpoolCommitmentV2,
	prepareOperationalOrderedSpoolCheckpointV2ContextFixture,
} from "./spool-checkpoint.mjs";

const unavailable = () =>
	new Error("operational recovery generation genesis installer v2 unavailable");
const hash = /^[a-f0-9]{64}$/;
const id = /^[A-Za-z0-9._-]{1,128}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const maxUint64 = (1n << 64n) - 1n;
const configFields = Object.freeze([
	"candidateSource",
	"genesisSession",
	"installationRoot",
	"newMainIntegrityKey",
	"newSpoolIntegrityKey",
	"assertFence",
	"maxRows",
	"maxBytes",
	"maxJournalEntries",
	"crashAfter",
	"beforeValidatedMarker",
	"beforeSpoolValidation",
	"beforeValidatedRename",
	"afterValidatedFsync",
]);
const headFields = Object.freeze([
	"position",
	"version",
	"commitment",
	"snapshot",
]);
const installedIdPattern = /^generation-genesis-v2-[A-Za-z0-9_-]{6,64}$/;
const phaseReferenceFields = Object.freeze([
	"version",
	"protocol",
	"installedCandidateId",
	"phaseSealSha256",
]);
const phaseCapabilities = new WeakMap();
const phaseSessions = new WeakMap();
const closedMarkerBytes = Object.freeze({
	dirty: Buffer.from("POSTA_RECOVERY_GENERATION_GENESIS_DIRTY_V2\n"),
	cold: Buffer.from("POSTA_RECOVERY_GENERATION_COLD_REOPEN_REQUIRED_V2\n"),
	reconciliation: Buffer.from("POSTA_RECOVERY_RECONCILIATION_REQUIRED_V2\n"),
	authority: Buffer.from("POSTA_RECOVERY_AUTHORITY_FINALIZATION_REQUIRED_V2\n"),
});
const falseGates = Object.freeze({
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
});
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayBuffer = Object.getOwnPropertyDescriptor(
	typedArrayPrototype,
	"buffer",
).get;
const typedArrayByteOffset = Object.getOwnPropertyDescriptor(
	typedArrayPrototype,
	"byteOffset",
).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(
	typedArrayPrototype,
	"length",
).get;
const arrayBufferByteLength = Object.getOwnPropertyDescriptor(
	ArrayBuffer.prototype,
	"byteLength",
).get;
const fillBytes = Uint8Array.prototype.fill;

function fixtureEnvironment() {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
}

function capture(value, fields) {
	try {
		const result = capturePlainData(value, fields);
		if (Object.keys(result).length !== fields.length) throw unavailable();
		return result;
	} catch {
		throw unavailable();
	}
}

function copyExactKey(value) {
	let copy;
	try {
		if (
			!utilTypes.isUint8Array(value) ||
			Object.getPrototypeOf(value) !== Uint8Array.prototype ||
			typedArrayLength.call(value) !== 32 ||
			typedArrayByteOffset.call(value) !== 0
		)
			throw unavailable();
		const buffer = typedArrayBuffer.call(value);
		if (
			Object.getPrototypeOf(buffer) !== ArrayBuffer.prototype ||
			arrayBufferByteLength.call(buffer) !== 32
		)
			throw unavailable();
		copy = Buffer.allocUnsafe(32);
		let offset = 0;
		for (const byte of Uint8Array.prototype.values.call(value)) {
			if (offset >= copy.length) throw unavailable();
			copy[offset++] = byte;
		}
		if (offset !== copy.length) throw unavailable();
		return copy;
	} catch {
		if (copy) fillBytes.call(copy, 0);
		throw unavailable();
	}
}

function normalizeHead(value) {
	const head = capture(value, headFields);
	if (
		!decimal.test(head.position ?? "") ||
		!decimal.test(head.version ?? "") ||
		BigInt(head.position) > maxUint64 ||
		BigInt(head.version) > maxUint64 ||
		!hash.test(head.commitment ?? "") ||
		!hash.test(head.snapshot ?? "")
	)
		throw unavailable();
	return Object.freeze(
		Object.fromEntries(headFields.map((field) => [field, head[field]])),
	);
}

function assertFence(assertion) {
	try {
		requireSynchronousGuard(assertion(), unavailable().message);
	} catch {
		throw unavailable();
	}
}

function syncPath(path, directory = false) {
	let fd;
	try {
		fd = openSync(
			path,
			constants.O_RDONLY |
				(directory ? constants.O_DIRECTORY : 0) |
				constants.O_NOFOLLOW |
				constants.O_CLOEXEC,
		);
		fsyncSync(fd);
	} catch {
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function writeExclusive(path, bytes, uid, mode = 0o400) {
	let fd;
	try {
		fd = openSync(
			path,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW |
				constants.O_CLOEXEC,
			mode,
		);
		let offset = 0;
		while (offset < bytes.length)
			offset += writeSync(fd, bytes, offset, bytes.length - offset);
		fsyncSync(fd);
		const stat = fstatSync(fd);
		if (
			!stat.isFile() ||
			stat.uid !== uid ||
			stat.nlink !== 1 ||
			(stat.mode & 0o777) !== mode ||
			stat.size !== bytes.length
		)
			throw unavailable();
	} catch {
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function inspectRoot(path) {
	const uid = process.geteuid?.() ?? process.getuid?.();
	const stat = lstatSync(path);
	if (
		typeof path !== "string" ||
		!path.startsWith("/") ||
		realpathSync(path) !== path ||
		!stat.isDirectory() ||
		stat.uid !== uid ||
		(stat.mode & 0o777) !== 0o700
	)
		throw unavailable();
	return Object.freeze({
		uid,
		device: String(stat.dev),
		inode: String(stat.ino),
		mode: stat.mode & 0o777,
	});
}

// This closes the modeled fixture boundary. Production still needs a
// directory-fd/openat composition to resist an external rename between path
// syscalls; a cooperative fence and repeated lstat are not that proof.
function assertRootPin(path, expected) {
	const current = inspectRoot(path);
	if (
		current.uid !== expected.uid ||
		current.device !== expected.device ||
		current.inode !== expected.inode ||
		current.mode !== expected.mode
	)
		throw unavailable();
}

function inside(path, ancestor) {
	return path === ancestor || path.startsWith(`${ancestor}${sep}`);
}

function pinStore(path, uid) {
	let fd;
	try {
		fd = openSync(
			path,
			constants.O_RDONLY |
				constants.O_NOFOLLOW |
				constants.O_CLOEXEC |
				constants.O_NONBLOCK,
		);
		const before = fstatSync(fd);
		if (
			!before.isFile() ||
			before.uid !== uid ||
			before.nlink !== 1 ||
			(before.mode & 0o777) !== 0o600 ||
			before.size < 1 ||
			before.size > 536_870_912
		)
			throw unavailable();
		const digest = createHash("sha256");
		const buffer = Buffer.allocUnsafe(Math.min(before.size, 1024 * 1024));
		let offset = 0;
		while (offset < before.size) {
			const count = readSync(
				fd,
				buffer,
				0,
				Math.min(buffer.length, before.size - offset),
				offset,
			);
			if (!count) throw unavailable();
			digest.update(buffer.subarray(0, count));
			offset += count;
		}
		const after = fstatSync(fd);
		const pathStat = lstatSync(path);
		if (
			before.dev !== after.dev ||
			before.ino !== after.ino ||
			before.size !== after.size ||
			before.mtimeMs !== after.mtimeMs ||
			before.ctimeMs !== after.ctimeMs ||
			before.dev !== pathStat.dev ||
			before.ino !== pathStat.ino ||
			before.size !== pathStat.size
		)
			throw unavailable();
		return Object.freeze({
			device: String(before.dev),
			inode: String(before.ino),
			size: String(before.size),
			sha256: digest.digest("hex"),
		});
	} catch {
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function assertPinnedStore(path, uid, expected) {
	const current = pinStore(path, uid);
	if (
		current.device !== expected.device ||
		current.inode !== expected.inode ||
		current.size !== expected.size ||
		current.sha256 !== expected.sha256
	)
		throw unavailable();
	return current;
}

function assertSameInode(path, uid, expected) {
	const current = pinStore(path, uid);
	if (current.device !== expected.device || current.inode !== expected.inode)
		throw unavailable();
	return current;
}

function pinMarker(path, uid, expectedBytes) {
	let fd;
	try {
		fd = openSync(
			path,
			constants.O_RDONLY |
				constants.O_NOFOLLOW |
				constants.O_CLOEXEC |
				constants.O_NONBLOCK,
		);
		const before = fstatSync(fd);
		if (
			!before.isFile() ||
			before.uid !== uid ||
			before.nlink !== 1 ||
			(before.mode & 0o777) !== 0o400 ||
			before.size !== expectedBytes.length ||
			before.size < 1 ||
			before.size > 65_536
		)
			throw unavailable();
		const bytes = Buffer.allocUnsafe(before.size);
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
			if (!count) throw unavailable();
			offset += count;
		}
		const after = fstatSync(fd);
		const pathStat = lstatSync(path);
		if (
			!bytes.equals(expectedBytes) ||
			before.dev !== after.dev ||
			before.ino !== after.ino ||
			before.size !== after.size ||
			before.mtimeMs !== after.mtimeMs ||
			before.ctimeMs !== after.ctimeMs ||
			before.dev !== pathStat.dev ||
			before.ino !== pathStat.ino ||
			before.size !== pathStat.size
		)
			throw unavailable();
		return Object.freeze({
			device: String(before.dev),
			inode: String(before.ino),
			size: String(before.size),
			sha256: createHash("sha256").update(bytes).digest("hex"),
		});
	} catch {
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function assertPinnedMarker(path, uid, bytes, expected) {
	const current = pinMarker(path, uid, bytes);
	if (
		current.device !== expected.device ||
		current.inode !== expected.inode ||
		current.size !== expected.size ||
		current.sha256 !== expected.sha256
	)
		throw unavailable();
}

function writePhaseSeal(path, bytes, uid, crashAfter) {
	let fd;
	try {
		fd = openSync(
			path,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW |
				constants.O_CLOEXEC,
			0o400,
		);
		let offset = 0;
		while (offset < bytes.length)
			offset += writeSync(fd, bytes, offset, bytes.length - offset);
		const stat = fstatSync(fd);
		if (
			!stat.isFile() ||
			stat.uid !== uid ||
			stat.nlink !== 1 ||
			(stat.mode & 0o777) !== 0o400 ||
			stat.size !== bytes.length
		)
			throw unavailable();
		maybeCrash("phase-seal-before-fsync", crashAfter);
		fsyncSync(fd);
		maybeCrash("phase-seal-after-fsync", crashAfter);
	} catch {
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

const successfulPhaseNames = Object.freeze(
	[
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
	].sort(),
);

function assertPhaseState(state) {
	if (
		realpathSync(state.directory) !== state.directory ||
		!lstatSync(state.directory).isDirectory() ||
		lstatSync(state.directory).uid !== state.uid ||
		(lstatSync(state.directory).mode & 0o777) !== 0o700 ||
		readdirSync(state.directory).sort().join("\0") !==
			successfulPhaseNames.join("\0")
	)
		throw unavailable();
	assertPinnedStore(state.mainPath, state.uid, state.mainPin);
	assertPinnedStore(state.spoolPath, state.uid, state.spoolPin);
	for (const artifact of Object.values(state.artifacts))
		assertPinnedMarker(artifact.path, state.uid, artifact.bytes, artifact.pin);
	assertPinnedMarker(
		state.phaseSeal.path,
		state.uid,
		state.phaseSeal.bytes,
		state.phaseSeal.pin,
	);
	if (
		createHash("sha256").update(state.phaseSeal.bytes).digest("hex") !==
			state.phaseSealSha256 ||
		!state.referenceBytes.equals(
			canonical({
				version: 2,
				protocol:
					"OPERATIONAL_RECOVERY_GENERATION_GENESIS_PHASE_REFERENCE_CLOSED_V2",
				installedCandidateId: state.publicResult.installedCandidateId,
				phaseSealSha256: state.phaseSealSha256,
			}),
		)
	)
		throw unavailable();
}

function publicPhaseResult(state) {
	return Object.freeze({
		...state.publicResult,
		referenceBytes: Buffer.from(state.referenceBytes),
	});
}

function canonical(value) {
	return Buffer.from(`${JSON.stringify(value)}\n`);
}

function assertStorePath(path, directory, uid) {
	const stat = lstatSync(path);
	if (
		typeof path !== "string" ||
		realpathSync(path) !== path ||
		dirname(path) !== directory ||
		!stat.isFile() ||
		stat.uid !== uid ||
		stat.nlink !== 1 ||
		(stat.mode & 0o777) !== 0o600
	)
		throw unavailable();
	for (const suffix of ["-wal", "-shm", "-journal"])
		try {
			lstatSync(`${path}${suffix}`);
			throw unavailable();
		} catch (error) {
			if (error?.code !== "ENOENT") throw unavailable();
		}
}

function computeSnapshot(kind, db, identity, key, assertion, limits) {
	const options = {
		db,
		installationId: identity.installationId,
		storeId: kind === "main" ? identity.mainStoreId : identity.spoolStoreId,
		generationId: identity.generationId,
		epochId: identity.epochId,
		policyVersion: identity.policyVersion,
		integrityKey: key,
		assertFence: assertion,
		maxRows: limits.maxRows,
		maxBytes: limits.maxBytes,
	};
	if (kind === "main") return computeMainCommitment(options);
	return computeOperationalOrderedSpoolCommitmentV2(
		prepareOperationalOrderedSpoolCheckpointV2ContextFixture(options),
	);
}

function installHead({
	path,
	kind,
	identity,
	key,
	genesis,
	assertion,
	limits,
	crashAfter,
}) {
	const db = new DatabaseSync(path);
	let committed = false;
	try {
		db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
		assertFence(assertion);
		const checkpoint = computeSnapshot(
			kind,
			db,
			identity,
			key,
			assertion,
			limits,
		);
		if (
			checkpoint.commitment !== genesis.snapshot ||
			checkpoint.clean !== false ||
			(kind === "main"
				? checkpoint.version !== 1
				: checkpoint.version !== 4 ||
					checkpoint.protocol !== "OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2")
		)
			throw unavailable();
		db.exec(
			"DELETE FROM posta_freshness_log; DELETE FROM posta_freshness_head",
		);
		db.prepare(
			"INSERT INTO posta_freshness_head(singleton,position,version,commitment,snapshot) VALUES(1,?,?,?,?)",
		).run(
			genesis.position,
			genesis.version,
			genesis.commitment,
			genesis.snapshot,
		);
		assertFence(assertion);
		db.exec("COMMIT");
		committed = true;
	} catch {
		if (!committed && db.isTransaction)
			try {
				db.exec("ROLLBACK");
			} catch {}
		throw unavailable();
	} finally {
		db.close();
	}
	maybeCrash(`${kind}-commit-before-fsync`, crashAfter);
	syncPath(path);
	syncPath(dirname(path), true);
	maybeCrash(`${kind}-fsynced-before-marker`, crashAfter);
}

async function validateInstalledHead({
	path,
	kind,
	identity,
	key,
	genesis,
	assertion,
	limits,
}) {
	const db = new DatabaseSync(path, { readOnly: true });
	let capability;
	try {
		const common = {
			db,
			installationId: identity.installationId,
			storeId: kind === "main" ? identity.mainStoreId : identity.spoolStoreId,
			generationId: identity.generationId,
			epochId: identity.epochId,
			policyVersion: identity.policyVersion,
			integrityKey: key,
			genesis,
			maxRows: limits.maxRows,
			maxBytes: limits.maxBytes,
			maxJournalEntries: limits.maxJournalEntries,
			assertFence: assertion,
		};
		capability =
			kind === "main"
				? createFreshnessJournalVerifier({
						...common,
						resourceKind: "main",
						orderedSpool: false,
					})
				: prepareOperationalOrderedSpoolJournalV2ValidationFixture(common);
		db.exec("BEGIN");
		const result =
			kind === "main"
				? await inspectFreshnessJournal(capability)
				: await validateOperationalOrderedSpoolJournalV2Fixture(capability);
		if (
			result.journalVerified !== true ||
			result.snapshotVerified !== true ||
			result.count !== 0 ||
			headFields.some((field) => result[field] !== genesis[field]) ||
			(kind === "spool" &&
				(result.protocol !== "OPERATIONAL_ORDERED_SPOOL_JOURNAL_V2" ||
					result.checkpointProtocol !==
						"OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2"))
		)
			throw unavailable();
		db.exec("ROLLBACK");
		return result;
	} catch {
		if (db.isTransaction)
			try {
				db.exec("ROLLBACK");
			} catch {}
		throw unavailable();
	} finally {
		db.close();
	}
}

function maybeCrash(point, selected) {
	if (point === selected) throw unavailable();
}

export async function installOperationalRecoveryGenerationGenesesV2Fixture(
	input,
) {
	let mainKey;
	let spoolKey;
	let source;
	try {
		fixtureEnvironment();
		const config = capture(input, configFields);
		if (
			typeof config.assertFence !== "function" ||
			utilTypes.isProxy(config.assertFence) ||
			!Number.isSafeInteger(config.maxRows) ||
			config.maxRows < 0 ||
			!Number.isSafeInteger(config.maxBytes) ||
			config.maxBytes < 1 ||
			!Number.isSafeInteger(config.maxJournalEntries) ||
			config.maxJournalEntries < 1 ||
			typeof config.beforeValidatedMarker !== "function" ||
			utilTypes.isProxy(config.beforeValidatedMarker) ||
			typeof config.beforeSpoolValidation !== "function" ||
			utilTypes.isProxy(config.beforeSpoolValidation) ||
			typeof config.beforeValidatedRename !== "function" ||
			utilTypes.isProxy(config.beforeValidatedRename) ||
			typeof config.afterValidatedFsync !== "function" ||
			utilTypes.isProxy(config.afterValidatedFsync) ||
			![
				"",
				"main-commit-before-fsync",
				"main-fsynced-before-marker",
				"main-committed",
				"spool-commit-before-fsync",
				"spool-fsynced-before-marker",
				"spool-committed",
				"validated-before-marker",
				"validated-pending-synced",
				"validated-renamed-before-directory-fsync",
				"phase-seal-before-fsync",
				"phase-seal-after-fsync",
			].includes(config.crashAfter)
		)
			throw unavailable();
		mainKey = copyExactKey(config.newMainIntegrityKey);
		spoolKey = copyExactKey(config.newSpoolIntegrityKey);
		if (mainKey.equals(spoolKey)) throw unavailable();
		source =
			openOperationalRecoveryGenerationInstallCandidateV2ForGenesisFixture(
				config.candidateSource,
			);
		const genesis = openOperationalRecoveryGenerationGenesisV2Fixture(
			config.genesisSession,
		);
		const mainGenesis = normalizeHead(genesis.mainGenesis);
		const spoolGenesis = normalizeHead(genesis.spoolGenesis);
		if (
			source.protocol !==
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_INSTALLATION_FIXTURE_SOURCE_V2" ||
			genesis.protocol !==
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_FIXTURE_INPUT_V2" ||
			genesis.stagingPackageBound !== false ||
			Object.keys(falseGates).some(
				(field) => source[field] !== false || genesis[field] !== false,
			) ||
			!hash.test(genesis.bindingSha256 ?? "") ||
			!hash.test(source.sealedSha256 ?? "") ||
			!hash.test(source.mainSha256 ?? "") ||
			!hash.test(source.spoolSha256 ?? "") ||
			!Buffer.isBuffer(source.mainBytes) ||
			!Buffer.isBuffer(source.spoolBytes) ||
			createHash("sha256").update(source.mainBytes).digest("hex") !==
				source.mainSha256 ||
			createHash("sha256").update(source.spoolBytes).digest("hex") !==
				source.spoolSha256 ||
			![
				genesis.identity.installationId,
				genesis.identity.mainStoreId,
				genesis.identity.spoolStoreId,
				genesis.identity.generationId,
				genesis.identity.epochId,
				genesis.identity.policyVersion,
				genesis.identity.stagingId,
				genesis.identity.archiveId,
				genesis.identity.workspaceId,
			].every((value) => typeof value === "string" && id.test(value)) ||
			!hash.test(genesis.identity.stagingSealedSha256 ?? "") ||
			genesis.identity.mainStoreId === genesis.identity.spoolStoreId ||
			genesis.identity.stagingId !== source.lineage?.stagingId ||
			genesis.identity.stagingSealedSha256 !==
				source.lineage?.stagingSealedSha256 ||
			genesis.identity.archiveId !== source.lineage?.archiveId ||
			genesis.identity.workspaceId !== source.lineage?.workspaceId
		)
			throw unavailable();
		assertFence(config.assertFence);
		const root = inspectRoot(config.installationRoot);
		if (
			!Array.isArray(source.protectedPaths) ||
			source.protectedPaths.length !== 6 ||
			source.protectedPaths.some(
				(path) =>
					typeof path !== "string" ||
					!path.startsWith("/") ||
					realpathSync(path) !== path,
			) ||
			source.protectedPaths.some((path) =>
				inside(config.installationRoot, path),
			)
		)
			throw unavailable();
		assertRootPin(config.installationRoot, root);
		const directory = mkdtempSync(
			join(config.installationRoot, "generation-genesis-v2-"),
		);
		assertRootPin(config.installationRoot, root);
		chmodSync(directory, 0o700);
		const installedCandidateId = basename(directory);
		if (!installedIdPattern.test(installedCandidateId)) throw unavailable();
		const mainPath = join(directory, "main.sqlite");
		const spoolPath = join(directory, "spool.sqlite");
		writeExclusive(mainPath, source.mainBytes, root.uid, 0o600);
		writeExclusive(spoolPath, source.spoolBytes, root.uid, 0o600);
		for (const [name, bytes] of [
			["generation-installation.dirty", closedMarkerBytes.dirty],
			["cold-reopen.required", closedMarkerBytes.cold],
			["reconciliation.required", closedMarkerBytes.reconciliation],
			["authority-finalization.required", closedMarkerBytes.authority],
		])
			writeExclusive(join(directory, name), bytes, root.uid);
		const mainCreatedPin = pinStore(mainPath, root.uid);
		const spoolCreatedPin = pinStore(spoolPath, root.uid);
		if (
			(mainCreatedPin.device === source.mainDevice &&
				mainCreatedPin.inode === source.mainInode) ||
			(spoolCreatedPin.device === source.spoolDevice &&
				spoolCreatedPin.inode === source.spoolInode) ||
			mainCreatedPin.sha256 !== source.mainSha256 ||
			spoolCreatedPin.sha256 !== source.spoolSha256
		)
			throw unavailable();
		syncPath(directory, true);
		syncPath(config.installationRoot, true);
		assertStorePath(mainPath, directory, root.uid);
		assertStorePath(spoolPath, directory, root.uid);
		const started = canonical({
			version: 2,
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_INSTALLATION_STARTED_CLOSED_V2",
			candidateId: source.candidateId,
			installedCandidateId,
			predecessorPackageId: source.predecessorPackageId,
			candidateSealSha256: source.sealedSha256,
			genesisBindingSha256: genesis.bindingSha256,
			originalMainSha256: source.mainSha256,
			originalSpoolSha256: source.spoolSha256,
			stagingId: source.lineage.stagingId,
			stagingSealedSha256: source.lineage.stagingSealedSha256,
			archiveId: source.lineage.archiveId,
			workspaceId: source.lineage.workspaceId,
			generationGenesesInstalled: false,
			generationColdReopened: false,
		});
		writeExclusive(
			join(directory, "genesis-installation.started"),
			started,
			root.uid,
		);
		syncPath(directory, true);
		const limits = Object.freeze({
			maxRows: config.maxRows,
			maxBytes: config.maxBytes,
			maxJournalEntries: config.maxJournalEntries,
		});
		installHead({
			path: mainPath,
			kind: "main",
			identity: genesis.identity,
			key: mainKey,
			genesis: mainGenesis,
			assertion: config.assertFence,
			limits,
			crashAfter: config.crashAfter,
		});
		assertSameInode(mainPath, root.uid, mainCreatedPin);
		const mainInstalledBytes = canonical({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_MAIN_GENESIS_INSTALLED_CLOSED_V2",
			candidateId: source.candidateId,
			installedCandidateId,
			...mainGenesis,
			generationColdReopened: false,
		});
		writeExclusive(
			join(directory, "main-genesis.installed"),
			mainInstalledBytes,
			root.uid,
		);
		syncPath(directory, true);
		maybeCrash("main-committed", config.crashAfter);
		assertFence(config.assertFence);
		installHead({
			path: spoolPath,
			kind: "spool",
			identity: genesis.identity,
			key: spoolKey,
			genesis: spoolGenesis,
			assertion: config.assertFence,
			limits,
			crashAfter: config.crashAfter,
		});
		assertSameInode(spoolPath, root.uid, spoolCreatedPin);
		const spoolInstalledBytes = canonical({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_SPOOL_GENESIS_INSTALLED_CLOSED_V2",
			candidateId: source.candidateId,
			installedCandidateId,
			...spoolGenesis,
			checkpointProtocol: "OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2",
			generationColdReopened: false,
		});
		writeExclusive(
			join(directory, "spool-genesis.installed"),
			spoolInstalledBytes,
			root.uid,
		);
		syncPath(directory, true);
		maybeCrash("spool-committed", config.crashAfter);
		const mainValidationPin = assertSameInode(
			mainPath,
			root.uid,
			mainCreatedPin,
		);
		const spoolValidationPin = assertSameInode(
			spoolPath,
			root.uid,
			spoolCreatedPin,
		);
		const mainValidation = await validateInstalledHead({
			path: mainPath,
			kind: "main",
			identity: genesis.identity,
			key: mainKey,
			genesis: mainGenesis,
			assertion: config.assertFence,
			limits,
		});
		assertPinnedStore(mainPath, root.uid, mainValidationPin);
		assertPinnedStore(spoolPath, root.uid, spoolValidationPin);
		requireSynchronousGuard(
			config.beforeSpoolValidation(Object.freeze({ mainPath, spoolPath })),
			unavailable().message,
		);
		const spoolValidation = await validateInstalledHead({
			path: spoolPath,
			kind: "spool",
			identity: genesis.identity,
			key: spoolKey,
			genesis: spoolGenesis,
			assertion: config.assertFence,
			limits,
		});
		assertPinnedStore(mainPath, root.uid, mainValidationPin);
		assertPinnedStore(spoolPath, root.uid, spoolValidationPin);
		const mainFinalPin = mainValidationPin;
		const spoolFinalPin = spoolValidationPin;
		maybeCrash("validated-before-marker", config.crashAfter);
		const hookResult = config.beforeValidatedMarker(
			Object.freeze({ mainPath, spoolPath }),
		);
		requireSynchronousGuard(hookResult, unavailable().message);
		assertPinnedStore(mainPath, root.uid, mainFinalPin);
		assertPinnedStore(spoolPath, root.uid, spoolFinalPin);
		const validatedBytes = canonical({
			version: 2,
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_INSTALLATION_VALIDATED_CLOSED_V2",
			candidateId: source.candidateId,
			installedCandidateId,
			predecessorPackageId: source.predecessorPackageId,
			candidateSealSha256: source.sealedSha256,
			genesisBindingSha256: genesis.bindingSha256,
			installationId: genesis.identity.installationId,
			mainStoreId: genesis.identity.mainStoreId,
			spoolStoreId: genesis.identity.spoolStoreId,
			generationId: genesis.identity.generationId,
			epochId: genesis.identity.epochId,
			policyVersion: genesis.identity.policyVersion,
			stagingId: source.lineage.stagingId,
			stagingSealedSha256: source.lineage.stagingSealedSha256,
			archiveId: source.lineage.archiveId,
			workspaceId: source.lineage.workspaceId,
			mainDevice: mainFinalPin.device,
			mainInode: mainFinalPin.inode,
			mainSize: mainFinalPin.size,
			mainSha256: mainFinalPin.sha256,
			spoolDevice: spoolFinalPin.device,
			spoolInode: spoolFinalPin.inode,
			spoolSize: spoolFinalPin.size,
			spoolSha256: spoolFinalPin.sha256,
			mainJournalVerified: true,
			spoolJournalVerified: true,
			generationGenesesInstalled: true,
			generationPackageBound: false,
			generationColdReopened: false,
			finalSealProduced: false,
		});
		const pendingPath = join(
			directory,
			"genesis-installation.validation-pending",
		);
		const validatedPath = join(directory, "genesis-installation.validated");
		writeExclusive(pendingPath, validatedBytes, root.uid);
		syncPath(directory, true);
		const pendingMarkerPin = pinMarker(pendingPath, root.uid, validatedBytes);
		maybeCrash("validated-pending-synced", config.crashAfter);
		assertPinnedStore(mainPath, root.uid, mainFinalPin);
		assertPinnedStore(spoolPath, root.uid, spoolFinalPin);
		requireSynchronousGuard(
			config.beforeValidatedRename(
				Object.freeze({ pendingPath, validatedPath }),
			),
			unavailable().message,
		);
		assertPinnedMarker(pendingPath, root.uid, validatedBytes, pendingMarkerPin);
		renameSync(pendingPath, validatedPath);
		maybeCrash("validated-renamed-before-directory-fsync", config.crashAfter);
		syncPath(directory, true);
		requireSynchronousGuard(
			config.afterValidatedFsync(Object.freeze({ validatedPath })),
			unavailable().message,
		);
		assertPinnedMarker(
			validatedPath,
			root.uid,
			validatedBytes,
			pendingMarkerPin,
		);
		assertPinnedStore(mainPath, root.uid, mainFinalPin);
		assertPinnedStore(spoolPath, root.uid, spoolFinalPin);
		assertStorePath(mainPath, directory, root.uid);
		assertStorePath(spoolPath, directory, root.uid);
		const artifactInputs = Object.freeze({
			started: Object.freeze({
				path: join(directory, "genesis-installation.started"),
				bytes: started,
			}),
			mainInstalled: Object.freeze({
				path: join(directory, "main-genesis.installed"),
				bytes: mainInstalledBytes,
			}),
			spoolInstalled: Object.freeze({
				path: join(directory, "spool-genesis.installed"),
				bytes: spoolInstalledBytes,
			}),
			validated: Object.freeze({ path: validatedPath, bytes: validatedBytes }),
			dirty: Object.freeze({
				path: join(directory, "generation-installation.dirty"),
				bytes: closedMarkerBytes.dirty,
			}),
			cold: Object.freeze({
				path: join(directory, "cold-reopen.required"),
				bytes: closedMarkerBytes.cold,
			}),
			reconciliation: Object.freeze({
				path: join(directory, "reconciliation.required"),
				bytes: closedMarkerBytes.reconciliation,
			}),
			authority: Object.freeze({
				path: join(directory, "authority-finalization.required"),
				bytes: closedMarkerBytes.authority,
			}),
		});
		const artifacts = Object.freeze(
			Object.fromEntries(
				Object.entries(artifactInputs).map(([name, artifact]) => [
					name,
					Object.freeze({
						path: artifact.path,
						bytes: Buffer.from(artifact.bytes),
						pin: pinMarker(artifact.path, root.uid, artifact.bytes),
					}),
				]),
			),
		);
		const artifactHash = (name) => artifacts[name].pin.sha256;
		const phaseSealBytes = canonical({
			version: 2,
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_VALIDATED_PHASE_SEALED_CLOSED_V2",
			candidateId: source.candidateId,
			installedCandidateId,
			predecessorPackageId: source.predecessorPackageId,
			candidateSealSha256: source.sealedSha256,
			genesisBindingSha256: genesis.bindingSha256,
			installationId: genesis.identity.installationId,
			mainStoreId: genesis.identity.mainStoreId,
			spoolStoreId: genesis.identity.spoolStoreId,
			generationId: genesis.identity.generationId,
			epochId: genesis.identity.epochId,
			policyVersion: genesis.identity.policyVersion,
			stagingId: source.lineage.stagingId,
			stagingSealedSha256: source.lineage.stagingSealedSha256,
			archiveId: source.lineage.archiveId,
			workspaceId: source.lineage.workspaceId,
			startedSha256: artifactHash("started"),
			mainGenesisInstalledSha256: artifactHash("mainInstalled"),
			spoolGenesisInstalledSha256: artifactHash("spoolInstalled"),
			validatedSha256: artifactHash("validated"),
			mainSha256: mainFinalPin.sha256,
			spoolSha256: spoolFinalPin.sha256,
			dirtySha256: artifactHash("dirty"),
			coldReopenRequiredSha256: artifactHash("cold"),
			reconciliationRequiredSha256: artifactHash("reconciliation"),
			authorityFinalizationRequiredSha256: artifactHash("authority"),
			generationGenesesInstalled: true,
			generationPackageBound: false,
			generationColdReopened: false,
			finalSealProduced: false,
		});
		const phaseSealPath = join(
			directory,
			"generation-genesis.validated.sealed",
		);
		writePhaseSeal(phaseSealPath, phaseSealBytes, root.uid, config.crashAfter);
		syncPath(directory, true);
		const phaseSealPin = pinMarker(phaseSealPath, root.uid, phaseSealBytes);
		for (const artifact of Object.values(artifacts))
			assertPinnedMarker(artifact.path, root.uid, artifact.bytes, artifact.pin);
		assertPinnedStore(mainPath, root.uid, mainFinalPin);
		assertPinnedStore(spoolPath, root.uid, spoolFinalPin);
		const phaseSealSha256 = phaseSealPin.sha256;
		const referenceValue = Object.freeze({
			version: 2,
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_PHASE_REFERENCE_CLOSED_V2",
			installedCandidateId,
			phaseSealSha256,
		});
		const referenceBytes = canonical(
			Object.fromEntries(
				phaseReferenceFields.map((field) => [field, referenceValue[field]]),
			),
		);
		const publicResult = Object.freeze({
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_VALIDATED_PHASE_CLOSED_V2",
			candidateId: source.candidateId,
			installedCandidateId,
			predecessorPackageId: source.predecessorPackageId,
			genesisBindingSha256: genesis.bindingSha256,
			phaseSealSha256,
			validatedSha256: artifactHash("validated"),
			mainGenesis: Object.freeze({ ...mainGenesis }),
			spoolGenesis: Object.freeze({ ...spoolGenesis }),
			mainJournalVerified: mainValidation.journalVerified,
			spoolJournalVerified: spoolValidation.journalVerified,
			spoolCheckpointProtocol: spoolValidation.checkpointProtocol,
			generationGenesesInstalled: true,
			generationPackageBound: false,
			generationColdReopened: false,
			finalSealProduced: false,
			stagingPackageBound: false,
			...falseGates,
		});
		const phaseState = Object.freeze({
			directory,
			uid: root.uid,
			mainPath,
			spoolPath,
			mainPin: mainFinalPin,
			spoolPin: spoolFinalPin,
			artifacts,
			phaseSeal: Object.freeze({
				path: phaseSealPath,
				bytes: Buffer.from(phaseSealBytes),
				pin: phaseSealPin,
			}),
			phaseSealSha256,
			referenceBytes,
			publicResult,
		});
		assertPhaseState(phaseState);
		const phaseCapability = Object.freeze(Object.create(null));
		phaseCapabilities.set(phaseCapability, phaseState);
		return phaseCapability;
	} catch {
		throw unavailable();
	} finally {
		if (mainKey) fillBytes.call(mainKey, 0);
		if (spoolKey) fillBytes.call(spoolKey, 0);
		source?.mainBytes.fill(0);
		source?.spoolBytes.fill(0);
	}
}

export function claimOperationalRecoveryGenerationGenesisPhaseV2Fixture(
	capability,
) {
	fixtureEnvironment();
	const state = phaseCapabilities.get(capability);
	if (!state) throw unavailable();
	phaseCapabilities.delete(capability);
	assertPhaseState(state);
	const session = Object.freeze(Object.create(null));
	phaseSessions.set(session, state);
	return session;
}

export function inspectOperationalRecoveryGenerationGenesisPhaseV2Fixture(
	session,
) {
	fixtureEnvironment();
	const state = phaseSessions.get(session);
	if (!state) throw unavailable();
	phaseSessions.delete(session);
	assertPhaseState(state);
	return publicPhaseResult(state);
}
