// Internal protected-recovery engine. The operational public module exposes
// only its zero-argument loader and branded consumers; fixture construction is
// intentionally not re-exported by that production surface.
// The production loader has no arguments and
// only reads three fixed candidate files plus a fixed systemd credential. It
// copies them into a private workspace before returning an opaque capability.
// Neither a successful copy nor a valid manifest authorizes ACK, admission,
// deletion, sending, promotion, or mutation of the operational source.

import { createHash } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readSync,
	realpathSync,
	writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { types as utilTypes } from "node:util";
import { inspectOfflineBootstrapSnapshot } from "../operational-preflight.mjs";
import { verifyManagedSpoolSchema } from "./spool-schema.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unit = "posta-coordinator-recovery-only.service";
const fixed = Object.freeze({
	sourceDirectory: "/var/lib/posta-recovery/candidate",
	workspaceRoot: "/var/lib/posta-recovery/workspaces",
	credentialDirectory: `/run/credentials/${unit}`,
});
const replayFixed = Object.freeze({
	...fixed,
	credentialDirectory:
		"/run/credentials/posta-coordinator-recovery-replay-only.service",
});
const names = Object.freeze({
	main: "main.sqlite",
	spool: "spool.sqlite",
	dirty: "generation.dirty",
	manifest: "posta-recovery-manifest",
});
const manifestFields = Object.freeze([
	"version",
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
	"rootDigest",
	"bindingDigest",
	"mainSha256",
	"spoolSha256",
	"dirtySha256",
]);
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const digest = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const unavailable = () => new Error("protected recovery candidate unavailable");
const capabilities = new WeakMap();
const workspaces = new WeakMap();
const replayWorkspaces = new WeakMap();
const replayReportCapabilities = new WeakMap();
const stagingCapabilities = new WeakMap();
const stagingSessions = new WeakMap();
const replayReportBaseFields = Object.freeze([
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
const replayClosedGates = Object.freeze([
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
const replayBlockers = new Set([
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
const handoffFields = Object.freeze([
	"version",
	"protocol",
	"workspaceId",
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
	"inventoryManifestSha256",
	"sourceMainSha256",
	"sourceSpoolSha256",
	"dirtySha256",
	"replayReportSha256",
	"replayedMainSha256",
	"replayedSpoolSha256",
	"phase",
]);
const stableFields = [
	"dev",
	"ino",
	"uid",
	"gid",
	"mode",
	"nlink",
	"size",
	"mtimeMs",
	"ctimeMs",
];
const pinnedFields = ["dev", "ino", "uid", "gid", "mode", "nlink"];
const same = (left, right) =>
	stableFields.every((field) => left[field] === right[field]);
const samePinnedFile = (left, right) =>
	pinnedFields.every((field) => left[field] === right[field]);

function assertDirectory(path, access) {
	const before = lstatSync(path);
	const permissions = before.mode & 0o777;
	const permitted =
		access.kind === "private"
			? before.uid === access.owner && permissions === 0o700
			: access.kind === "group"
				? before.uid === access.owner &&
					before.gid === access.group &&
					permissions === 0o550
				: access.owners.includes(before.uid) &&
					access.groups.includes(before.gid) &&
					(permissions & 0o222) === 0 &&
					(permissions & 0o007) === 0;
	if (!before.isDirectory() || !permitted || realpathSync(path) !== path)
		throw unavailable();
	if (access.kind === "credential") assertCredentialAccess(path, true);
	return before;
}

function assertCredentialAccess(path, directory) {
	try {
		accessSync(path, constants.R_OK | (directory ? constants.X_OK : 0));
	} catch {
		throw unavailable();
	}
	try {
		accessSync(path, constants.W_OK);
	} catch (error) {
		if (["EACCES", "EPERM"].includes(error?.code)) return;
		throw unavailable();
	}
	throw unavailable();
}

function readProtectedFile(path, limit, access) {
	if (realpathSync(path) !== path) throw unavailable();
	const fd = openSync(
		path,
		constants.O_RDONLY |
			constants.O_NOFOLLOW |
			constants.O_CLOEXEC |
			constants.O_NONBLOCK,
	);
	try {
		const before = fstatSync(fd);
		const permissions = before.mode & 0o777;
		const permitted =
			access.kind === "private"
				? before.uid === access.owner && [0o400, 0o600].includes(permissions)
				: access.kind === "group"
					? before.uid === access.owner &&
						before.gid === access.group &&
						permissions === 0o440
					: access.owners.includes(before.uid) &&
						access.groups.includes(before.gid) &&
						(permissions & 0o222) === 0 &&
						(permissions & 0o117) === 0;
		if (
			!before.isFile() ||
			before.nlink !== 1 ||
			!permitted ||
			before.size < 1 ||
			before.size > limit
		)
			throw unavailable();
		if (access.kind === "credential") assertCredentialAccess(path, false);
		const bytes = Buffer.allocUnsafe(before.size);
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, null);
			if (!count) throw unavailable();
			offset += count;
		}
		const after = fstatSync(fd);
		const current = lstatSync(path);
		if (!same(before, after) || !same(before, current)) throw unavailable();
		return Object.freeze({ bytes, stat: before });
	} finally {
		closeSync(fd);
	}
}

function canonicalManifest(bytes) {
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes: 16384 });
	} catch {
		throw unavailable();
	}
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== manifestFields.length ||
		manifestFields.some((field) => !Object.hasOwn(value, field)) ||
		value.version !== 1 ||
		![
			"installationId",
			"storeId",
			"generationId",
			"epochId",
			"policyVersion",
		].every((field) => id.test(value[field])) ||
		![
			"rootDigest",
			"bindingDigest",
			"mainSha256",
			"spoolSha256",
			"dirtySha256",
		].every((field) => digest.test(value[field]))
	) {
		throw unavailable();
	}
	const normalized = Object.fromEntries(
		manifestFields.map((field) => [field, value[field]]),
	);
	if (!Buffer.from(`${JSON.stringify(normalized)}\n`).equals(bytes))
		throw unavailable();
	return Object.freeze(normalized);
}

