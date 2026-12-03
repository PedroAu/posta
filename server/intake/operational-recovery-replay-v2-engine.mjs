// Causal replay workspace V2. It originates only from a sealed historical
// archive capability and never opens an operational gate.
import { createHash } from "node:crypto";
import {
	accessSync,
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
	writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import { capturePlainData } from "../plain-data.mjs";
import {
	assertOperationalRecoveryHistoricalArchiveReplaySource,
	claimOperationalRecoveryHistoricalArchive,
	claimOperationalRecoveryHistoricalArchiveForReplay,
	closeOperationalRecoveryHistoricalArchiveReplaySource,
	loadOperationalRecoveryHistoricalArchive,
	openOperationalRecoveryHistoricalArchiveForReplay,
	sealOperationalRecoveryHistoricalArchiveReplayCopy,
} from "./operational-recovery-archive-engine.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unit = "posta-coordinator-recovery-replay-v2-only.service";
const stagingUnit = "posta-coordinator-recovery-staging-v2-materialize.service";
const fixed = Object.freeze({
	workspaceRoot: "/var/lib/posta-recovery/workspaces-v2",
	credentialDirectory: `/run/credentials/${stagingUnit}`,
});
const names = Object.freeze({
	referenceCredential: "posta-recovery-replay-handoff-ref",
	main: "main.sqlite",
	spool: "spool.sqlite",
	dirty: "generation.dirty",
	inventory: "inventory-manifest.json",
	archiveReference: "archive-reference.json",
	required: "reconciliation.required",
	claim: "replay.claimed",
	report: "replay-report.json",
	handoff: "replay-handoff.json",
	finalized: "replay.finalized",
});
const baseEntries = Object.freeze(
	[
		names.main,
		names.spool,
		names.dirty,
		names.inventory,
		names.archiveReference,
		names.required,
		names.claim,
	].sort(),
);
const claimFields = Object.freeze([
	"version",
	"protocol",
	"workspaceId",
	"archiveId",
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
	"archiveHandoffSha256",
	"archiveManifestSha256",
	"archiveSealedSha256",
	"inventoryManifestSha256",
	"sourceMainSha256",
	"sourceSpoolSha256",
	"dirtySha256",
	"mainCopyDevice",
	"mainCopyInode",
	"mainCopySize",
	"spoolCopyDevice",
	"spoolCopyInode",
	"spoolCopySize",
]);
const handoffFields = Object.freeze([
	"version",
	"protocol",
	"workspaceId",
	"archiveId",
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
	"archiveHandoffSha256",
	"archiveManifestSha256",
	"archiveSealedSha256",
	"claimSha256",
	"inventoryManifestSha256",
	"sourceMainSha256",
	"sourceSpoolSha256",
	"dirtySha256",
	"replayReportSha256",
	"replayedMainSha256",
	"replayedSpoolSha256",
	"phase",
]);
const referenceFields = Object.freeze([
	"version",
	"protocol",
	"workspaceId",
	"archiveId",
	"archiveHandoffSha256",
	"handoffSha256",
]);
const finalizedFields = Object.freeze([
	"version",
	"protocol",
	"workspaceId",
	"claimSha256",
	"replayReportSha256",
	"handoffSha256",
]);
const reportBaseFields = Object.freeze([
	"version",
	"phase",
	"installationId",
	"tenantId",
	"generationId",
	"policyVersion",
	"startedAt",
	"finishedAt",
	"batchLimit",
	"examined",
	"applied",
	"alreadyApplied",
	"quarantined",
	"deferred",
	"reconciliationRequired",
	"clean",
	"authorityCurrent",
	"authorityHeadVerified",
	"physicalTableBound",
	"externalOutcomeConfirmed",
	"admission",
	"ack",
	"deletePermitted",
	"send",
	"productionReady",
]);
const closedGates = Object.freeze([
	"clean",
	"authorityCurrent",
	"authorityHeadVerified",
	"physicalTableBound",
	"externalOutcomeConfirmed",
	"admission",
	"ack",
	"deletePermitted",
	"send",
	"productionReady",
]);
const blockers = new Set([
	"CONFLICT_PRESENT",
	"QUARANTINE_PRESENT",
	"STOP_REQUESTED",
	"REPLAY_QUARANTINED",
	"ARCHIVED_TRUST_UNAVAILABLE",
	"PROVIDER_MAPPING_UNAVAILABLE",
	"REPLAY_UNCERTAIN",
	"BATCH_LIMIT_REACHED",
	"PREFLIGHT_OR_REPLAY_UNAVAILABLE_OR_UNCERTAIN",
]);
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const workspaceIdPattern = /^recovery-v2-[A-Za-z0-9_-]{6,64}$/;
const digest = /^[a-f0-9]{64}$/;
const unavailable = () =>
	new Error("operational recovery replay v2 unavailable");
const requiredBytes = Buffer.from(
	"POSTA_RECOVERY_RECONCILIATION_REQUIRED_V2\n",
);
const ownedBy = (expected, actual) =>
	Array.isArray(expected) ? expected.includes(actual) : expected === actual;
const workspaces = new WeakMap();
const reports = new WeakMap();
const stagingCapabilities = new WeakMap();
const stagingSessions = new WeakMap();
const physicalStagingSources = new WeakMap();
const stableFields = Object.freeze([
	"dev",
	"ino",
	"uid",
	"gid",
	"mode",
	"nlink",
	"size",
	"mtimeMs",
	"ctimeMs",
]);
const pinnedFields = Object.freeze([
	"dev",
	"ino",
	"uid",
	"gid",
	"mode",
	"nlink",
]);
const gates = Object.freeze({
	preReplayCopyIdentityVerified: false,
	historicalArtifactBindingVerified: false,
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
	productionReady: false,
});

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sameStat = (left, right) =>
	stableFields.every((field) => left[field] === right[field]);
const samePinned = (left, right) =>
	pinnedFields.every((field) => left[field] === right[field]);
const sameDirectoryIdentity = (left, right) =>
	["dev", "ino", "uid", "gid", "mode"].every(
		(field) => left[field] === right[field],
	);

function capture(value, fields) {
	try {
		const result = capturePlainData(value, fields);
		if (Object.keys(result).length !== fields.length) throw unavailable();
		return result;
	} catch {
		throw unavailable();
	}
}

function canonicalBytes(value, fields) {
	return Buffer.from(
		`${JSON.stringify(Object.fromEntries(fields.map((field) => [field, value[field]])))}\n`,
		"utf8",
	);
}

function parseCanonical(bytes, fields, limit = 65_536) {
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes: limit, maxDepth: 16 });
	} catch {
		throw unavailable();
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== fields.length ||
		fields.some((field) => !Object.hasOwn(value, field)) ||
		!canonicalBytes(value, fields).equals(bytes)
	)
		throw unavailable();
	return Object.freeze(value);
}

