// Test-only descendant candidate for a future genesis installer. It consumes a
// sealed generation-copy package through a branded one-shot bridge, copies both
// stores into fresh inodes and seals only the still-closed installation input.
// It never mutates the predecessor and does not install or validate a genesis.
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
	writeSync,
} from "node:fs";
import { basename, join, sep } from "node:path";
import { capturePlainData } from "../plain-data.mjs";
import { openOperationalRecoveryGenerationPackageV2ForInstallationFixture } from "./operational-recovery-generation-package-v2.mjs";

const unavailable = () =>
	new Error("operational recovery generation install candidate v2 unavailable");
const hash = /^[a-f0-9]{64}$/;
const candidateIdPattern = /^generation-install-v2-[A-Za-z0-9_-]{6,64}$/;
const predecessorIdPattern = /^generation-v2-[A-Za-z0-9_-]{6,64}$/;
const stagingIdPattern = /^staging-v2-[A-Za-z0-9_-]{6,64}$/;
const archiveIdPattern = /^archive-[A-Za-z0-9_-]{6,64}$/;
const workspaceIdPattern = /^recovery-v2-[A-Za-z0-9_-]{6,64}$/;
const configFields = Object.freeze([
	"predecessorSource",
	"installationRoot",
	"crashAfter",
]);
const claimFields = Object.freeze([
	"version",
	"protocol",
	"candidateId",
	"predecessorPackageId",
	"predecessorReferenceSha256",
	"predecessorSealedSha256",
	"stagingId",
	"stagingSealedSha256",
	"archiveId",
	"workspaceId",
]);
const lineageFields = Object.freeze([
	"version",
	"protocol",
	"candidateId",
	"predecessorPackageId",
	"predecessorReferenceSha256",
	"predecessorSealedSha256",
	"stagingId",
	"stagingSealedSha256",
	"archiveId",
	"workspaceId",
	"sourceMainSha256",
	"sourceSpoolSha256",
	"candidateMainSha256",
	"candidateSpoolSha256",
	"sourceMainDevice",
	"sourceMainInode",
	"sourceSpoolDevice",
	"sourceSpoolInode",
	"candidateMainDevice",
	"candidateMainInode",
	"candidateSpoolDevice",
	"candidateSpoolInode",
	"generationGenesesInstalled",
]);
const sealFields = Object.freeze([
	"version",
	"protocol",
	"candidateId",
	"claimSha256",
	"predecessorReferenceSha256",
	"lineageSha256",
	"mainSha256",
	"spoolSha256",
	"dirtySha256",
	"genesisInstallationRequiredSha256",
	"coldReopenRequiredSha256",
	"reconciliationRequiredSha256",
	"authorityFinalizationRequiredSha256",
	"generationGenesesInstalled",
]);
const referenceFields = Object.freeze([
	"version",
	"protocol",
	"candidateId",
	"sealedSha256",
]);
const names = Object.freeze({
	main: "main.sqlite",
	spool: "spool.sqlite",
	claim: "generation-install.claimed",
	predecessor: "predecessor-generation-ref.json",
	lineage: "generation-install-lineage-v2.json",
	dirty: "generation-install.dirty",
	genesis: "genesis-installation.required",
	cold: "cold-reopen.required",
	reconciliation: "reconciliation.required",
	authority: "authority-finalization.required",
	sealed: "generation-install-candidate.sealed",
});
const expectedNames = Object.freeze(Object.values(names).sort());
const markerBytes = Object.freeze({
	dirty: Buffer.from("POSTA_RECOVERY_GENERATION_INSTALL_DIRTY_V2\n"),
	genesis: Buffer.from("POSTA_RECOVERY_GENESIS_INSTALLATION_REQUIRED_V2\n"),
	cold: Buffer.from("POSTA_RECOVERY_GENERATION_COLD_REOPEN_REQUIRED_V2\n"),
	reconciliation: Buffer.from("POSTA_RECOVERY_RECONCILIATION_REQUIRED_V2\n"),
	authority: Buffer.from("POSTA_RECOVERY_AUTHORITY_FINALIZATION_REQUIRED_V2\n"),
});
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
	production: false,
	productionReady: false,
});
const capabilities = new WeakMap();
const sessions = new WeakMap();
const genesisInstallationSources = new WeakMap();
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value, fields) =>
	Buffer.from(
		`${JSON.stringify(Object.fromEntries(fields.map((field) => [field, value[field]])))}\n`,
	);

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

function stable(left, right) {
	return [
		"dev",
		"ino",
		"uid",
		"gid",
		"mode",
		"nlink",
		"size",
		"mtimeMs",
		"ctimeMs",
	].every((field) => left[field] === right[field]);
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
	return Object.freeze({ uid, stat });
}