function assertNoSqliteSidecars(sourceDirectory) {
	for (const database of [names.main, names.spool]) {
		for (const suffix of ["-wal", "-shm", "-journal"]) {
			try {
				lstatSync(join(sourceDirectory, `${database}${suffix}`));
				throw unavailable();
			} catch (error) {
				if (error?.code !== "ENOENT") throw error;
			}
		}
	}
}

function validateDirty(bytes, generationId) {
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes: 4096 });
	} catch {
		throw unavailable();
	}
	const fields = ["boot", "generation", "invocation", "v"];
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== fields.length ||
		fields.some((field) => !Object.hasOwn(value, field)) ||
		value.v !== 1 ||
		!uuid.test(value.boot) ||
		value.generation !== generationId ||
		!uuid.test(value.generation) ||
		!/^[a-f0-9]{32}$/.test(value.invocation) ||
		!Buffer.from(
			`${JSON.stringify({ boot: value.boot, generation: value.generation, invocation: value.invocation, v: 1 })}\n`,
		).equals(bytes)
	) {
		throw unavailable();
	}
}

function writeExclusive(path, bytes, mode = 0o600) {
	const fd = openSync(
		path,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			constants.O_NOFOLLOW |
			constants.O_CLOEXEC,
		mode,
	);
	try {
		let offset = 0;
		while (offset < bytes.length) {
			const count = writeSync(fd, bytes, offset, bytes.length - offset);
			if (!count) throw unavailable();
			offset += count;
		}
		fchmodSync(fd, mode);
		fsyncSync(fd);
		const stat = fstatSync(fd);
		if (
			!stat.isFile() ||
			stat.nlink !== 1 ||
			(stat.mode & 0o077) !== 0 ||
			stat.size !== bytes.length
		)
			throw unavailable();
		return stat;
	} finally {
		closeSync(fd);
	}
}

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function captureReplayReport(input, state) {
	try {
		if (
			!input ||
			typeof input !== "object" ||
			Array.isArray(input) ||
			utilTypes.isProxy(input) ||
			![Object.prototype, null].includes(Object.getPrototypeOf(input))
		)
			throw unavailable();
		const descriptors = Object.getOwnPropertyDescriptors(input);
		const blocked = descriptors.phase?.value === "COPY_REPLAY_BLOCKED";
		const fields = blocked
			? [...replayReportBaseFields, "blocker"]
			: replayReportBaseFields;
		if (
			Reflect.ownKeys(descriptors).length !== fields.length ||
			fields.some(
				(field) =>
					!Object.hasOwn(descriptors, field) ||
					!Object.hasOwn(descriptors[field], "value"),
			)
		)
			throw unavailable();
		const value = Object.fromEntries(
			fields.map((field) => [field, descriptors[field].value]),
		);
		const canonicalTime = (time) =>
			typeof time === "string" &&
			Number.isFinite(Date.parse(time)) &&
			new Date(time).toISOString() === time;
		if (
			value.version !== 1 ||
			!["COPY_REPLAYED_CLOSED", "COPY_REPLAY_BLOCKED"].includes(value.phase) ||
			value.installationId !== state.manifest.installationId ||
			value.generationId !== state.manifest.generationId ||
			value.policyVersion !== state.manifest.policyVersion ||
			(!blocked && !id.test(value.tenantId ?? "")) ||
			(blocked && value.tenantId !== null && !id.test(value.tenantId ?? "")) ||
			!canonicalTime(value.startedAt) ||
			!canonicalTime(value.finishedAt) ||
			Date.parse(value.finishedAt) < Date.parse(value.startedAt) ||
			value.batchLimit !== 100 ||
			![
				"examined",
				"applied",
				"alreadyApplied",
				"quarantined",
				"deferred",
			].every(
				(field) => Number.isSafeInteger(value[field]) && value[field] >= 0,
			) ||
			value.reconciliationRequired !== true ||
			replayClosedGates.some((field) => value[field] !== false) ||
			value.examined > value.batchLimit ||
			(!blocked &&
				(value.quarantined !== 0 ||
					value.deferred !== 0 ||
					value.examined !== value.applied + value.alreadyApplied)) ||
			(blocked
				? !replayBlockers.has(value.blocker)
				: value.blocker !== undefined)
		)
			throw unavailable();
		return Object.freeze(value);
	} catch {
		throw unavailable();
	}
}

