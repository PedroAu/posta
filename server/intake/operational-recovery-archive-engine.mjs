// Closed historical archive for recovery V2. The archive is created before
// replay and preserves the exact main/spool bytes in distinct inodes. It never
// opens SQLite, mutates the candidate, contacts AWS or grants an operational
// gate. Production loading accepts only one fixed systemd credential.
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
import { parseStrictJson } from "./strict-json.mjs";

const unit = "posta-coordinator-recovery-staging-v2-materialize.service";
const fixed = Object.freeze({
	archiveRoot: "/var/lib/posta-recovery/archives",
	credentialDirectory: `/run/credentials/${unit}`,
});
const names = Object.freeze({
	reference: "posta-recovery-archive-handoff-ref",
	main: "archive-main.sqlite",
	spool: "archive-spool.sqlite",
	dirty: "generation.dirty",
	inventory: "inventory-manifest.json",
	manifest: "archive-manifest.json",
	handoff: "archive-handoff.json",
	sealed: "archive.sealed",
});
const sourceNames = Object.freeze({
	main: "main.sqlite",
	spool: "spool.sqlite",
	dirty: "generation.dirty",
	inventory: "inventory-manifest.json",
});
const exactEntries = Object.freeze(
	[
		names.main,
		names.spool,
		names.dirty,
		names.inventory,
		names.manifest,
		names.handoff,
		names.sealed,
	].sort(),
);
const inventoryFields = Object.freeze([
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
const manifestFields = Object.freeze([
	"version",
	"protocol",
	"archiveId",
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
	"inventoryManifestSha256",
	"mainSha256",
	"spoolSha256",
	"dirtySha256",
	"mainSize",
	"spoolSize",
]);
const handoffFields = Object.freeze([
	...manifestFields.slice(0, -2),
	"archiveManifestSha256",
	"archiveSealedSha256",
]);
const referenceFields = Object.freeze([
	"version",
	"protocol",
	"archiveId",
	"handoffSha256",
]);
const createFields = Object.freeze(["archiveRoot", "sourceDirectory"]);
const loadFields = Object.freeze(["archiveRoot", "credentialDirectory"]);
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const archiveIdPattern = /^archive-[A-Za-z0-9_-]{6,64}$/;
const digest = /^[a-f0-9]{64}$/;
const unavailable = () =>
	new Error("operational recovery historical archive unavailable");
const sealedBytes = Buffer.from("POSTA_RECOVERY_ARCHIVE_SEALED_V1\n");
const sealedSha256 = createHash("sha256").update(sealedBytes).digest("hex");
const capabilities = new WeakMap();
const sessions = new WeakMap();
const replaySources = new WeakMap();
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
const gates = Object.freeze({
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
const sameDirectoryIdentity = (left, right) =>
	["dev", "ino", "uid", "gid", "mode"].every(
		(field) => left[field] === right[field],
	);
const ownedBy = (expected, actual) =>
	Array.isArray(expected) ? expected.includes(actual) : expected === actual;

function capture(value, fields) {
	try {
		const result = capturePlainData(value, fields);
		if (Object.keys(result).length !== fields.length) throw unavailable();
		return result;
	} catch {
		throw unavailable();
	}
}

function canonical(bytes, fields, limit) {
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes: limit, maxDepth: 12 });
	} catch {
		throw unavailable();
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== fields.length ||
		fields.some((field) => !Object.hasOwn(value, field))
	)
		throw unavailable();
	const normalized = Object.fromEntries(
		fields.map((field) => [field, value[field]]),
	);
	if (!Buffer.from(`${JSON.stringify(normalized)}\n`).equals(bytes))
		throw unavailable();
	return Object.freeze(normalized);
}

function assertIdentity(value) {
	if (
		value.version !== 1 ||
		![
			"installationId",
			"storeId",
			"generationId",
			"epochId",
			"policyVersion",
		].every((field) => id.test(value[field] ?? "")) ||
		![
			"rootDigest",
			"bindingDigest",
			"mainSha256",
			"spoolSha256",
			"dirtySha256",
		].every((field) => digest.test(value[field] ?? ""))
	)
		throw unavailable();
}

function inspectDirectory(path, owner, modes, readOnly = false, groups) {
	try {
		if (realpathSync(path) !== path) throw unavailable();
		const stat = lstatSync(path);
		if (
			!stat.isDirectory() ||
			!ownedBy(owner, stat.uid) ||
			(groups && !ownedBy(groups, stat.gid)) ||
			!modes.includes(stat.mode & 0o777)
		)
			throw unavailable();
		if (readOnly) assertNoWrite(path, true);
		return stat;
	} catch {
		throw unavailable();
	}
}

function assertNoWrite(path, directory) {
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

function readPinned(path, limit, owner, modes, readOnly = false, groups) {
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
			before.nlink !== 1 ||
			!ownedBy(owner, before.uid) ||
			(groups && !ownedBy(groups, before.gid)) ||
			!modes.includes(before.mode & 0o777) ||
			before.size < 1 ||
			before.size > limit
		)
			throw unavailable();
		if (readOnly) assertNoWrite(path, false);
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

function writeExclusive(path, bytes, owner, mode = 0o400) {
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

function fsyncDirectory(path) {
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

function canonicalBytes(value) {
	return Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
}

function exactSourceEntries(directory) {
	const expected = Object.values(sourceNames).sort().join("\0");
	if (readdirSync(directory).sort().join("\0") !== expected)
		throw unavailable();
}

function exactArchiveEntries(directory) {
	if (readdirSync(directory).sort().join("\0") !== exactEntries.join("\0"))
		throw unavailable();
}

function referenceFrom(handoff, handoffSha256) {
	return Object.freeze({
		version: 1,
		protocol: "OPERATIONAL_RECOVERY_ARCHIVE_REFERENCE_CLOSED_V1",
		archiveId: handoff.archiveId,
		handoffSha256,
	});
}

function inspectReference(bytes) {
	const value = canonical(bytes, referenceFields, 4096);
	if (
		value.version !== 1 ||
		value.protocol !== "OPERATIONAL_RECOVERY_ARCHIVE_REFERENCE_CLOSED_V1" ||
		!archiveIdPattern.test(value.archiveId ?? "") ||
		!digest.test(value.handoffSha256 ?? "")
	)
		throw unavailable();
	return value;
}

function inspectManifest(bytes) {
	const value = canonical(bytes, manifestFields, 16_384);
	assertIdentity({
		...value,
		rootDigest: "0".repeat(64),
		bindingDigest: "0".repeat(64),
	});
	if (
		value.protocol !== "OPERATIONAL_RECOVERY_ARCHIVE_MANIFEST_CLOSED_V1" ||
		!archiveIdPattern.test(value.archiveId ?? "") ||
		!digest.test(value.inventoryManifestSha256 ?? "") ||
		!Number.isSafeInteger(value.mainSize) ||
		value.mainSize < 1 ||
		!Number.isSafeInteger(value.spoolSize) ||
		value.spoolSize < 1
	)
		throw unavailable();
	return value;
}

function inspectHandoff(bytes) {
	const value = canonical(bytes, handoffFields, 16_384);
	if (
		value.version !== 1 ||
		value.protocol !== "OPERATIONAL_RECOVERY_ARCHIVE_HANDOFF_CLOSED_V1" ||
		!archiveIdPattern.test(value.archiveId ?? "") ||
		![
			"installationId",
			"storeId",
			"generationId",
			"epochId",
			"policyVersion",
		].every((field) => id.test(value[field] ?? "")) ||
		![
			"inventoryManifestSha256",
			"mainSha256",
			"spoolSha256",
			"dirtySha256",
			"archiveManifestSha256",
			"archiveSealedSha256",
		].every((field) => digest.test(value[field] ?? ""))
	)
		throw unavailable();
	return value;
}

function loadState(config, reference, credentialState) {
	const rootStat = inspectDirectory(config.archiveRoot, config.owner, [0o700]);
	const directory = join(config.archiveRoot, reference.archiveId);
	const directoryStat = inspectDirectory(directory, config.owner, [0o700]);
	exactArchiveEntries(directory);
	const entries = Object.freeze({
		main: readPinned(
			join(directory, names.main),
			536_870_912,
			config.owner,
			[0o400],
		),
		spool: readPinned(
			join(directory, names.spool),
			536_870_912,
			config.owner,
			[0o400],
		),
		dirty: readPinned(
			join(directory, names.dirty),
			4096,
			config.owner,
			[0o400],
		),
		inventory: readPinned(
			join(directory, names.inventory),
			65_536,
			config.owner,
			[0o400],
		),
		manifest: readPinned(
			join(directory, names.manifest),
			65_536,
			config.owner,
			[0o400],
		),
		handoff: readPinned(
			join(directory, names.handoff),
			65_536,
			config.owner,
			[0o400],
		),
		sealed: readPinned(
			join(directory, names.sealed),
			4096,
			config.owner,
			[0o400],
		),
	});
	const inodeKeys = Object.values(entries).map(
		(entry) => `${entry.stat.dev}:${entry.stat.ino}`,
	);
	if (new Set(inodeKeys).size !== inodeKeys.length) throw unavailable();
	const inventory = canonical(entries.inventory.bytes, inventoryFields, 65_536);
	assertIdentity(inventory);
	const manifest = inspectManifest(entries.manifest.bytes);
	const handoff = inspectHandoff(entries.handoff.bytes);
	if (
		entries.handoff.sha256 !== reference.handoffSha256 ||
		entries.sealed.sha256 !== sealedSha256 ||
		!entries.sealed.bytes.equals(sealedBytes) ||
		manifest.archiveId !== reference.archiveId ||
		handoff.archiveId !== reference.archiveId ||
		handoff.archiveManifestSha256 !== entries.manifest.sha256 ||
		handoff.archiveSealedSha256 !== entries.sealed.sha256 ||
		manifest.inventoryManifestSha256 !== entries.inventory.sha256 ||
		handoff.inventoryManifestSha256 !== entries.inventory.sha256 ||
		manifest.mainSha256 !== entries.main.sha256 ||
		manifest.spoolSha256 !== entries.spool.sha256 ||
		manifest.dirtySha256 !== entries.dirty.sha256 ||
		manifest.mainSize !== entries.main.stat.size ||
		manifest.spoolSize !== entries.spool.stat.size ||
		[
			"installationId",
			"storeId",
			"generationId",
			"epochId",
			"policyVersion",
			"mainSha256",
			"spoolSha256",
			"dirtySha256",
		].some(
			(field) =>
				manifest[field] !== handoff[field] ||
				manifest[field] !== inventory[field],
		)
	)
		throw unavailable();
	return Object.freeze({
		config,
		reference,
		rootStat,
		directory,
		directoryStat,
		entries,
		inventory,
		manifest,
		handoff,
		credentialState,
		used: false,
	});
}

function revalidate(state) {
	if (
		!sameDirectoryIdentity(
			state.rootStat,
			lstatSync(state.config.archiveRoot),
		) ||
		!sameStat(state.directoryStat, lstatSync(state.directory))
	)
		throw unavailable();
	exactArchiveEntries(state.directory);
	if (state.credentialState) {
		if (
			!sameStat(
				state.credentialState.directoryStat,
				lstatSync(state.config.credentialDirectory),
			)
		)
			throw unavailable();
		const reference = readPinned(
			join(state.config.credentialDirectory, names.reference),
			4096,
			state.config.credentialOwner ?? state.config.owner,
			[0o400],
			true,
			state.config.credentialGroup,
		);
		if (
			!sameStat(reference.stat, state.credentialState.reference.stat) ||
			reference.sha256 !== state.credentialState.reference.sha256
		)
			throw unavailable();
	}
	for (const [key, name, limit] of [
		["main", names.main, 536_870_912],
		["spool", names.spool, 536_870_912],
		["dirty", names.dirty, 4096],
		["inventory", names.inventory, 65_536],
		["manifest", names.manifest, 65_536],
		["handoff", names.handoff, 65_536],
		["sealed", names.sealed, 4096],
	]) {
		const current = readPinned(
			join(state.directory, name),
			limit,
			state.config.owner,
			[0o400],
		);
		if (
			!sameStat(current.stat, state.entries[key].stat) ||
			current.sha256 !== state.entries[key].sha256
		)
			throw unavailable();
	}
}

function emit(state) {
	const capability = Object.freeze(Object.create(null));
	capabilities.set(capability, { state, used: false });
	return capability;
}

function createArchive(config) {
	const rootBefore = inspectDirectory(
		config.archiveRoot,
		config.owner,
		[0o700],
	);
	const sourceBefore = inspectDirectory(
		config.sourceDirectory,
		config.owner,
		[0o500],
		true,
	);
	exactSourceEntries(config.sourceDirectory);
	const source = Object.freeze({
		main: readPinned(
			join(config.sourceDirectory, sourceNames.main),
			536_870_912,
			config.owner,
			[0o400],
			true,
		),
		spool: readPinned(
			join(config.sourceDirectory, sourceNames.spool),
			536_870_912,
			config.owner,
			[0o400],
			true,
		),
		dirty: readPinned(
			join(config.sourceDirectory, sourceNames.dirty),
			4096,
			config.owner,
			[0o400],
			true,
		),
		inventory: readPinned(
			join(config.sourceDirectory, sourceNames.inventory),
			65_536,
			config.owner,
			[0o400],
			true,
		),
	});
	const sourceInodes = Object.values(source).map(
		(entry) => `${entry.stat.dev}:${entry.stat.ino}`,
	);
	if (new Set(sourceInodes).size !== sourceInodes.length) throw unavailable();
	const inventory = canonical(source.inventory.bytes, inventoryFields, 65_536);
	assertIdentity(inventory);
	if (
		inventory.mainSha256 !== source.main.sha256 ||
		inventory.spoolSha256 !== source.spool.sha256 ||
		inventory.dirtySha256 !== source.dirty.sha256
	)
		throw unavailable();
	const directory = mkdtempSync(join(config.archiveRoot, "archive-"));
	chmodSync(directory, 0o700);
	const archiveId = basename(directory);
	if (!archiveIdPattern.test(archiveId)) throw unavailable();
	const created = Object.create(null);
	for (const [key, name] of [
		["main", names.main],
		["spool", names.spool],
		["dirty", names.dirty],
		["inventory", names.inventory],
	])
		created[key] = writeExclusive(
			join(directory, name),
			source[key].bytes,
			config.owner,
		);
	const manifest = Object.freeze({
		version: 1,
		protocol: "OPERATIONAL_RECOVERY_ARCHIVE_MANIFEST_CLOSED_V1",
		archiveId,
		installationId: inventory.installationId,
		storeId: inventory.storeId,
		generationId: inventory.generationId,
		epochId: inventory.epochId,
		policyVersion: inventory.policyVersion,
		inventoryManifestSha256: source.inventory.sha256,
		mainSha256: source.main.sha256,
		spoolSha256: source.spool.sha256,
		dirtySha256: source.dirty.sha256,
		mainSize: source.main.stat.size,
		spoolSize: source.spool.stat.size,
	});
	const manifestBytes = canonicalBytes(manifest);
	created.manifest = writeExclusive(
		join(directory, names.manifest),
		manifestBytes,
		config.owner,
	);
	const handoff = Object.freeze({
		version: 1,
		protocol: "OPERATIONAL_RECOVERY_ARCHIVE_HANDOFF_CLOSED_V1",
		archiveId,
		installationId: inventory.installationId,
		storeId: inventory.storeId,
		generationId: inventory.generationId,
		epochId: inventory.epochId,
		policyVersion: inventory.policyVersion,
		inventoryManifestSha256: source.inventory.sha256,
		mainSha256: source.main.sha256,
		spoolSha256: source.spool.sha256,
		dirtySha256: source.dirty.sha256,
		archiveManifestSha256: sha256(manifestBytes),
		archiveSealedSha256: sealedSha256,
	});
	const handoffBytes = canonicalBytes(handoff);
	created.handoff = writeExclusive(
		join(directory, names.handoff),
		handoffBytes,
		config.owner,
	);
	// Persist every predecessor before the final marker can exist.
	fsyncDirectory(directory);
	if (
		!sameDirectoryIdentity(rootBefore, lstatSync(config.archiveRoot)) ||
		!sameStat(sourceBefore, lstatSync(config.sourceDirectory))
	)
		throw unavailable();
	exactSourceEntries(config.sourceDirectory);
	for (const [key, name] of Object.entries(sourceNames)) {
		const current = readPinned(
			join(config.sourceDirectory, name),
			key === "main" || key === "spool" ? 536_870_912 : 65_536,
			config.owner,
			[0o400],
			true,
		);
		if (
			!sameStat(current.stat, source[key].stat) ||
			current.sha256 !== source[key].sha256
		)
			throw unavailable();
	}
	// The seal is deliberately the final file. A crash or failed source
	// revalidation before this point leaves a non-loadable archive.
	created.sealed = writeExclusive(
		join(directory, names.sealed),
		sealedBytes,
		config.owner,
	);
	fsyncDirectory(directory);
	fsyncDirectory(config.archiveRoot);
	const reference = referenceFrom(handoff, sha256(handoffBytes));
	const state = loadState(config, reference);
	for (const key of [
		"main",
		"spool",
		"dirty",
		"inventory",
		"manifest",
		"handoff",
		"sealed",
	]) {
		if (!sameStat(state.entries[key].stat, created[key])) throw unavailable();
	}
	for (const key of ["main", "spool", "dirty", "inventory"]) {
		if (
			state.entries[key].stat.dev === source[key].stat.dev &&
			state.entries[key].stat.ino === source[key].stat.ino
		)
			throw unavailable();
	}
	return emit(state);
}

function load(config) {
	const directoryStat = inspectDirectory(
		config.credentialDirectory,
		config.credentialOwner ?? config.owner,
		[0o500],
		true,
		config.credentialGroup,
	);
	const referenceInput = readPinned(
		join(config.credentialDirectory, names.reference),
		4096,
		config.credentialOwner ?? config.owner,
		[0o400],
		true,
		config.credentialGroup,
	);
	return emit(
		loadState(config, inspectReference(referenceInput.bytes), {
			directoryStat,
			reference: referenceInput,
		}),
	);
}

function testConfig(value, fields) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
	const config = capture(value, fields);
	if (
		!Object.values(config).every(
			(entry) => typeof entry === "string" && entry.startsWith("/"),
		)
	)
		throw unavailable();
	const owner = process.geteuid?.() ?? process.getuid?.();
	const group = process.getegid?.() ?? process.getgid?.();
	if (
		!Number.isSafeInteger(owner) ||
		owner < 0 ||
		!Number.isSafeInteger(group) ||
		group < 0
	)
		throw unavailable();
	return Object.freeze({
		...config,
		owner,
		credentialOwner: Object.freeze([owner]),
		credentialGroup: Object.freeze([group]),
	});
}

export function createOperationalRecoveryHistoricalArchiveFixture(config) {
	try {
		return createArchive(testConfig(config, createFields));
	} catch {
		throw unavailable();
	}
}

export function loadOperationalRecoveryHistoricalArchiveFixture(config) {
	try {
		return load(testConfig(config, loadFields));
	} catch {
		throw unavailable();
	}
}

function productionConfig() {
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
	return Object.freeze({
		...fixed,
		owner: process.geteuid(),
		credentialOwner: Object.freeze([0, process.geteuid()]),
		credentialGroup: Object.freeze([0, process.getegid()]),
	});
}

export function loadOperationalRecoveryHistoricalArchive() {
	try {
		return load(productionConfig());
	} catch {
		throw unavailable();
	}
}

export function claimOperationalRecoveryHistoricalArchive(capability) {
	const wrapper = capabilities.get(capability);
	if (!wrapper || wrapper.used) throw unavailable();
	wrapper.used = true;
	try {
		revalidate(wrapper.state);
	} catch {
		throw unavailable();
	}
	const session = Object.freeze(Object.create(null));
	sessions.set(session, { state: wrapper.state, used: false });
	return session;
}

export function inspectOperationalRecoveryHistoricalArchive(session) {
	const wrapper = sessions.get(session);
	if (!wrapper || wrapper.used) throw unavailable();
	wrapper.used = true;
	sessions.delete(session);
	try {
		revalidate(wrapper.state);
	} catch {
		throw unavailable();
	}
	const { reference, handoff, entries } = wrapper.state;
	return Object.freeze({
		protocol: handoff.protocol,
		archiveId: handoff.archiveId,
		installationId: handoff.installationId,
		storeId: handoff.storeId,
		generationId: handoff.generationId,
		epochId: handoff.epochId,
		policyVersion: handoff.policyVersion,
		inventoryManifestSha256: handoff.inventoryManifestSha256,
		archiveManifestSha256: handoff.archiveManifestSha256,
		archiveHandoffSha256: reference.handoffSha256,
		mainSha256: handoff.mainSha256,
		spoolSha256: handoff.spoolSha256,
		dirtySha256: handoff.dirtySha256,
		archiveSealedSha256: handoff.archiveSealedSha256,
		referenceBytes: canonicalBytes(reference),
		handoffBytes: Buffer.from(entries.handoff.bytes),
		historicalArchiveSealed: true,
		preReplayCopyIdentityVerified: false,
		...gates,
	});
}

// Internal bridge for the replay V2 engine. The production wrapper never
// re-exports these functions. It releases byte copies, never paths or SQLite
// handles, and keeps the archive pinned until the replay workspace is sealed.
export function claimOperationalRecoveryHistoricalArchiveForReplay(session) {
	const wrapper = sessions.get(session);
	if (!wrapper || wrapper.used) throw unavailable();
	wrapper.used = true;
	sessions.delete(session);
	try {
		revalidate(wrapper.state);
	} catch {
		throw unavailable();
	}
	const capability = Object.freeze(Object.create(null));
	replaySources.set(capability, {
		state: wrapper.state,
		opened: false,
		copied: false,
		closed: false,
		buffers: undefined,
	});
	return capability;
}

export function openOperationalRecoveryHistoricalArchiveForReplay(capability) {
	const source = replaySources.get(capability);
	if (!source || source.opened || source.closed) throw unavailable();
	source.opened = true;
	try {
		revalidate(source.state);
		const buffers = Object.freeze({
			main: Buffer.from(source.state.entries.main.bytes),
			spool: Buffer.from(source.state.entries.spool.bytes),
			dirty: Buffer.from(source.state.entries.dirty.bytes),
			inventory: Buffer.from(source.state.entries.inventory.bytes),
			reference: Buffer.from(
				canonicalBytes(
					referenceFrom(
						source.state.handoff,
						source.state.reference.handoffSha256,
					),
				),
			),
			handoff: Buffer.from(source.state.entries.handoff.bytes),
		});
		source.buffers = buffers;
		return Object.freeze({
			bytes: buffers,
			identity: Object.freeze({
				archiveId: source.state.handoff.archiveId,
				installationId: source.state.handoff.installationId,
				storeId: source.state.handoff.storeId,
				generationId: source.state.handoff.generationId,
				epochId: source.state.handoff.epochId,
				policyVersion: source.state.handoff.policyVersion,
				bindingDigest: source.state.inventory.bindingDigest,
			}),
			hashes: Object.freeze({
				archiveHandoffSha256: source.state.reference.handoffSha256,
				archiveManifestSha256: source.state.handoff.archiveManifestSha256,
				archiveSealedSha256: source.state.handoff.archiveSealedSha256,
				inventoryManifestSha256: source.state.handoff.inventoryManifestSha256,
				mainSha256: source.state.handoff.mainSha256,
				spoolSha256: source.state.handoff.spoolSha256,
				dirtySha256: source.state.handoff.dirtySha256,
			}),
		});
	} catch {
		if (source.buffers)
			for (const bytes of Object.values(source.buffers)) bytes.fill(0);
		source.closed = true;
		replaySources.delete(capability);
		throw unavailable();
	}
}

export function sealOperationalRecoveryHistoricalArchiveReplayCopy(capability) {
	const source = replaySources.get(capability);
	if (!source || !source.opened || source.copied || source.closed)
		throw unavailable();
	try {
		revalidate(source.state);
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
			replaySources.delete(capability);
		}
	}
}

export function assertOperationalRecoveryHistoricalArchiveReplaySource(
	capability,
) {
	const source = replaySources.get(capability);
	if (!source || !source.copied || source.closed) throw unavailable();
	try {
		revalidate(source.state);
		return true;
	} catch {
		throw unavailable();
	}
}

export function closeOperationalRecoveryHistoricalArchiveReplaySource(
	capability,
) {
	const source = replaySources.get(capability);
	if (!source || source.closed) throw unavailable();
	source.closed = true;
	if (source.buffers)
		for (const bytes of Object.values(source.buffers)) bytes.fill(0);
	source.buffers = undefined;
	replaySources.delete(capability);
}

export function operationalRecoveryArchiveProductionIdentity() {
	return Object.freeze({ ...fixed, unit });
}