function inspectReference(bytes) {
	const value = parseCanonical(bytes, referenceFields, 4096);
	if (
		value.version !== 2 ||
		value.protocol !== "OPERATIONAL_RECOVERY_REPLAY_REFERENCE_CLOSED_V2" ||
		!workspaceIdPattern.test(value.workspaceId ?? "") ||
		!/^archive-[A-Za-z0-9_-]{6,64}$/.test(value.archiveId ?? "") ||
		!digest.test(value.archiveHandoffSha256 ?? "") ||
		!digest.test(value.handoffSha256 ?? "")
	)
		throw unavailable();
	return value;
}

function inspectClaim(bytes) {
	const value = parseCanonical(bytes, claimFields);
	if (
		value.version !== 2 ||
		value.protocol !== "OPERATIONAL_RECOVERY_REPLAY_CLAIMED_CLOSED_V2" ||
		!workspaceIdPattern.test(value.workspaceId ?? "") ||
		!/^archive-[A-Za-z0-9_-]{6,64}$/.test(value.archiveId ?? "") ||
		![
			"installationId",
			"storeId",
			"generationId",
			"epochId",
			"policyVersion",
		].every((field) => id.test(value[field] ?? "")) ||
		![
			"archiveHandoffSha256",
			"archiveManifestSha256",
			"archiveSealedSha256",
			"inventoryManifestSha256",
			"sourceMainSha256",
			"sourceSpoolSha256",
			"dirtySha256",
		].every((field) => digest.test(value[field] ?? "")) ||
		![
			"mainCopyDevice",
			"mainCopyInode",
			"mainCopySize",
			"spoolCopyDevice",
			"spoolCopyInode",
			"spoolCopySize",
		].every((field) => /^(?:0|[1-9][0-9]{0,19})$/.test(value[field] ?? ""))
	)
		throw unavailable();
	return value;
}

function inspectHandoff(bytes) {
	const value = parseCanonical(bytes, handoffFields);
	if (
		value.version !== 2 ||
		value.protocol !== "OPERATIONAL_RECOVERY_REPLAY_HANDOFF_CLOSED_V2" ||
		value.phase !== "COPY_REPLAYED_CLOSED" ||
		!workspaceIdPattern.test(value.workspaceId ?? "") ||
		!/^archive-[A-Za-z0-9_-]{6,64}$/.test(value.archiveId ?? "") ||
		![
			"installationId",
			"storeId",
			"generationId",
			"epochId",
			"policyVersion",
		].every((field) => id.test(value[field] ?? "")) ||
		![
			"archiveHandoffSha256",
			"archiveManifestSha256",
			"archiveSealedSha256",
			"claimSha256",
			"inventoryManifestSha256",
			"sourceMainSha256",
			"sourceSpoolSha256",
			"dirtySha256",
			"replayReportSha256",
			"replayedMainSha256",
			"replayedSpoolSha256",
		].every((field) => digest.test(value[field] ?? ""))
	)
		throw unavailable();
	return value;
}

function inspectFinalized(bytes) {
	const value = parseCanonical(bytes, finalizedFields, 4096);
	if (
		value.version !== 2 ||
		value.protocol !== "OPERATIONAL_RECOVERY_REPLAY_FINALIZED_CLOSED_V2" ||
		!workspaceIdPattern.test(value.workspaceId ?? "") ||
		!["claimSha256", "replayReportSha256", "handoffSha256"].every((field) =>
			digest.test(value[field] ?? ""),
		)
	)
		throw unavailable();
	return value;
}

function assertDirectory(path, owner) {
	try {
		const stat = lstatSync(path);
		if (
			realpathSync(path) !== path ||
			!stat.isDirectory() ||
			!ownedBy(owner, stat.uid) ||
			(stat.mode & 0o777) !== 0o700
		)
			throw unavailable();
		return stat;
	} catch {
		throw unavailable();
	}
}