export function sealProtectedRecoveryReplayReport(replayWorkspace, report) {
	const replay = replayWorkspaces.get(replayWorkspace);
	if (!replay || !replay.opened || replay.finalized) throw unavailable();
	const captured = captureReplayReport(report, replay.state);
	const capability = Object.freeze(Object.create(null));
	replayReportCapabilities.set(capability, {
		replayWorkspace,
		report: captured,
		used: false,
	});
	return capability;
}

function canonicalHandoffBytes(value) {
	return Buffer.from(
		`${JSON.stringify(Object.fromEntries(handoffFields.map((field) => [field, value[field]])))}\n`,
	);
}

function sha256ProtectedFile(path, limit, access, expectedStat) {
	const input = readProtectedFile(path, limit, access);
	try {
		if (expectedStat && !samePinnedFile(input.stat, expectedStat))
			throw unavailable();
		return sha256(input.bytes);
	} finally {
		input.bytes.fill(0);
	}
}

function load(config) {
	const owner = config.workspaceOwner;
	if (!Number.isSafeInteger(owner) || owner <= 0) throw unavailable();
	const workspaceAccess = Object.freeze({ kind: "private", owner });
	const sourceDirectoryBefore = assertDirectory(
		config.sourceDirectory,
		config.protectedAccess,
	);
	const credentialDirectoryBefore = assertDirectory(
		config.credentialDirectory,
		config.credentialAccess,
	);
	const workspaceRootBefore = assertDirectory(
		config.workspaceRoot,
		workspaceAccess,
	);
	assertNoSqliteSidecars(config.sourceDirectory);
	const manifestPath = join(config.credentialDirectory, names.manifest);
	const manifestInput = readProtectedFile(
		manifestPath,
		16384,
		config.credentialAccess,
	);
	const manifest = canonicalManifest(manifestInput.bytes);
	const sources = Object.freeze({
		main: readProtectedFile(
			join(config.sourceDirectory, names.main),
			536870912,
			config.protectedAccess,
		),
		spool: readProtectedFile(
			join(config.sourceDirectory, names.spool),
			536870912,
			config.protectedAccess,
		),
		dirty: readProtectedFile(
			join(config.sourceDirectory, names.dirty),
			4096,
			config.protectedAccess,
		),
	});
	validateDirty(sources.dirty.bytes, manifest.generationId);
	for (const [key, entry] of Object.entries(sources)) {
		if (sha256(entry.bytes) !== manifest[`${key}Sha256`]) throw unavailable();
	}
	assertNoSqliteSidecars(config.sourceDirectory);
	if (
		!same(sourceDirectoryBefore, lstatSync(config.sourceDirectory)) ||
		!same(credentialDirectoryBefore, lstatSync(config.credentialDirectory)) ||
		!same(workspaceRootBefore, lstatSync(config.workspaceRoot))
	)
		throw unavailable();

	// Never remove a created workspace here. A failure may have occurred after a
	// durable copy and must remain visibly dirty for operator reconciliation.
	const directory = mkdtempSync(join(config.workspaceRoot, "recovery-"));
	const directoryStat = lstatSync(directory);
	if (
		!directoryStat.isDirectory() ||
		directoryStat.uid !== owner ||
		(directoryStat.mode & 0o077) !== 0
	)
		throw unavailable();
	const entries = {};
	for (const key of ["main", "spool", "dirty"]) {
		const path = join(directory, names[key]);
		const stat = writeExclusive(path, sources[key].bytes);
		entries[key] = Object.freeze({
			path,
			stat,
			sha256: manifest[`${key}Sha256`],
		});
	}
	const copiedManifestPath = join(directory, "manifest.json");
	const manifestStat = writeExclusive(
		copiedManifestPath,
		manifestInput.bytes,
		0o400,
	);
	const requiredPath = join(directory, "reconciliation.required");
	const requiredBytes = Buffer.from(
		"POSTA_RECOVERY_RECONCILIATION_REQUIRED_V1\n",
	);
	const requiredStat = writeExclusive(requiredPath, requiredBytes, 0o400);
	const directoryFd = openSync(
		directory,
		constants.O_RDONLY |
			constants.O_DIRECTORY |
			constants.O_NOFOLLOW |
			constants.O_CLOEXEC,
	);
	try {
		fsyncSync(directoryFd);
	} finally {
		closeSync(directoryFd);
	}
	const workspaceRootFd = openSync(
		config.workspaceRoot,
		constants.O_RDONLY |
			constants.O_DIRECTORY |
			constants.O_NOFOLLOW |
			constants.O_CLOEXEC,
	);
	try {
		fsyncSync(workspaceRootFd);
	} finally {
		closeSync(workspaceRootFd);
	}

	const capability = Object.freeze(Object.create(null));
	capabilities.set(capability, {
		used: false,
		directory,
		directoryStat: lstatSync(directory),
		manifest,
		entries: Object.freeze(entries),
		manifestEntry: Object.freeze({
			path: copiedManifestPath,
			stat: manifestStat,
			sha256: sha256(manifestInput.bytes),
		}),
		requiredEntry: Object.freeze({
			path: requiredPath,
			stat: requiredStat,
			sha256: sha256(requiredBytes),
		}),
		workspaceAccess,
		source: Object.freeze({
			sourceDirectory: config.sourceDirectory,
			sourceDirectoryStat: sourceDirectoryBefore,
			credentialDirectory: config.credentialDirectory,
			credentialDirectoryStat: credentialDirectoryBefore,
			protectedAccess: config.protectedAccess,
			credentialAccess: config.credentialAccess,
			manifest: Object.freeze({
				path: manifestPath,
				stat: manifestInput.stat,
				sha256: sha256(manifestInput.bytes),
			}),
			entries: Object.freeze(
				Object.fromEntries(
					Object.entries(sources).map(([key, entry]) => [
						key,
						Object.freeze({
							path: join(config.sourceDirectory, names[key]),
							stat: entry.stat,
							sha256: manifest[`${key}Sha256`],
						}),
					]),
				),
			),
		}),
	});
	return capability;
}