function writeExclusive(path, bytes, uid, mode) {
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
		return stat;
	} catch {
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function readPinned(path, limit, uid, mode) {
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
		if (!stable(before, fstatSync(fd)) || !stable(before, lstatSync(path)))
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

function maybeCrash(point, selected) {
	if (point === selected) throw unavailable();
}

function inside(path, ancestor) {
	return path === ancestor || path.startsWith(`${ancestor}${sep}`);
}

function assertSource(opened) {
	if (
		opened?.protocol !==
			"OPERATIONAL_RECOVERY_GENERATION_INSTALLATION_FIXTURE_SOURCE_V2" ||
		!Buffer.isBuffer(opened.referenceBytes) ||
		!Buffer.isBuffer(opened.mainBytes) ||
		!Buffer.isBuffer(opened.spoolBytes) ||
		opened.predecessor?.protocol !==
			"OPERATIONAL_RECOVERY_GENERATION_PACKAGE_CLOSED_V2" ||
		!predecessorIdPattern.test(opened.predecessor.generationPackageId ?? "") ||
		!hash.test(opened.predecessor.sealedSha256 ?? "") ||
		opened.predecessor.generationPackageMaterialized !== true ||
		opened.predecessor.generationGenesesInstalled !== false ||
		opened.predecessor.generationPackageBound !== false ||
		opened.predecessor.generationColdReopened !== false ||
		Object.keys(gates).some((gate) => opened[gate] !== false) ||
		![opened.source?.mainSha256, opened.source?.spoolSha256].every((value) =>
			hash.test(value ?? ""),
		) ||
		!stagingIdPattern.test(opened.lineage?.stagingId ?? "") ||
		!hash.test(opened.lineage?.stagingSealedSha256 ?? "") ||
		!archiveIdPattern.test(opened.lineage?.archiveId ?? "") ||
		!workspaceIdPattern.test(opened.lineage?.workspaceId ?? "") ||
		!Array.isArray(opened.protectedPaths) ||
		opened.protectedPaths.length !== 4 ||
		opened.protectedPaths.some(
			(path) =>
				typeof path !== "string" ||
				!path.startsWith("/") ||
				realpathSync(path) !== path,
		)
	)
		throw unavailable();
}

function assertState(state) {
	if (
		realpathSync(state.directory) !== state.directory ||
		!lstatSync(state.directory).isDirectory() ||
		lstatSync(state.directory).uid !== state.uid ||
		(lstatSync(state.directory).mode & 0o777) !== 0o700 ||
		readdirSync(state.directory).sort().join("\0") !== expectedNames.join("\0")
	)
		throw unavailable();
	for (const [key, limit, mode] of [
		["main", 536_870_912, 0o600],
		["spool", 536_870_912, 0o600],
		["claim", 65_536, 0o400],
		["predecessor", 65_536, 0o400],
		["lineage", 65_536, 0o400],
		["dirty", 4096, 0o400],
		["genesis", 4096, 0o400],
		["cold", 4096, 0o400],
		["reconciliation", 4096, 0o400],
		["authority", 4096, 0o400],
		["sealed", 65_536, 0o400],
	]) {
		const current = readPinned(state.entries[key].path, limit, state.uid, mode);
		try {
			if (
				current.sha256 !== state.entries[key].sha256 ||
				!stable(current.stat, state.entries[key].stat)
			)
				throw unavailable();
		} finally {
			current.bytes.fill(0);
		}
	}
	for (const name of [names.main, names.spool])
		for (const suffix of ["-wal", "-shm", "-journal"])
			try {
				lstatSync(join(state.directory, `${name}${suffix}`));
				throw unavailable();
			} catch (error) {
				if (error?.code !== "ENOENT") throw unavailable();
			}
}

function publicResult(state) {
	return Object.freeze({
		protocol: "OPERATIONAL_RECOVERY_GENERATION_INSTALL_CANDIDATE_CLOSED_V2",
		candidateId: state.candidateId,
		predecessorPackageId: state.predecessorPackageId,
		referenceBytes: Buffer.from(state.referenceBytes),
		sealedSha256: state.entries.sealed.sha256,
		generationDescendantCandidateMaterialized: true,
		generationGenesesInstalled: false,
		generationPackageBound: false,
		generationColdReopened: false,
		...gates,
	});
}

export function prepareOperationalRecoveryGenerationInstallCandidateV2Fixture(
	input,
) {
	fixtureEnvironment();
	let opened;
	try {
		const config = capture(input, configFields);
		if (
			typeof config.installationRoot !== "string" ||
			!config.installationRoot.startsWith("/") ||
			!["", "claimed", "stores-copied", "predecessors-synced"].includes(
				config.crashAfter,
			)
		)
			throw unavailable();
		const root = inspectRoot(config.installationRoot);
		opened = openOperationalRecoveryGenerationPackageV2ForInstallationFixture(
			config.predecessorSource,
		);
		assertSource(opened);
		if (
			opened.protectedPaths.some((path) =>
				inside(config.installationRoot, path),
			)
		)
			throw unavailable();
		const directory = mkdtempSync(
			join(config.installationRoot, "generation-install-v2-"),
		);
		chmodSync(directory, 0o700);
		const candidateId = basename(directory);
		if (!candidateIdPattern.test(candidateId)) throw unavailable();
		const entries = {};
		const predecessorReferenceSha256 = sha256(opened.referenceBytes);
		const claim = Object.freeze({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_GENERATION_INSTALL_CLAIMED_CLOSED_V2",
			candidateId,
			predecessorPackageId: opened.predecessor.generationPackageId,
			predecessorReferenceSha256,
			predecessorSealedSha256: opened.predecessor.sealedSha256,
			stagingId: opened.lineage.stagingId,
			stagingSealedSha256: opened.lineage.stagingSealedSha256,
			archiveId: opened.lineage.archiveId,
			workspaceId: opened.lineage.workspaceId,
		});
		const claimBytes = canonical(claim, claimFields);
		entries.claim = {
			path: join(directory, names.claim),
			stat: writeExclusive(
				join(directory, names.claim),
				claimBytes,
				root.uid,
				0o400,
			),
			sha256: sha256(claimBytes),
		};
		entries.predecessor = {
			path: join(directory, names.predecessor),
			stat: writeExclusive(
				join(directory, names.predecessor),
				opened.referenceBytes,
				root.uid,
				0o400,
			),
			sha256: predecessorReferenceSha256,
		};
		syncDirectory(directory);
		syncDirectory(config.installationRoot);
		maybeCrash("claimed", config.crashAfter);
		for (const [key, filename, bytes] of [
			["main", names.main, opened.mainBytes],
			["spool", names.spool, opened.spoolBytes],
		])
			entries[key] = {
				path: join(directory, filename),
				stat: writeExclusive(join(directory, filename), bytes, root.uid, 0o600),
				sha256: sha256(bytes),
			};
		if (
			entries.main.sha256 !== opened.source.mainSha256 ||
			entries.spool.sha256 !== opened.source.spoolSha256 ||
			(String(entries.main.stat.dev) === opened.source.mainDevice &&
				String(entries.main.stat.ino) === opened.source.mainInode) ||
			(String(entries.spool.stat.dev) === opened.source.spoolDevice &&
				String(entries.spool.stat.ino) === opened.source.spoolInode)
		)
			throw unavailable();
		syncDirectory(directory);
		syncDirectory(config.installationRoot);
		maybeCrash("stores-copied", config.crashAfter);
		for (const key of [
			"dirty",
			"genesis",
			"cold",
			"reconciliation",
			"authority",
		])
			entries[key] = {
				path: join(directory, names[key]),
				stat: writeExclusive(
					join(directory, names[key]),
					markerBytes[key],
					root.uid,
					0o400,
				),
				sha256: sha256(markerBytes[key]),
			};
		const lineage = Object.freeze({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_GENERATION_INSTALL_LINEAGE_CLOSED_V2",
			candidateId,
			predecessorPackageId: opened.predecessor.generationPackageId,
			predecessorReferenceSha256,
			predecessorSealedSha256: opened.predecessor.sealedSha256,
			stagingId: opened.lineage.stagingId,
			stagingSealedSha256: opened.lineage.stagingSealedSha256,
			archiveId: opened.lineage.archiveId,
			workspaceId: opened.lineage.workspaceId,
			sourceMainSha256: opened.source.mainSha256,
			sourceSpoolSha256: opened.source.spoolSha256,
			candidateMainSha256: entries.main.sha256,
			candidateSpoolSha256: entries.spool.sha256,
			sourceMainDevice: opened.source.mainDevice,
			sourceMainInode: opened.source.mainInode,
			sourceSpoolDevice: opened.source.spoolDevice,
			sourceSpoolInode: opened.source.spoolInode,
			candidateMainDevice: String(entries.main.stat.dev),
			candidateMainInode: String(entries.main.stat.ino),
			candidateSpoolDevice: String(entries.spool.stat.dev),
			candidateSpoolInode: String(entries.spool.stat.ino),
			generationGenesesInstalled: false,
		});
		const lineageBytes = canonical(lineage, lineageFields);
		entries.lineage = {
			path: join(directory, names.lineage),
			stat: writeExclusive(
				join(directory, names.lineage),
				lineageBytes,
				root.uid,
				0o400,
			),
			sha256: sha256(lineageBytes),
		};
		syncDirectory(directory);
		syncDirectory(config.installationRoot);
		maybeCrash("predecessors-synced", config.crashAfter);
		const sealed = Object.freeze({
			version: 2,
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_INSTALL_CANDIDATE_SEALED_CLOSED_V2",
			candidateId,
			claimSha256: entries.claim.sha256,
			predecessorReferenceSha256: entries.predecessor.sha256,
			lineageSha256: entries.lineage.sha256,
			mainSha256: entries.main.sha256,
			spoolSha256: entries.spool.sha256,
			dirtySha256: entries.dirty.sha256,
			genesisInstallationRequiredSha256: entries.genesis.sha256,
			coldReopenRequiredSha256: entries.cold.sha256,
			reconciliationRequiredSha256: entries.reconciliation.sha256,
			authorityFinalizationRequiredSha256: entries.authority.sha256,
			generationGenesesInstalled: false,
		});
		const sealBytes = canonical(sealed, sealFields);
		entries.sealed = {
			path: join(directory, names.sealed),
			stat: writeExclusive(
				join(directory, names.sealed),
				sealBytes,
				root.uid,
				0o400,
			),
			sha256: sha256(sealBytes),
		};
		syncDirectory(directory);
		syncDirectory(config.installationRoot);
		const reference = Object.freeze({
			version: 2,
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_INSTALL_CANDIDATE_REFERENCE_CLOSED_V2",
			candidateId,
			sealedSha256: entries.sealed.sha256,
		});
		const state = Object.freeze({
			directory,
			uid: root.uid,
			candidateId,
			predecessorPackageId: opened.predecessor.generationPackageId,
			lineage: Object.freeze({ ...opened.lineage }),
			protectedPaths: Object.freeze([
				config.installationRoot,
				directory,
				...opened.protectedPaths,
			]),
			entries,
			referenceBytes: canonical(reference, referenceFields),
		});
		assertState(state);
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, state);
		return capability;
	} catch {
		throw unavailable();
	} finally {
		opened?.mainBytes.fill(0);
		opened?.spoolBytes.fill(0);
		opened?.referenceBytes.fill(0);
	}
}

export function claimOperationalRecoveryGenerationInstallCandidateV2Fixture(
	capability,
) {
	fixtureEnvironment();
	const state = capabilities.get(capability);
	if (!state) throw unavailable();
	capabilities.delete(capability);
	assertState(state);
	const session = Object.freeze(Object.create(null));
	sessions.set(session, state);
	return session;
}

export function inspectOperationalRecoveryGenerationInstallCandidateV2Fixture(
	session,
) {
	fixtureEnvironment();
	const state = sessions.get(session);
	if (!state) throw unavailable();
	sessions.delete(session);
	assertState(state);
	return publicResult(state);
}

// Test-only, one-shot bridge into the transactional genesis installer. It
// exposes pinned bytes plus protected predecessor roots to another closed
// fixture; the installer must create a further descendant outside every root.
export function claimOperationalRecoveryGenerationInstallCandidateV2ForGenesisFixture(
	capability,
) {
	fixtureEnvironment();
	const state = capabilities.get(capability);
	if (!state) throw unavailable();
	capabilities.delete(capability);
	assertState(state);
	const source = Object.freeze(Object.create(null));
	genesisInstallationSources.set(source, state);
	return source;
}

export function openOperationalRecoveryGenerationInstallCandidateV2ForGenesisFixture(
	source,
) {
	fixtureEnvironment();
	const state = genesisInstallationSources.get(source);
	if (!state) throw unavailable();
	genesisInstallationSources.delete(source);
	assertState(state);
	let main;
	let spool;
	try {
		main = readPinned(state.entries.main.path, 536_870_912, state.uid, 0o600);
		spool = readPinned(state.entries.spool.path, 536_870_912, state.uid, 0o600);
		if (
			main.sha256 !== state.entries.main.sha256 ||
			spool.sha256 !== state.entries.spool.sha256
		)
			throw unavailable();
		return Object.freeze({
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_INSTALLATION_FIXTURE_SOURCE_V2",
			candidateId: state.candidateId,
			predecessorPackageId: state.predecessorPackageId,
			lineage: state.lineage,
			protectedPaths: state.protectedPaths,
			mainBytes: main.bytes,
			spoolBytes: spool.bytes,
			mainDevice: String(main.stat.dev),
			mainInode: String(main.stat.ino),
			spoolDevice: String(spool.stat.dev),
			spoolInode: String(spool.stat.ino),
			mainSha256: main.sha256,
			spoolSha256: spool.sha256,
			sealedSha256: state.entries.sealed.sha256,
			generationGenesesInstalled: false,
			generationPackageBound: false,
			generationColdReopened: false,
			...gates,
		});
	} catch {
		main?.bytes.fill(0);
		spool?.bytes.fill(0);
		throw unavailable();
	}
}