function writeExclusive(path, bytes, owner, mode) {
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
		while (offset < bytes.length) {
			const count = writeSync(fd, bytes, offset, bytes.length - offset, null);
			if (!count) throw unavailable();
			offset += count;
		}
		fsyncSync(fd);
		const stat = fstatSync(fd);
		if (
			!stat.isFile() ||
			stat.uid !== owner ||
			stat.nlink !== 1 ||
			(stat.mode & 0o777) !== mode ||
			stat.size !== bytes.length
		)
			throw unavailable();
		return stat;
	} catch {
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function readPinned(path, limit, owner, mode) {
	let fd;
	try {
		if (realpathSync(path) !== path) throw unavailable();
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
			!ownedBy(owner, before.uid) ||
			before.nlink !== 1 ||
			(before.mode & 0o777) !== mode ||
			before.size < 1 ||
			before.size > limit
		)
			throw unavailable();
		const bytes = Buffer.allocUnsafe(before.size);
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, null);
			if (!count) throw unavailable();
			offset += count;
		}
		const after = fstatSync(fd);
		const current = lstatSync(path);
		if (!sameStat(before, after) || !sameStat(before, current))
			throw unavailable();
		return Object.freeze({ bytes, stat: before, sha256: sha256(bytes) });
	} catch {
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function syncDirectory(path) {
	let fd;
	try {
		fd = openSync(
			path,
			constants.O_RDONLY |
				constants.O_DIRECTORY |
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

function noSidecars(state) {
	for (const entry of [state.entries.main, state.entries.spool]) {
		for (const suffix of ["-wal", "-shm", "-journal"]) {
			try {
				lstatSync(`${entry.path}${suffix}`);
				throw unavailable();
			} catch (error) {
				if (error?.code !== "ENOENT") throw unavailable();
			}
		}
	}
}

function expectedEntries(state) {
	const entries = [...baseEntries];
	if (state.finalized) entries.push(names.report);
	if (state.handoffEntry) entries.push(names.handoff);
	if (state.finalizedEntry) entries.push(names.finalized);
	return entries.sort();
}

function assertEntry(entry, limit, owner, mode, fullStat = true) {
	const current = readPinned(entry.path, limit, owner, mode);
	try {
		if (
			(fullStat
				? !sameStat(current.stat, entry.stat)
				: !samePinned(current.stat, entry.stat)) ||
			(entry.sha256 && current.sha256 !== entry.sha256)
		)
			throw unavailable();
		return current;
	} catch {
		current.bytes.fill(0);
		throw unavailable();
	}
}

function assertWorkspace(state) {
	try {
		assertOperationalRecoveryHistoricalArchiveReplaySource(state.archiveSource);
		if (
			!sameDirectoryIdentity(state.rootStat, lstatSync(state.workspaceRoot)) ||
			!sameStat(state.directoryStat, lstatSync(state.directory)) ||
			readdirSync(state.directory).sort().join("\0") !==
				expectedEntries(state).join("\0")
		)
			throw unavailable();
		for (const [key, limit, mode] of [
			["main", 536_870_912, 0o600],
			["spool", 536_870_912, 0o600],
			["dirty", 4096, 0o400],
			["inventory", 65_536, 0o400],
			["archiveReference", 4096, 0o400],
			["required", 4096, 0o400],
			["claim", 65_536, 0o400],
		]) {
			const current = assertEntry(state.entries[key], limit, state.owner, mode);
			current.bytes.fill(0);
		}
		for (const [entry, limit] of [
			[state.reportEntry, 65_536],
			[state.handoffEntry, 65_536],
		].filter(([entry]) => entry)) {
			const current = assertEntry(entry, limit, state.owner, 0o400);
			current.bytes.fill(0);
		}
		noSidecars(state);
	} catch {
		throw unavailable();
	}
}

function validateSource(source) {
	if (
		!source.identity ||
		![
			"archiveId",
			"installationId",
			"storeId",
			"generationId",
			"epochId",
			"policyVersion",
		].every((field) => {
			const value = source.identity[field];
			return (
				typeof value === "string" &&
				(field === "archiveId"
					? /^archive-[A-Za-z0-9_-]{6,64}$/.test(value)
					: id.test(value))
			);
		}) ||
		typeof source.identity.bindingDigest !== "string" ||
		!digest.test(source.identity.bindingDigest) ||
		!source.hashes ||
		Object.values(source.hashes).some(
			(value) => typeof value !== "string" || !digest.test(value),
		)
	)
		throw unavailable();
}

function createWorkspace(archiveSession, workspaceRoot, owner) {
	let archiveSource;
	let opened;
	let sealed = false;
	try {
		const rootBefore = assertDirectory(workspaceRoot, owner);
		archiveSource =
			claimOperationalRecoveryHistoricalArchiveForReplay(archiveSession);
		opened = openOperationalRecoveryHistoricalArchiveForReplay(archiveSource);
		validateSource(opened);
		const directory = mkdtempSync(join(workspaceRoot, "recovery-v2-"));
		chmodSync(directory, 0o700);
		const workspaceId = basename(directory);
		if (!workspaceIdPattern.test(workspaceId)) throw unavailable();
		const entries = Object.create(null);
		for (const [key, name, mode, sourceKey] of [
			["main", names.main, 0o600, "main"],
			["spool", names.spool, 0o600, "spool"],
			["dirty", names.dirty, 0o400, "dirty"],
			["inventory", names.inventory, 0o400, "inventory"],
			["archiveReference", names.archiveReference, 0o400, "reference"],
		]) {
			const bytes = opened.bytes[sourceKey];
			const path = join(directory, name);
			entries[key] = Object.freeze({
				path,
				stat: writeExclusive(path, bytes, owner, mode),
				sha256: sha256(bytes),
			});
		}
		const requiredPath = join(directory, names.required);
		entries.required = Object.freeze({
			path: requiredPath,
			stat: writeExclusive(requiredPath, requiredBytes, owner, 0o400),
			sha256: sha256(requiredBytes),
		});
		const inodeKeys = Object.values(entries).map(
			(entry) => `${entry.stat.dev}:${entry.stat.ino}`,
		);
		if (new Set(inodeKeys).size !== inodeKeys.length) throw unavailable();
		for (const [key, expected] of [
			["main", opened.hashes.mainSha256],
			["spool", opened.hashes.spoolSha256],
			["dirty", opened.hashes.dirtySha256],
			["inventory", opened.hashes.inventoryManifestSha256],
		])
			if (entries[key].sha256 !== expected) throw unavailable();
		const claim = Object.freeze({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_REPLAY_CLAIMED_CLOSED_V2",
			workspaceId,
			archiveId: opened.identity.archiveId,
			installationId: opened.identity.installationId,
			storeId: opened.identity.storeId,
			generationId: opened.identity.generationId,
			epochId: opened.identity.epochId,
			policyVersion: opened.identity.policyVersion,
			archiveHandoffSha256: opened.hashes.archiveHandoffSha256,
			archiveManifestSha256: opened.hashes.archiveManifestSha256,
			archiveSealedSha256: opened.hashes.archiveSealedSha256,
			inventoryManifestSha256: opened.hashes.inventoryManifestSha256,
			sourceMainSha256: opened.hashes.mainSha256,
			sourceSpoolSha256: opened.hashes.spoolSha256,
			dirtySha256: opened.hashes.dirtySha256,
			mainCopyDevice: String(entries.main.stat.dev),
			mainCopyInode: String(entries.main.stat.ino),
			mainCopySize: String(entries.main.stat.size),
			spoolCopyDevice: String(entries.spool.stat.dev),
			spoolCopyInode: String(entries.spool.stat.ino),
			spoolCopySize: String(entries.spool.stat.size),
		});
		const claimBytes = canonicalBytes(claim, claimFields);
		inspectClaim(claimBytes);
		syncDirectory(directory);
		sealOperationalRecoveryHistoricalArchiveReplayCopy(archiveSource);
		sealed = true;
		const claimPath = join(directory, names.claim);
		entries.claim = Object.freeze({
			path: claimPath,
			stat: writeExclusive(claimPath, claimBytes, owner, 0o400),
			sha256: sha256(claimBytes),
		});
		syncDirectory(directory);
		syncDirectory(workspaceRoot);
		assertOperationalRecoveryHistoricalArchiveReplaySource(archiveSource);
		const rootStat = lstatSync(workspaceRoot);
		if (!sameDirectoryIdentity(rootBefore, rootStat)) throw unavailable();
		const state = {
			owner,
			workspaceRoot,
			rootStat,
			directory,
			directoryStat: lstatSync(directory),
			workspaceId,
			archiveSource,
			identity: opened.identity,
			hashes: opened.hashes,
			claim,
			entries: Object.freeze(entries),
			opened: false,
			finalized: false,
			mainPinned: undefined,
			spoolPinned: undefined,
			reportEntry: undefined,
			handoffEntry: undefined,
			finalizedEntry: undefined,
		};
		const workspace = Object.freeze(Object.create(null));
		workspaces.set(workspace, state);
		assertWorkspace(state);
		return workspace;
	} catch {
		if (archiveSource)
			try {
				closeOperationalRecoveryHistoricalArchiveReplaySource(archiveSource);
			} catch {}
		throw unavailable();
	} finally {
		if (opened && !sealed)
			for (const bytes of Object.values(opened.bytes)) bytes.fill(0);
	}
}

function ownerIdentity() {
	const owner = process.geteuid?.() ?? process.getuid?.();
	if (!Number.isSafeInteger(owner) || owner <= 0) throw unavailable();
	return owner;
}

export function prepareOperationalRecoveryReplayV2Fixture(input) {
	try {
		if (
			process.env.NODE_ENV !== "test" ||
			process.env.POSTA_TEST_SLICE !== "1" ||
			process.env.AWS_LAMBDA_FUNCTION_NAME
		)
			throw unavailable();
		const config = capture(input, ["archiveSession", "workspaceRoot"]);
		if (
			typeof config.workspaceRoot !== "string" ||
			!config.workspaceRoot.startsWith("/")
		)
			throw unavailable();
		return createWorkspace(
			config.archiveSession,
			config.workspaceRoot,
			ownerIdentity(),
		);
	} catch {
		throw unavailable();
	}
}

export function prepareOperationalRecoveryReplayV2(archiveSession) {
	try {
		if (
			process.platform !== "linux" ||
			process.env.NODE_ENV !== "production" ||
			process.env.AWS_LAMBDA_FUNCTION_NAME ||
			process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
			!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
			process.argv.length !== 2
		)
			throw unavailable();
		return createWorkspace(
			archiveSession,
			fixed.workspaceRoot,
			ownerIdentity(),
		);
	} catch {
		throw unavailable();
	}
}

export function isOperationalRecoveryReplayV2Workspace(workspace) {
	return workspaces.has(workspace);
}

export function openOperationalRecoveryReplayV2Copies(workspace) {
	const state = workspaces.get(workspace);
	if (!state || state.opened || state.finalized) throw unavailable();
	try {
		assertWorkspace(state);
		state.mainPinned = lstatSync(state.entries.main.path);
		state.spoolPinned = lstatSync(state.entries.spool.path);
		state.opened = true;
		return Object.freeze({
			mainPath: state.entries.main.path,
			spoolPath: state.entries.spool.path,
			identity: Object.freeze({
				installationId: state.identity.installationId,
				storeId: state.identity.storeId,
				generationId: state.identity.generationId,
				epochId: state.identity.epochId,
				policyVersion: state.identity.policyVersion,
				bindingDigest: state.identity.bindingDigest,
			}),
			inventoryManifestSha256: state.hashes.inventoryManifestSha256,
			sourceHashes: Object.freeze({
				main: state.hashes.mainSha256,
				spool: state.hashes.spoolSha256,
				dirty: state.hashes.dirtySha256,
			}),
		});
	} catch {
		throw unavailable();
	}
}

export function assertOperationalRecoveryReplayV2CopiesPinned(workspace) {
	const state = workspaces.get(workspace);
	if (!state || !state.opened || state.finalized) throw unavailable();
	try {
		assertOperationalRecoveryHistoricalArchiveReplaySource(state.archiveSource);
		noSidecars(state);
		if (
			!samePinned(lstatSync(state.entries.main.path), state.mainPinned) ||
			!samePinned(lstatSync(state.entries.spool.path), state.spoolPinned)
		)
			throw unavailable();
		const claim = assertEntry(state.entries.claim, 65_536, state.owner, 0o400);
		claim.bytes.fill(0);
		return true;
	} catch {
		throw unavailable();
	}
}

function captureReport(value) {
	let report;
	try {
		report = capture(value, reportBaseFields);
	} catch {
		report = capture(value, [...reportBaseFields, "blocker"]);
	}
	if (
		report.version !== 1 ||
		!["COPY_REPLAYED_CLOSED", "COPY_REPLAY_BLOCKED"].includes(report.phase) ||
		typeof report.installationId !== "string" ||
		!id.test(report.installationId) ||
		!(
			report.tenantId === null ||
			(typeof report.tenantId === "string" && id.test(report.tenantId))
		) ||
		typeof report.generationId !== "string" ||
		!id.test(report.generationId) ||
		typeof report.policyVersion !== "string" ||
		!id.test(report.policyVersion) ||
		typeof report.startedAt !== "string" ||
		typeof report.finishedAt !== "string" ||
		!Number.isFinite(Date.parse(report.startedAt)) ||
		!Number.isFinite(Date.parse(report.finishedAt)) ||
		report.batchLimit !== 100 ||
		!["examined", "applied", "alreadyApplied", "quarantined", "deferred"].every(
			(field) =>
				Number.isSafeInteger(report[field]) &&
				report[field] >= 0 &&
				report[field] <= report.batchLimit,
		) ||
		report.examined > report.batchLimit ||
		report.reconciliationRequired !== true ||
		closedGates.some((field) => report[field] !== false)
	)
		throw unavailable();
	if (
		report.phase === "COPY_REPLAYED_CLOSED" &&
		(report.quarantined !== 0 ||
			report.deferred !== 0 ||
			report.examined !== report.applied + report.alreadyApplied)
	)
		throw unavailable();
	if (report.phase === "COPY_REPLAY_BLOCKED" && !blockers.has(report.blocker))
		throw unavailable();
	return Object.freeze(report);
}

export function sealOperationalRecoveryReplayV2Report(workspace, report) {
	const state = workspaces.get(workspace);
	if (!state || !state.opened || state.finalized) throw unavailable();
	const captured = captureReport(report);
	if (
		captured.installationId !== state.identity.installationId ||
		captured.generationId !== state.identity.generationId ||
		captured.policyVersion !== state.identity.policyVersion
	)
		throw unavailable();
	const capability = Object.freeze(Object.create(null));
	reports.set(capability, { workspace, report: captured, used: false });
	return capability;
}

export function finalizeOperationalRecoveryReplayV2(
	workspace,
	reportCapability,
) {
	const state = workspaces.get(workspace);
	const sealed = reports.get(reportCapability);
	if (
		!state ||
		!state.opened ||
		state.finalized ||
		!sealed ||
		sealed.used ||
		sealed.workspace !== workspace
	)
		throw unavailable();
	sealed.used = true;
	reports.delete(reportCapability);
	try {
		assertOperationalRecoveryReplayV2CopiesPinned(workspace);
		const main = readPinned(
			state.entries.main.path,
			536_870_912,
			state.owner,
			0o600,
		);
		const spool = readPinned(
			state.entries.spool.path,
			536_870_912,
			state.owner,
			0o600,
		);
		let copies;
		try {
			if (
				!samePinned(main.stat, state.mainPinned) ||
				!samePinned(spool.stat, state.spoolPinned)
			)
				throw unavailable();
			copies = Object.freeze({
				mainSha256: main.sha256,
				spoolSha256: spool.sha256,
				dirtySha256: state.hashes.dirtySha256,
				mainSize: main.stat.size,
				spoolSize: spool.stat.size,
			});
		} finally {
			main.bytes.fill(0);
			spool.bytes.fill(0);
		}
		const reportBytes = Buffer.from(
			`${JSON.stringify({ ...sealed.report, copies })}\n`,
			"utf8",
		);
		parseStrictJson(reportBytes, { maxBytes: 65_536, maxDepth: 32 });
		const reportPath = join(state.directory, names.report);
		state.reportEntry = Object.freeze({
			path: reportPath,
			stat: writeExclusive(reportPath, reportBytes, state.owner, 0o400),
			sha256: sha256(reportBytes),
		});
		syncDirectory(state.directory);
		let handoff;
		let capability;
		if (sealed.report.phase === "COPY_REPLAYED_CLOSED") {
			handoff = Object.freeze({
				version: 2,
				protocol: "OPERATIONAL_RECOVERY_REPLAY_HANDOFF_CLOSED_V2",
				workspaceId: state.workspaceId,
				archiveId: state.identity.archiveId,
				installationId: state.identity.installationId,
				storeId: state.identity.storeId,
				generationId: state.identity.generationId,
				epochId: state.identity.epochId,
				policyVersion: state.identity.policyVersion,
				archiveHandoffSha256: state.hashes.archiveHandoffSha256,
				archiveManifestSha256: state.hashes.archiveManifestSha256,
				archiveSealedSha256: state.hashes.archiveSealedSha256,
				claimSha256: state.entries.claim.sha256,
				inventoryManifestSha256: state.hashes.inventoryManifestSha256,
				sourceMainSha256: state.hashes.mainSha256,
				sourceSpoolSha256: state.hashes.spoolSha256,
				dirtySha256: state.hashes.dirtySha256,
				replayReportSha256: state.reportEntry.sha256,
				replayedMainSha256: copies.mainSha256,
				replayedSpoolSha256: copies.spoolSha256,
				phase: sealed.report.phase,
			});
			const handoffBytes = canonicalBytes(handoff, handoffFields);
			inspectHandoff(handoffBytes);
			const handoffPath = join(state.directory, names.handoff);
			state.handoffEntry = Object.freeze({
				path: handoffPath,
				stat: writeExclusive(handoffPath, handoffBytes, state.owner, 0o400),
				sha256: sha256(handoffBytes),
				value: handoff,
			});
			syncDirectory(state.directory);
			const finalized = Object.freeze({
				version: 2,
				protocol: "OPERATIONAL_RECOVERY_REPLAY_FINALIZED_CLOSED_V2",
				workspaceId: state.workspaceId,
				claimSha256: state.entries.claim.sha256,
				replayReportSha256: state.reportEntry.sha256,
				handoffSha256: state.handoffEntry.sha256,
			});
			const finalizedBytes = canonicalBytes(finalized, finalizedFields);
			inspectFinalized(finalizedBytes);
			const finalizedPath = join(state.directory, names.finalized);
			state.finalizedEntry = Object.freeze({
				path: finalizedPath,
				stat: writeExclusive(finalizedPath, finalizedBytes, state.owner, 0o400),
				sha256: sha256(finalizedBytes),
				value: finalized,
			});
			capability = Object.freeze(Object.create(null));
		}
		syncDirectory(state.directory);
		syncDirectory(state.workspaceRoot);
		assertOperationalRecoveryHistoricalArchiveReplaySource(state.archiveSource);
		state.finalized = true;
		state.directoryStat = lstatSync(state.directory);
		if (capability)
			stagingCapabilities.set(capability, {
				state,
				copies,
				used: false,
			});
		closeOperationalRecoveryHistoricalArchiveReplaySource(state.archiveSource);
		const referenceBytes = state.handoffEntry
			? canonicalBytes(
					Object.freeze({
						version: 2,
						protocol: "OPERATIONAL_RECOVERY_REPLAY_REFERENCE_CLOSED_V2",
						workspaceId: state.workspaceId,
						archiveId: state.identity.archiveId,
						archiveHandoffSha256: state.hashes.archiveHandoffSha256,
						handoffSha256: state.handoffEntry.sha256,
					}),
					referenceFields,
				)
			: undefined;
		if (referenceBytes) inspectReference(referenceBytes);
		return Object.freeze({
			...copies,
			reportSha256: state.reportEntry.sha256,
			...(capability
				? {
						handoverCapability: capability,
						handoffSha256: state.handoffEntry.sha256,
						finalizedSha256: state.finalizedEntry.sha256,
						referenceBytes,
					}
				: {}),
		});
	} catch {
		try {
			closeOperationalRecoveryHistoricalArchiveReplaySource(
				state.archiveSource,
			);
		} catch {}
		throw unavailable();
	}
}

function assertFinalized(state, copies) {
	if (!state.finalized || !state.handoffEntry || !state.finalizedEntry)
		throw unavailable();
	if (
		!sameDirectoryIdentity(state.rootStat, lstatSync(state.workspaceRoot)) ||
		!sameStat(state.directoryStat, lstatSync(state.directory)) ||
		readdirSync(state.directory).sort().join("\0") !==
			[...baseEntries, names.report, names.handoff, names.finalized]
				.sort()
				.join("\0")
	)
		throw unavailable();
	for (const [entry, limit] of [
		[state.entries.dirty, 4096],
		[state.entries.inventory, 65_536],
		[state.entries.archiveReference, 4096],
		[state.entries.required, 4096],
		[state.entries.claim, 65_536],
	]) {
		const current = assertEntry(entry, limit, state.owner, 0o400);
		current.bytes.fill(0);
	}
	for (const [entry, limit, mode, expected, fullStat] of [
		[state.entries.main, 536_870_912, 0o600, copies.mainSha256, false],
		[state.entries.spool, 536_870_912, 0o600, copies.spoolSha256, false],
		[state.reportEntry, 65_536, 0o400, state.reportEntry.sha256, true],
		[state.handoffEntry, 65_536, 0o400, state.handoffEntry.sha256, true],
		[state.finalizedEntry, 4096, 0o400, state.finalizedEntry.sha256, true],
	]) {
		const current = readPinned(entry.path, limit, state.owner, mode);
		try {
			if (
				(fullStat
					? !sameStat(current.stat, entry.stat)
					: !samePinned(current.stat, entry.stat)) ||
				current.sha256 !== expected
			)
				throw unavailable();
		} finally {
			current.bytes.fill(0);
		}
	}
	noSidecars(state);
}

function sameArchiveCausality(reference, claim, handoff, opened) {
	return (
		reference.archiveId === handoff.archiveId &&
		reference.archiveId === claim.archiveId &&
		reference.archiveHandoffSha256 === handoff.archiveHandoffSha256 &&
		reference.archiveHandoffSha256 === claim.archiveHandoffSha256 &&
		reference.archiveHandoffSha256 === opened.hashes.archiveHandoffSha256 &&
		reference.handoffSha256 ===
			sha256(canonicalBytes(handoff, handoffFields)) &&
		claim.workspaceId === reference.workspaceId &&
		handoff.workspaceId === reference.workspaceId &&
		[
			"installationId",
			"storeId",
			"generationId",
			"epochId",
			"policyVersion",
		].every(
			(field) =>
				claim[field] === handoff[field] &&
				handoff[field] === opened.identity[field],
		) &&
		[
			["archiveManifestSha256", "archiveManifestSha256"],
			["archiveSealedSha256", "archiveSealedSha256"],
			["inventoryManifestSha256", "inventoryManifestSha256"],
			["sourceMainSha256", "mainSha256"],
			["sourceSpoolSha256", "spoolSha256"],
			["dirtySha256", "dirtySha256"],
		].every(
			([field, archiveField]) =>
				claim[field] === handoff[field] &&
				handoff[field] === opened.hashes[archiveField],
		)
	);
}

function loadFinalized(archiveSession, workspaceRoot, referenceInput, owner) {
	let archiveSource;
	let opened;
	try {
		const referenceBytes = Buffer.from(referenceInput);
		const reference = inspectReference(referenceBytes);
		const rootStat = assertDirectory(workspaceRoot, owner);
		const directory = join(workspaceRoot, reference.workspaceId);
		const directoryStat = assertDirectory(directory, owner);
		if (
			readdirSync(directory).sort().join("\0") !==
			[...baseEntries, names.report, names.handoff, names.finalized]
				.sort()
				.join("\0")
		)
			throw unavailable();
		const loadEntry = (name, limit, mode) => {
			const path = join(directory, name);
			return Object.freeze({ path, ...readPinned(path, limit, owner, mode) });
		};
		const entries = Object.freeze({
			main: loadEntry(names.main, 536_870_912, 0o600),
			spool: loadEntry(names.spool, 536_870_912, 0o600),
			dirty: loadEntry(names.dirty, 4096, 0o400),
			inventory: loadEntry(names.inventory, 65_536, 0o400),
			archiveReference: loadEntry(names.archiveReference, 4096, 0o400),
			required: loadEntry(names.required, 4096, 0o400),
			claim: loadEntry(names.claim, 65_536, 0o400),
			report: loadEntry(names.report, 65_536, 0o400),
			handoff: loadEntry(names.handoff, 65_536, 0o400),
			finalized: loadEntry(names.finalized, 4096, 0o400),
		});
		try {
			const inodeKeys = Object.values(entries).map(
				(entry) => `${entry.stat.dev}:${entry.stat.ino}`,
			);
			if (new Set(inodeKeys).size !== inodeKeys.length) throw unavailable();
			const claim = inspectClaim(entries.claim.bytes);
			const handoff = inspectHandoff(entries.handoff.bytes);
			const finalized = inspectFinalized(entries.finalized.bytes);
			if (
				entries.handoff.sha256 !== reference.handoffSha256 ||
				entries.claim.sha256 !== handoff.claimSha256 ||
				entries.report.sha256 !== handoff.replayReportSha256 ||
				entries.inventory.sha256 !== handoff.inventoryManifestSha256 ||
				entries.dirty.sha256 !== handoff.dirtySha256 ||
				entries.main.sha256 !== handoff.replayedMainSha256 ||
				entries.spool.sha256 !== handoff.replayedSpoolSha256 ||
				entries.required.sha256 !== sha256(requiredBytes) ||
				finalized.workspaceId !== reference.workspaceId ||
				finalized.claimSha256 !== entries.claim.sha256 ||
				finalized.replayReportSha256 !== entries.report.sha256 ||
				finalized.handoffSha256 !== entries.handoff.sha256 ||
				String(entries.main.stat.dev) !== claim.mainCopyDevice ||
				String(entries.main.stat.ino) !== claim.mainCopyInode ||
				String(entries.spool.stat.dev) !== claim.spoolCopyDevice ||
				String(entries.spool.stat.ino) !== claim.spoolCopyInode
			)
				throw unavailable();
			const parsedReport = parseStrictJson(entries.report.bytes, {
				maxBytes: 65_536,
				maxDepth: 32,
			});
			if (
				!Buffer.from(`${JSON.stringify(parsedReport)}\n`).equals(
					entries.report.bytes,
				) ||
				parsedReport?.phase !== "COPY_REPLAYED_CLOSED" ||
				parsedReport?.copies?.mainSha256 !== entries.main.sha256 ||
				parsedReport?.copies?.spoolSha256 !== entries.spool.sha256 ||
				parsedReport?.copies?.dirtySha256 !== entries.dirty.sha256
			)
				throw unavailable();
			archiveSource =
				claimOperationalRecoveryHistoricalArchiveForReplay(archiveSession);
			opened = openOperationalRecoveryHistoricalArchiveForReplay(archiveSource);
			validateSource(opened);
			if (
				!sameArchiveCausality(reference, claim, handoff, opened) ||
				!entries.archiveReference.bytes.equals(opened.bytes.reference)
			)
				throw unavailable();
			sealOperationalRecoveryHistoricalArchiveReplayCopy(archiveSource);
			assertOperationalRecoveryHistoricalArchiveReplaySource(archiveSource);
			const state = {
				owner,
				workspaceRoot,
				rootStat,
				directory,
				directoryStat,
				workspaceId: reference.workspaceId,
				identity: opened.identity,
				hashes: opened.hashes,
				claim,
				entries: Object.freeze({
					main: entries.main,
					spool: entries.spool,
					dirty: entries.dirty,
					inventory: entries.inventory,
					archiveReference: entries.archiveReference,
					required: entries.required,
					claim: entries.claim,
				}),
				opened: true,
				finalized: true,
				mainPinned: entries.main.stat,
				spoolPinned: entries.spool.stat,
				reportEntry: Object.freeze({
					...entries.report,
				}),
				handoffEntry: Object.freeze({
					...entries.handoff,
					value: handoff,
				}),
				finalizedEntry: Object.freeze({
					...entries.finalized,
					value: finalized,
				}),
			};
			const copies = Object.freeze({
				mainSha256: entries.main.sha256,
				spoolSha256: entries.spool.sha256,
				dirtySha256: entries.dirty.sha256,
				mainSize: entries.main.stat.size,
				spoolSize: entries.spool.stat.size,
			});
			assertFinalized(state, copies);
			const capability = Object.freeze(Object.create(null));
			stagingCapabilities.set(capability, { state, copies, used: false });
			closeOperationalRecoveryHistoricalArchiveReplaySource(archiveSource);
			archiveSource = undefined;
			return capability;
		} finally {
			for (const entry of Object.values(entries)) entry.bytes.fill(0);
			referenceBytes.fill(0);
		}
	} catch {
		throw unavailable();
	} finally {
		if (archiveSource)
			try {
				closeOperationalRecoveryHistoricalArchiveReplaySource(archiveSource);
			} catch {}
		if (opened?.bytes)
			for (const bytes of Object.values(opened.bytes)) bytes.fill(0);
	}
}

export function loadFinalizedOperationalRecoveryReplayV2Fixture(input) {
	try {
		if (
			process.env.NODE_ENV !== "test" ||
			process.env.POSTA_TEST_SLICE !== "1" ||
			process.env.AWS_LAMBDA_FUNCTION_NAME
		)
			throw unavailable();
		const config = capture(input, [
			"archiveSession",
			"workspaceRoot",
			"referenceBytes",
		]);
		if (
			typeof config.workspaceRoot !== "string" ||
			!config.workspaceRoot.startsWith("/") ||
			!Buffer.isBuffer(config.referenceBytes)
		)
			throw unavailable();
		return loadFinalized(
			config.archiveSession,
			config.workspaceRoot,
			config.referenceBytes,
			ownerIdentity(),
		);
	} catch {
		throw unavailable();
	}
}

function productionColdLoadConfig() {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.CREDENTIALS_DIRECTORY !== fixed.credentialDirectory ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 2 ||
		typeof process.geteuid !== "function" ||
		typeof process.getegid !== "function" ||
		process.getuid() !== process.geteuid() ||
		process.getgid() !== process.getegid() ||
		process.geteuid() <= 0
	)
		throw unavailable();
	const owner = process.geteuid();
	const credentialDirectory = fixed.credentialDirectory;
	try {
		const stat = lstatSync(credentialDirectory);
		if (
			realpathSync(credentialDirectory) !== credentialDirectory ||
			!stat.isDirectory() ||
			![0, owner].includes(stat.uid) ||
			(stat.mode & 0o777) !== 0o500
		)
			throw unavailable();
		accessSync(credentialDirectory, constants.R_OK | constants.X_OK);
		try {
			accessSync(credentialDirectory, constants.W_OK);
		} catch (error) {
			if (!["EACCES", "EPERM"].includes(error?.code)) throw unavailable();
			const entry = readPinned(
				join(credentialDirectory, names.referenceCredential),
				4096,
				[0, owner],
				0o400,
			);
			return Object.freeze({ owner, referenceBytes: entry.bytes });
		}
		throw unavailable();
	} catch {
		throw unavailable();
	}
}

export function loadFinalizedOperationalRecoveryReplayV2(...unexpected) {
	let config;
	try {
		if (unexpected.length !== 0) throw unavailable();
		config = productionColdLoadConfig();
		const archiveSession = claimOperationalRecoveryHistoricalArchive(
			loadOperationalRecoveryHistoricalArchive(),
		);
		return loadFinalized(
			archiveSession,
			fixed.workspaceRoot,
			config.referenceBytes,
			config.owner,
		);
	} catch {
		throw unavailable();
	} finally {
		config?.referenceBytes.fill(0);
	}
}

export function claimFinalizedOperationalRecoveryReplayV2ForStaging(
	capability,
) {
	const staging = stagingCapabilities.get(capability);
	if (!staging || staging.used) throw unavailable();
	staging.used = true;
	stagingCapabilities.delete(capability);
	try {
		assertFinalized(staging.state, staging.copies);
	} catch {
		throw unavailable();
	}
	const session = Object.freeze(Object.create(null));
	stagingSessions.set(session, staging);
	return session;
}

// Internal one-shot bridge for the physical stager V2. It releases byte
// copies, never paths or SQLite handles, and keeps the replay package pinned
// until the stager seals or closes its copy.
export function claimFinalizedOperationalRecoveryReplayV2ForPhysicalStaging(
	capability,
) {
	const staging = stagingCapabilities.get(capability);
	if (!staging || staging.used) throw unavailable();
	staging.used = true;
	stagingCapabilities.delete(capability);
	try {
		assertFinalized(staging.state, staging.copies);
	} catch {
		throw unavailable();
	}
	const source = Object.freeze(Object.create(null));
	physicalStagingSources.set(source, {
		staging,
		opened: false,
		copied: false,
		closed: false,
		buffers: undefined,
	});
	return source;
}

export function openFinalizedOperationalRecoveryReplayV2ForPhysicalStaging(
	capability,
) {
	const source = physicalStagingSources.get(capability);
	if (!source || source.opened || source.closed) throw unavailable();
	source.opened = true;
	const { state, copies } = source.staging;
	const captured = Object.create(null);
	const finalStats = Object.create(null);
	try {
		assertFinalized(state, copies);
		const take = (key, entry, limit, mode, expected, fullStat) => {
			const current = readPinned(entry.path, limit, state.owner, mode);
			if (
				(fullStat
					? !sameStat(current.stat, entry.stat)
					: !samePinned(current.stat, entry.stat)) ||
				current.sha256 !== expected
			) {
				current.bytes.fill(0);
				throw unavailable();
			}
			captured[key] = current.bytes;
			return current.stat;
		};
		finalStats.main = take(
			"main",
			state.entries.main,
			536_870_912,
			0o600,
			copies.mainSha256,
			false,
		);
		finalStats.spool = take(
			"spool",
			state.entries.spool,
			536_870_912,
			0o600,
			copies.spoolSha256,
			false,
		);
		for (const [key, entry, limit] of [
			["claim", state.entries.claim, 65_536],
			["report", state.reportEntry, 65_536],
			["handoff", state.handoffEntry, 65_536],
			["finalized", state.finalizedEntry, 4096],
		])
			take(key, entry, limit, 0o400, entry.sha256, true);
		const buffers = Object.freeze(captured);
		source.buffers = buffers;
		const pinnedStat = (stat) =>
			Object.freeze({
				device: String(stat.dev),
				inode: String(stat.ino),
				uid: stat.uid,
				gid: stat.gid,
				mode: stat.mode & 0o777,
				nlink: stat.nlink,
				size: stat.size,
			});
		return Object.freeze({
			bytes: buffers,
			stats: Object.freeze({
				main: pinnedStat(finalStats.main),
				spool: pinnedStat(finalStats.spool),
			}),
			identity: Object.freeze({
				workspaceId: state.workspaceId,
				archiveId: state.identity.archiveId,
				installationId: state.identity.installationId,
				storeId: state.identity.storeId,
				generationId: state.identity.generationId,
				epochId: state.identity.epochId,
				policyVersion: state.identity.policyVersion,
			}),
			hashes: Object.freeze({
				archiveHandoffSha256: state.hashes.archiveHandoffSha256,
				archiveManifestSha256: state.hashes.archiveManifestSha256,
				archiveSealedSha256: state.hashes.archiveSealedSha256,
				inventoryManifestSha256: state.hashes.inventoryManifestSha256,
				sourceMainSha256: state.hashes.mainSha256,
				sourceSpoolSha256: state.hashes.spoolSha256,
				dirtySha256: state.hashes.dirtySha256,
				claimSha256: state.entries.claim.sha256,
				replayReportSha256: state.reportEntry.sha256,
				handoffSha256: state.handoffEntry.sha256,
				finalizedSha256: state.finalizedEntry.sha256,
				replayedMainSha256: copies.mainSha256,
				replayedSpoolSha256: copies.spoolSha256,
			}),
		});
	} catch {
		for (const bytes of Object.values(captured)) bytes.fill(0);
		if (source.buffers)
			for (const bytes of Object.values(source.buffers)) bytes.fill(0);
		source.closed = true;
		physicalStagingSources.delete(capability);
		throw unavailable();
	}
}

export function sealFinalizedOperationalRecoveryReplayV2StagingCopy(
	capability,
) {
	const source = physicalStagingSources.get(capability);
	if (!source || !source.opened || source.copied || source.closed)
		throw unavailable();
	try {
		assertFinalized(source.staging.state, source.staging.copies);
		source.copied = true;
		return true;
	} catch {
		throw unavailable();
	} finally {
		if (source.buffers)
			for (const bytes of Object.values(source.buffers)) bytes.fill(0);
		source.buffers = undefined;
		if (!source.copied) {
			source.closed = true;
			physicalStagingSources.delete(capability);
		}
	}
}

export function assertFinalizedOperationalRecoveryReplayV2StagingSource(
	capability,
) {
	const source = physicalStagingSources.get(capability);
	if (!source || !source.copied || source.closed) throw unavailable();
	try {
		assertFinalized(source.staging.state, source.staging.copies);
		return true;
	} catch {
		throw unavailable();
	}
}

export function closeFinalizedOperationalRecoveryReplayV2StagingSource(
	capability,
) {
	const source = physicalStagingSources.get(capability);
	if (!source || source.closed) throw unavailable();
	source.closed = true;
	if (source.buffers)
		for (const bytes of Object.values(source.buffers)) bytes.fill(0);
	source.buffers = undefined;
	physicalStagingSources.delete(capability);
}

export function inspectFinalizedOperationalRecoveryReplayV2ForStaging(session) {
	const staging = stagingSessions.get(session);
	if (!staging) throw unavailable();
	stagingSessions.delete(session);
	assertFinalized(staging.state, staging.copies);
	return Object.freeze({
		handoff: staging.state.handoffEntry.value,
		handoffSha256: staging.state.handoffEntry.sha256,
		replayReportSha256: staging.state.reportEntry.sha256,
		replayedMainSha256: staging.copies.mainSha256,
		replayedSpoolSha256: staging.copies.spoolSha256,
		archiveCausalityRecorded: true,
		...gates,
	});
}

export function operationalRecoveryReplayV2ProductionIdentity() {
	return Object.freeze({ ...fixed, unit, stagingUnit });
}