function loadProductionCandidate(config) {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.CREDENTIALS_DIRECTORY !== config.credentialDirectory ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 2
	)
		throw unavailable();
	if (
		typeof process.geteuid !== "function" ||
		typeof process.getegid !== "function" ||
		typeof process.getuid !== "function" ||
		typeof process.getgid !== "function"
	)
		throw unavailable();
	const owner = process.geteuid();
	const group = process.getegid();
	if (
		!Number.isSafeInteger(owner) ||
		owner <= 0 ||
		!Number.isSafeInteger(group) ||
		group <= 0 ||
		process.getuid() !== owner ||
		process.getgid() !== group
	)
		throw unavailable();
	return load(
		Object.freeze({
			...config,
			workspaceOwner: owner,
			protectedAccess: Object.freeze({ kind: "group", owner: 0, group }),
			credentialAccess: Object.freeze({
				kind: "credential",
				owners: Object.freeze([0, owner]),
				groups: Object.freeze([0, group]),
			}),
		}),
	);
}

export function loadProtectedRecoveryCandidate() {
	return loadProductionCandidate(fixed);
}

export function loadProtectedRecoveryReplayCandidate() {
	return loadProductionCandidate(replayFixed);
}

// Explicit test-only constructor. The operational zero-argument loader above
// never reads fixture paths from environment variables or command arguments.
export function prepareProtectedRecoveryCandidateFixture(config, access = {}) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		!config ||
		Object.keys(config).sort().join(",") !==
			"credentialDirectory,sourceDirectory,workspaceRoot" ||
		!Object.values(config).every(
			(value) => typeof value === "string" && value.startsWith("/"),
		) ||
		!access ||
		Object.keys(access).some(
			(key) => !["groupReadable", "protectedGroup"].includes(key),
		)
	)
		throw unavailable();
	const owner =
		typeof process.geteuid === "function"
			? process.geteuid()
			: typeof process.getuid === "function"
				? process.getuid()
				: -1;
	const group =
		access.protectedGroup ??
		(typeof process.getegid === "function"
			? process.getegid()
			: typeof process.getgid === "function"
				? process.getgid()
				: -1);
	if (
		!Number.isSafeInteger(owner) ||
		owner < 0 ||
		!Number.isSafeInteger(group) ||
		group < 0
	)
		throw unavailable();
	return load(
		Object.freeze({
			...config,
			workspaceOwner: owner,
			protectedAccess: Object.freeze({
				kind: access.groupReadable ? "group" : "private",
				owner,
				group,
			}),
			credentialAccess: Object.freeze({
				kind: "credential",
				owners: Object.freeze([0, owner]),
				groups: Object.freeze([0, group]),
			}),
		}),
	);
}

export function openProtectedRecoveryWorkspace(capability) {
	const state = capabilities.get(capability);
	if (!state || state.used) throw unavailable();
	state.used = true;
	const workspace = Object.freeze(Object.create(null));
	workspaces.set(workspace, state);
	return workspace;
}

// Internal one-way transition used only by the closed recovery replay root.
// The returned capability is opaque; paths and database handles are available
// only through the engine's internal functions and are never re-exported by
// the operational public module.
export function claimProtectedRecoveryWorkspaceForReplay(workspace) {
	const state = workspaces.get(workspace);
	if (!state) throw unavailable();
	assertSource(state);
	assertWorkspace(state);
	workspaces.delete(workspace);
	const claimPath = join(state.directory, "replay.claimed");
	const claimBytes = Buffer.from("POSTA_RECOVERY_REPLAY_CLAIMED_V1\n");
	const claimStat = writeExclusive(claimPath, claimBytes, 0o400);
	const claimEntry = Object.freeze({
		path: claimPath,
		stat: claimStat,
		sha256: sha256(claimBytes),
	});
	const claimDirectoryFd = openSync(
		state.directory,
		constants.O_RDONLY |
			constants.O_DIRECTORY |
			constants.O_NOFOLLOW |
			constants.O_CLOEXEC,
	);
	try {
		fsyncSync(claimDirectoryFd);
	} finally {
		closeSync(claimDirectoryFd);
	}
	state.directoryStat = lstatSync(state.directory);
	const replayWorkspace = Object.freeze(Object.create(null));
	replayWorkspaces.set(replayWorkspace, {
		state,
		claimEntry,
		opened: false,
		finalized: false,
		mainStat: undefined,
		spoolStat: undefined,
	});
	return replayWorkspace;
}

function assertPrivateReplayFile(path, owner, limit) {
	if (realpathSync(path) !== path) throw unavailable();
	const stat = lstatSync(path);
	if (
		!stat.isFile() ||
		stat.nlink !== 1 ||
		stat.uid !== owner ||
		(stat.mode & 0o777) !== 0o600 ||
		stat.size < 1 ||
		stat.size > limit
	)
		throw unavailable();
	return stat;
}

function assertNoReplaySidecars(state) {
	for (const entry of [state.entries.main, state.entries.spool]) {
		for (const suffix of ["-wal", "-shm", "-journal"]) {
			try {
				lstatSync(`${entry.path}${suffix}`);
				throw unavailable();
			} catch (error) {
				if (error?.code !== "ENOENT") throw error;
			}
		}
	}
}

export function openProtectedRecoveryReplayCopies(replayWorkspace) {
	const replay = replayWorkspaces.get(replayWorkspace);
	if (!replay || replay.opened || replay.finalized) throw unavailable();
	const { state } = replay;
	assertSource(state);
	assertWorkspace(state);
	assertNoReplaySidecars(state);
	replay.mainStat = assertPrivateReplayFile(
		state.entries.main.path,
		state.workspaceAccess.owner,
		536870912,
	);
	replay.spoolStat = assertPrivateReplayFile(
		state.entries.spool.path,
		state.workspaceAccess.owner,
		536870912,
	);
	replay.opened = true;
	return Object.freeze({
		mainPath: state.entries.main.path,
		spoolPath: state.entries.spool.path,
		identity: Object.freeze({ ...state.manifest }),
		inventoryManifestSha256: state.manifestEntry.sha256,
		sourceHashes: Object.freeze({
			main: state.entries.main.sha256,
			spool: state.entries.spool.sha256,
			dirty: state.entries.dirty.sha256,
		}),
	});
}

// Revalidates that path-based SQLite opens still name the exact copy inodes
// claimed above. Any rename/replacement makes the run irreconcilable and no
// report may bind the substituted bytes.
export function assertProtectedRecoveryReplayCopiesPinned(replayWorkspace) {
	const replay = replayWorkspaces.get(replayWorkspace);
	if (!replay || !replay.opened || replay.finalized) throw unavailable();
	const { state } = replay;
	const main = assertPrivateReplayFile(
		state.entries.main.path,
		state.workspaceAccess.owner,
		536870912,
	);
	const spool = assertPrivateReplayFile(
		state.entries.spool.path,
		state.workspaceAccess.owner,
		536870912,
	);
	if (
		!samePinnedFile(main, replay.mainStat) ||
		!samePinnedFile(spool, replay.spoolStat)
	)
		throw unavailable();
	const claim = readProtectedFile(
		replay.claimEntry.path,
		4096,
		state.workspaceAccess,
	);
	try {
		if (
			!same(claim.stat, replay.claimEntry.stat) ||
			sha256(claim.bytes) !== replay.claimEntry.sha256
		)
			throw unavailable();
	} finally {
		claim.bytes.fill(0);
	}
	return true;
}

export function finalizeProtectedRecoveryReplay(
	replayWorkspace,
	reportCapability,
) {
	const replay = replayWorkspaces.get(replayWorkspace);
	if (!replay || !replay.opened || replay.finalized) throw unavailable();
	const sealed = replayReportCapabilities.get(reportCapability);
	if (!sealed || sealed.used || sealed.replayWorkspace !== replayWorkspace)
		throw unavailable();
	sealed.used = true;
	const { state } = replay;
	const capturedReport = sealed.report;
	assertSource(state);
	assertNoReplaySidecars(state);
	assertProtectedRecoveryReplayCopiesPinned(replayWorkspace);
	const directory = lstatSync(state.directory);
	if (
		!directory.isDirectory() ||
		directory.uid !== state.workspaceAccess.owner ||
		(directory.mode & 0o777) !== 0o700 ||
		realpathSync(state.directory) !== state.directory
	)
		throw unavailable();
	const mainStat = assertPrivateReplayFile(
		state.entries.main.path,
		state.workspaceAccess.owner,
		536870912,
	);
	const spoolStat = assertPrivateReplayFile(
		state.entries.spool.path,
		state.workspaceAccess.owner,
		536870912,
	);
	if (
		!samePinnedFile(mainStat, replay.mainStat) ||
		!samePinnedFile(spoolStat, replay.spoolStat)
	)
		throw unavailable();
	for (const entry of [
		state.entries.dirty,
		state.manifestEntry,
		state.requiredEntry,
	]) {
		const current = lstatSync(entry.path);
		if (
			!same(current, entry.stat) ||
			sha256(
				readProtectedFile(entry.path, 536870912, state.workspaceAccess).bytes,
			) !== entry.sha256
		)
			throw unavailable();
	}
	const copies = Object.freeze({
		mainSha256: sha256ProtectedFile(
			state.entries.main.path,
			536870912,
			state.workspaceAccess,
			replay.mainStat,
		),
		spoolSha256: sha256ProtectedFile(
			state.entries.spool.path,
			536870912,
			state.workspaceAccess,
			replay.spoolStat,
		),
		dirtySha256: state.entries.dirty.sha256,
		mainSize: mainStat.size,
		spoolSize: spoolStat.size,
	});
	let reportBytes;
	try {
		reportBytes = Buffer.from(
			`${JSON.stringify({ ...capturedReport, copies })}\n`,
		);
		parseStrictJson(reportBytes, { maxBytes: 65536, maxDepth: 32 });
	} catch {
		throw unavailable();
	}
	if (reportBytes.length > 65536) throw unavailable();
	const reportPath = join(state.directory, "replay-report.json");
	const reportStat = writeExclusive(reportPath, reportBytes, 0o400);
	const reportSha256 = sha256(reportBytes);
	const reportEntry = Object.freeze({
		path: reportPath,
		stat: reportStat,
		sha256: reportSha256,
	});
	let handoffEntry;
	let handoverCapability;
	if (capturedReport.phase === "COPY_REPLAYED_CLOSED") {
		const workspaceId = basename(state.directory);
		if (!/^recovery-[A-Za-z0-9_-]{6,64}$/.test(workspaceId))
			throw unavailable();
		const handoff = Object.freeze({
			version: 1,
			protocol: "OPERATIONAL_RECOVERY_REPLAY_HANDOFF_CLOSED_V1",
			workspaceId,
			installationId: state.manifest.installationId,
			storeId: state.manifest.storeId,
			generationId: state.manifest.generationId,
			epochId: state.manifest.epochId,
			policyVersion: state.manifest.policyVersion,
			inventoryManifestSha256: state.manifestEntry.sha256,
			sourceMainSha256: state.entries.main.sha256,
			sourceSpoolSha256: state.entries.spool.sha256,
			dirtySha256: state.entries.dirty.sha256,
			replayReportSha256: reportSha256,
			replayedMainSha256: copies.mainSha256,
			replayedSpoolSha256: copies.spoolSha256,
			phase: capturedReport.phase,
		});
		const handoffBytes = canonicalHandoffBytes(handoff);
		const handoffPath = join(state.directory, "replay-handoff.json");
		const handoffStat = writeExclusive(handoffPath, handoffBytes, 0o400);
		handoffEntry = Object.freeze({
			path: handoffPath,
			stat: handoffStat,
			sha256: sha256(handoffBytes),
			value: handoff,
		});
		handoverCapability = Object.freeze(Object.create(null));
	}
	const directoryFd = openSync(
		state.directory,
		constants.O_RDONLY |
			constants.O_DIRECTORY |
			constants.O_NOFOLLOW |
			constants.O_CLOEXEC,
	);
	try {
		fsyncSync(directoryFd);
	} finally {
		closeSync(directoryFd);
	}
	state.directoryStat = lstatSync(state.directory);
	replay.finalized = true;
	const artifacts = {
		...copies,
		reportSha256,
		reportSize: reportStat.size,
	};
	if (handoverCapability) {
		stagingCapabilities.set(handoverCapability, {
			used: false,
			state,
			replay,
			copies,
			reportEntry,
			handoffEntry,
		});
		artifacts.handoverCapability = handoverCapability;
		artifacts.handoffSha256 = handoffEntry.sha256;
	}
	return Object.freeze(artifacts);
}

function assertPinnedEntry(entry, limit, access) {
	const current = readProtectedFile(entry.path, limit, access);
	try {
		if (
			!same(current.stat, entry.stat) ||
			sha256(current.bytes) !== entry.sha256
		)
			throw unavailable();
	} finally {
		current.bytes.fill(0);
	}
}

function assertFinalizedReplayForStaging(staging) {
	const { state, replay, copies, reportEntry, handoffEntry } = staging;
	assertSource(state);
	assertNoReplaySidecars(state);
	if (!same(lstatSync(state.directory), state.directoryStat))
		throw unavailable();
	const main = assertPrivateReplayFile(
		state.entries.main.path,
		state.workspaceAccess.owner,
		536870912,
	);
	const spool = assertPrivateReplayFile(
		state.entries.spool.path,
		state.workspaceAccess.owner,
		536870912,
	);
	if (
		!samePinnedFile(main, replay.mainStat) ||
		!samePinnedFile(spool, replay.spoolStat) ||
		sha256ProtectedFile(
			state.entries.main.path,
			536870912,
			state.workspaceAccess,
			replay.mainStat,
		) !== copies.mainSha256 ||
		sha256ProtectedFile(
			state.entries.spool.path,
			536870912,
			state.workspaceAccess,
			replay.spoolStat,
		) !== copies.spoolSha256
	)
		throw unavailable();
	for (const [entry, limit] of [
		[state.entries.dirty, 4096],
		[state.manifestEntry, 16384],
		[state.requiredEntry, 4096],
		[replay.claimEntry, 4096],
		[reportEntry, 65536],
		[handoffEntry, 16384],
	])
		assertPinnedEntry(entry, limit, state.workspaceAccess);
	assertNoReplaySidecars(state);
}

export function claimFinalizedProtectedRecoveryReplayForStaging(capability) {
	const staging = stagingCapabilities.get(capability);
	if (!staging || staging.used) throw unavailable();
	assertFinalizedReplayForStaging(staging);
	staging.used = true;
	const session = Object.freeze(Object.create(null));
	stagingSessions.set(session, staging);
	return session;
}

export function inspectFinalizedProtectedRecoveryReplayForStaging(session) {
	const staging = stagingSessions.get(session);
	if (!staging) throw unavailable();
	assertFinalizedReplayForStaging(staging);
	return Object.freeze({
		handoff: staging.handoffEntry.value,
		handoffSha256: staging.handoffEntry.sha256,
		replayReportSha256: staging.reportEntry.sha256,
		replayedMainSha256: staging.copies.mainSha256,
		replayedSpoolSha256: staging.copies.spoolSha256,
		reconciliationRequired: true,
		clean: false,
		authorityCurrent: false,
		authorityHeadVerified: false,
		recoveryValidated: false,
		recoveryPermitted: false,
		activationPermitted: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		retryPermitted: false,
		send: false,
		productionReady: false,
	});
}

function assertWorkspace(state) {
	const currentDirectory = lstatSync(state.directory);
	if (!same(currentDirectory, state.directoryStat)) throw unavailable();
	for (const entry of [
		...Object.values(state.entries),
		state.manifestEntry,
		state.requiredEntry,
	]) {
		const current = lstatSync(entry.path);
		if (
			!same(current, entry.stat) ||
			sha256(
				readProtectedFile(entry.path, 536870912, state.workspaceAccess).bytes,
			) !== entry.sha256
		)
			throw unavailable();
	}
}

function assertSource(state) {
	const source = state.source;
	assertNoSqliteSidecars(source.sourceDirectory);
	if (
		!same(
			assertDirectory(source.sourceDirectory, source.protectedAccess),
			source.sourceDirectoryStat,
		) ||
		!same(
			assertDirectory(source.credentialDirectory, source.credentialAccess),
			source.credentialDirectoryStat,
		)
	)
		throw unavailable();
	for (const entry of Object.values(source.entries)) {
		const current = lstatSync(entry.path);
		if (
			!same(current, entry.stat) ||
			sha256(
				readProtectedFile(entry.path, 536870912, source.protectedAccess).bytes,
			) !== entry.sha256
		)
			throw unavailable();
	}
	const manifest = source.manifest;
	const currentManifest = lstatSync(manifest.path);
	if (
		!same(currentManifest, manifest.stat) ||
		sha256(
			readProtectedFile(manifest.path, 16384, source.credentialAccess).bytes,
		) !== manifest.sha256
	)
		throw unavailable();
	assertNoSqliteSidecars(source.sourceDirectory);
}

function openReadOnly(path) {
	const db = new DatabaseSync(
		`${pathToFileURL(path).href}?mode=ro&immutable=1`,
	);
	db.exec(
		"PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA foreign_keys=ON",
	);
	const integrity = db.prepare("PRAGMA integrity_check").all();
	if (
		integrity.length !== 1 ||
		Object.values(integrity[0])[0] !== "ok" ||
		db.prepare("PRAGMA foreign_key_check").get() !== undefined
	) {
		db.close();
		throw unavailable();
	}
	return db;
}

function hasTable(db, name) {
	return Boolean(
		db
			.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
			.get(name),
	);
}

function integerCount(db, sql) {
	const count = db.prepare(sql).get()?.count;
	if (!Number.isSafeInteger(count) || count < 0) throw unavailable();
	return count;
}

export async function inspectProtectedRecoveryWorkspace(workspace) {
	const state = workspaces.get(workspace);
	if (!state) throw unavailable();
	assertSource(state);
	assertWorkspace(state);
	let mainCatalog;
	try {
		mainCatalog = await inspectOfflineBootstrapSnapshot(
			state.entries.main.path,
		);
	} catch {
		throw unavailable();
	}
	if (
		!["0010", "0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018"].includes(mainCatalog.catalogVersion) ||
		mainCatalog.catalogVerified !== true ||
		mainCatalog.operationalReady !== false
	)
		throw unavailable();
	assertWorkspace(state);
	const main = openReadOnly(state.entries.main.path);
	const spool = openReadOnly(state.entries.spool.path);
	try {
		spool.exec("BEGIN");
		try {
			verifyManagedSpoolSchema(spool);
		} finally {
			spool.exec("ROLLBACK");
		}
		const identities = spool
			.prepare(
				"SELECT DISTINCT installation,generation,policy FROM intake_spool_intents",
			)
			.all();
		if (
			identities.some(
				(row) =>
					row.installation !== state.manifest.installationId ||
					row.generation !== state.manifest.generationId ||
					row.policy !== state.manifest.policyVersion,
			)
		)
			throw unavailable();
		if (!hasTable(main, "intake_replay_applied")) throw unavailable();
		const observations = Object.freeze({
			pending: integerCount(
				spool,
				"SELECT COUNT(*) AS count FROM intake_spool_intents WHERE state='pending'",
			),
			applied: integerCount(
				spool,
				"SELECT COUNT(*) AS count FROM intake_spool_intents WHERE state='applied'",
			),
			quarantined: integerCount(
				spool,
				"SELECT COUNT(*) AS count FROM intake_spool_intents WHERE state='quarantine'",
			),
			conflicts: integerCount(
				spool,
				"SELECT COUNT(*) AS count FROM intake_spool_conflicts",
			),
			mainApplied: integerCount(
				main,
				"SELECT COUNT(*) AS count FROM intake_replay_applied",
			),
			mainCatalogVersion: mainCatalog.catalogVersion,
			historicalKeyPairsRequired: integerCount(
				spool,
				"SELECT COUNT(*) AS count FROM (SELECT DISTINCT key_id,epoch_id FROM intake_spool_intents)",
			),
			authorityBindingVerified: false,
			storeBindingVerified: false,
			replayAttempted: false,
			externalOutcomeConfirmed: false,
		});
		assertSource(state);
		assertWorkspace(state);
		return observations;
	} catch {
		throw unavailable();
	} finally {
		spool.close();
		main.close();
	}
}
