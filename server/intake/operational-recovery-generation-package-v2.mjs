// Test-only immutable generation package slice. It consumes a branded staging
// source, copies the two stores into new inodes and seals a closed package only
// after every predecessor is durable. It installs no genesis, publishes no
// reference and grants no authority, recovery, ACK, deletion or sending.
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
import { basename, join } from "node:path";
import { capturePlainData } from "../plain-data.mjs";
import { openOperationalRecoveryStagingV2ForGenerationFixture } from "./operational-recovery-stager-engine.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	new Error("operational recovery generation package v2 unavailable");
const hash = /^[a-f0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;
const packageIdPattern = /^generation-v2-[A-Za-z0-9_-]{6,64}$/;
const stagingIdPattern = /^staging-v2-[A-Za-z0-9_-]{6,64}$/;
const archiveIdPattern = /^archive-[A-Za-z0-9_-]{6,64}$/;
const workspaceIdPattern = /^recovery-v2-[A-Za-z0-9_-]{6,64}$/;
const configFields = Object.freeze([
	"stagingSource",
	"generationRoot",
	"crashAfter",
]);
const referenceFields = Object.freeze([
	"version",
	"protocol",
	"generationPackageId",
	"sealedSha256",
]);
const stagingReferenceFields = Object.freeze([
	"version",
	"protocol",
	"stagingId",
	"archiveId",
	"workspaceId",
	"archiveHandoffSha256",
	"replayFinalizedSha256",
	"sealedSha256",
]);
const claimFields = Object.freeze([
	"version",
	"protocol",
	"generationPackageId",
	"stagingId",
	"stagingReferenceSha256",
	"stagingSealedSha256",
]);
const linkFields = Object.freeze([
	"version",
	"protocol",
	"generationPackageId",
	"stagingId",
	"archiveId",
	"workspaceId",
	"stagingRoot",
	"stagingDirectory",
	"stagingReferenceSha256",
	"stagingSealedSha256",
	"stagingLinkSha256",
	"stagingManifestSha256",
	"sourceMainSha256",
	"sourceSpoolSha256",
	"generationMainSha256",
	"generationSpoolSha256",
	"sourceMainDevice",
	"sourceMainInode",
	"sourceSpoolDevice",
	"sourceSpoolInode",
	"generationMainDevice",
	"generationMainInode",
	"generationSpoolDevice",
	"generationSpoolInode",
	"generationGenesesInstalled",
]);
const manifestFields = Object.freeze([
	"version",
	"protocol",
	"generationPackageId",
	"claimSha256",
	"predecessorReferenceSha256",
	"linkSha256",
	"mainSha256",
	"spoolSha256",
	"dirtySha256",
	"reconciliationRequiredSha256",
	"authorityFinalizationRequiredSha256",
	"mainSize",
	"spoolSize",
]);
const sealFields = Object.freeze([
	"version",
	"protocol",
	"generationPackageId",
	"claimSha256",
	"predecessorReferenceSha256",
	"linkSha256",
	"manifestSha256",
	"mainSha256",
	"spoolSha256",
	"dirtySha256",
	"reconciliationRequiredSha256",
	"authorityFinalizationRequiredSha256",
]);
const names = Object.freeze({
	main: "main.sqlite",
	spool: "spool.sqlite",
	claim: "generation.claimed",
	predecessor: "predecessor-staging-ref.json",
	link: "generation-link-v2.json",
	manifest: "generation-manifest-v2.json",
	dirty: "generation.dirty",
	required: "reconciliation.required",
	authority: "authority-finalization.required",
	sealed: "generation.sealed",
});
const expectedNames = Object.freeze(Object.values(names).sort());
const dirtyBytes = Buffer.from("POSTA_RECOVERY_GENERATION_DIRTY_V2\n");
const requiredBytes = Buffer.from(
	"POSTA_RECOVERY_RECONCILIATION_REQUIRED_V2\n",
);
const authorityBytes = Buffer.from(
	"POSTA_RECOVERY_AUTHORITY_FINALIZATION_REQUIRED_V2\n",
);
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
const installationFixtureSources = new WeakMap();

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonicalBytes = (value, fields) =>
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

function parseCanonical(bytes, fields, limit = 65_536) {
	let value;
	try {
		if (!Buffer.isBuffer(bytes) || bytes.length < 2 || bytes.length > limit)
			throw unavailable();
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

function publicResult(state) {
	return Object.freeze({
		protocol: "OPERATIONAL_RECOVERY_GENERATION_PACKAGE_CLOSED_V2",
		generationPackageId: state.generationPackageId,
		stagingId: state.link.stagingId,
		referenceBytes: Buffer.from(state.referenceBytes),
		sealedSha256: state.entries.sealed.sha256,
		historicalArtifactBindingVerified: true,
		preReplayCopyIdentityVerified: true,
		stagedCopyBound: true,
		generationPackageMaterialized: true,
		generationGenesesInstalled: false,
		generationPackageBound: false,
		generationColdReopened: false,
		...gates,
	});
}

function assertClosedSource(opened) {
	if (
		!opened ||
		opened.protocol !==
			"OPERATIONAL_RECOVERY_STAGING_GENERATION_FIXTURE_SOURCE_V2" ||
		!Buffer.isBuffer(opened.referenceBytes) ||
		!Buffer.isBuffer(opened.mainBytes) ||
		!Buffer.isBuffer(opened.spoolBytes) ||
		opened.staging?.protocol !== "OPERATIONAL_RECOVERY_STAGING_CLOSED_V2" ||
		opened.staging.historicalArtifactBindingVerified !== true ||
		opened.staging.preReplayCopyIdentityVerified !== true ||
		opened.staging.stagedCopyBound !== true ||
		Object.keys(gates).some((gate) => opened[gate] !== false) ||
		!hash.test(opened.source?.mainSha256 ?? "") ||
		!hash.test(opened.source?.spoolSha256 ?? "") ||
		!Array.isArray(opened.protectedPaths) ||
		opened.protectedPaths.length !== 2 ||
		opened.protectedPaths.some(
			(path) =>
				typeof path !== "string" ||
				!path.startsWith("/") ||
				realpathSync(path) !== path,
		) ||
		opened.protectedPaths[1] !==
			join(opened.protectedPaths[0], opened.staging.stagingId)
	)
		throw unavailable();
}

function buildState(root, directory, uid, entries, link, manifest, sealed) {
	const generationPackageId = basename(directory);
	const reference = Object.freeze({
		version: 2,
		protocol: "OPERATIONAL_RECOVERY_GENERATION_REFERENCE_CLOSED_V2",
		generationPackageId,
		sealedSha256: entries.sealed.sha256,
	});
	return Object.freeze({
		root,
		directory,
		uid,
		generationPackageId,
		entries,
		link,
		manifest,
		sealed,
		referenceBytes: canonicalBytes(reference, referenceFields),
	});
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
		["link", 65_536, 0o400],
		["manifest", 65_536, 0o400],
		["dirty", 4096, 0o400],
		["required", 4096, 0o400],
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

export function prepareOperationalRecoveryGenerationPackageV2Fixture(input) {
	fixtureEnvironment();
	let opened;
	try {
		const config = capture(input, configFields);
		if (
			typeof config.generationRoot !== "string" ||
			!config.generationRoot.startsWith("/") ||
			!["", "claimed", "stores-copied", "predecessors-synced"].includes(
				config.crashAfter,
			)
		)
			throw unavailable();
		const root = inspectRoot(config.generationRoot);
		opened = openOperationalRecoveryStagingV2ForGenerationFixture(
			config.stagingSource,
		);
		assertClosedSource(opened);
		const directory = mkdtempSync(
			join(config.generationRoot, "generation-v2-"),
		);
		chmodSync(directory, 0o700);
		const generationPackageId = basename(directory);
		if (!packageIdPattern.test(generationPackageId)) throw unavailable();
		const entries = {};
		const referenceSha256 = sha256(opened.referenceBytes);
		const claim = Object.freeze({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_GENERATION_CLAIMED_CLOSED_V2",
			generationPackageId,
			stagingId: opened.staging.stagingId,
			stagingReferenceSha256: referenceSha256,
			stagingSealedSha256: opened.staging.sealedSha256,
		});
		const claimBytes = canonicalBytes(claim, claimFields);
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
			sha256: referenceSha256,
		};
		syncDirectory(directory);
		syncDirectory(config.generationRoot);
		maybeCrash("claimed", config.crashAfter);
		entries.main = {
			path: join(directory, names.main),
			stat: writeExclusive(
				join(directory, names.main),
				opened.mainBytes,
				root.uid,
				0o600,
			),
			sha256: sha256(opened.mainBytes),
		};
		entries.spool = {
			path: join(directory, names.spool),
			stat: writeExclusive(
				join(directory, names.spool),
				opened.spoolBytes,
				root.uid,
				0o600,
			),
			sha256: sha256(opened.spoolBytes),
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
		syncDirectory(config.generationRoot);
		maybeCrash("stores-copied", config.crashAfter);
		for (const [key, filename, bytes] of [
			["dirty", names.dirty, dirtyBytes],
			["required", names.required, requiredBytes],
			["authority", names.authority, authorityBytes],
		])
			entries[key] = {
				path: join(directory, filename),
				stat: writeExclusive(join(directory, filename), bytes, root.uid, 0o400),
				sha256: sha256(bytes),
			};
		const link = Object.freeze({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_GENERATION_LINK_CLOSED_V2",
			generationPackageId,
			stagingId: opened.staging.stagingId,
			archiveId: opened.staging.archiveId,
			workspaceId: opened.staging.workspaceId,
			stagingRoot: opened.protectedPaths[0],
			stagingDirectory: opened.protectedPaths[1],
			stagingReferenceSha256: referenceSha256,
			stagingSealedSha256: opened.staging.sealedSha256,
			stagingLinkSha256: opened.staging.linkSha256,
			stagingManifestSha256: opened.staging.manifestSha256,
			sourceMainSha256: opened.source.mainSha256,
			sourceSpoolSha256: opened.source.spoolSha256,
			generationMainSha256: entries.main.sha256,
			generationSpoolSha256: entries.spool.sha256,
			sourceMainDevice: opened.source.mainDevice,
			sourceMainInode: opened.source.mainInode,
			sourceSpoolDevice: opened.source.spoolDevice,
			sourceSpoolInode: opened.source.spoolInode,
			generationMainDevice: String(entries.main.stat.dev),
			generationMainInode: String(entries.main.stat.ino),
			generationSpoolDevice: String(entries.spool.stat.dev),
			generationSpoolInode: String(entries.spool.stat.ino),
			generationGenesesInstalled: false,
		});
		const linkBytes = canonicalBytes(link, linkFields);
		entries.link = {
			path: join(directory, names.link),
			stat: writeExclusive(
				join(directory, names.link),
				linkBytes,
				root.uid,
				0o400,
			),
			sha256: sha256(linkBytes),
		};
		const manifest = Object.freeze({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_GENERATION_MANIFEST_CLOSED_V2",
			generationPackageId,
			claimSha256: entries.claim.sha256,
			predecessorReferenceSha256: entries.predecessor.sha256,
			linkSha256: entries.link.sha256,
			mainSha256: entries.main.sha256,
			spoolSha256: entries.spool.sha256,
			dirtySha256: entries.dirty.sha256,
			reconciliationRequiredSha256: entries.required.sha256,
			authorityFinalizationRequiredSha256: entries.authority.sha256,
			mainSize: String(entries.main.stat.size),
			spoolSize: String(entries.spool.stat.size),
		});
		const manifestBytes = canonicalBytes(manifest, manifestFields);
		entries.manifest = {
			path: join(directory, names.manifest),
			stat: writeExclusive(
				join(directory, names.manifest),
				manifestBytes,
				root.uid,
				0o400,
			),
			sha256: sha256(manifestBytes),
		};
		syncDirectory(directory);
		syncDirectory(config.generationRoot);
		maybeCrash("predecessors-synced", config.crashAfter);
		const sealed = Object.freeze({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_GENERATION_SEALED_CLOSED_V2",
			generationPackageId,
			claimSha256: entries.claim.sha256,
			predecessorReferenceSha256: entries.predecessor.sha256,
			linkSha256: entries.link.sha256,
			manifestSha256: entries.manifest.sha256,
			mainSha256: entries.main.sha256,
			spoolSha256: entries.spool.sha256,
			dirtySha256: entries.dirty.sha256,
			reconciliationRequiredSha256: entries.required.sha256,
			authorityFinalizationRequiredSha256: entries.authority.sha256,
		});
		const sealBytes = canonicalBytes(sealed, sealFields);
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
		syncDirectory(config.generationRoot);
		const state = buildState(
			config.generationRoot,
			directory,
			root.uid,
			entries,
			link,
			manifest,
			sealed,
		);
		assertState(state);
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, { state, used: false });
		return capability;
	} catch {
		throw unavailable();
	} finally {
		opened?.mainBytes.fill(0);
		opened?.spoolBytes.fill(0);
		opened?.referenceBytes.fill(0);
	}
}

export function loadOperationalRecoveryGenerationPackageV2Fixture(input) {
	fixtureEnvironment();
	const loaded = [];
	try {
		const config = capture(input, ["generationRoot", "referenceBytes"]);
		if (
			typeof config.generationRoot !== "string" ||
			!config.generationRoot.startsWith("/") ||
			!Buffer.isBuffer(config.referenceBytes)
		)
			throw unavailable();
		const root = inspectRoot(config.generationRoot);
		const reference = parseCanonical(
			config.referenceBytes,
			referenceFields,
			4096,
		);
		if (
			reference.version !== 2 ||
			reference.protocol !==
				"OPERATIONAL_RECOVERY_GENERATION_REFERENCE_CLOSED_V2" ||
			!packageIdPattern.test(reference.generationPackageId ?? "") ||
			!hash.test(reference.sealedSha256 ?? "")
		)
			throw unavailable();
		const directory = join(
			config.generationRoot,
			reference.generationPackageId,
		);
		const entries = {};
		for (const [key, limit, mode] of [
			["main", 536_870_912, 0o600],
			["spool", 536_870_912, 0o600],
			["claim", 65_536, 0o400],
			["predecessor", 65_536, 0o400],
			["link", 65_536, 0o400],
			["manifest", 65_536, 0o400],
			["dirty", 4096, 0o400],
			["required", 4096, 0o400],
			["authority", 4096, 0o400],
			["sealed", 65_536, 0o400],
		]) {
			const read = readPinned(
				join(directory, names[key]),
				limit,
				root.uid,
				mode,
			);
			loaded.push(read.bytes);
			entries[key] = { path: join(directory, names[key]), ...read };
		}
		const claim = parseCanonical(loaded[2], claimFields);
		const predecessor = parseCanonical(loaded[3], stagingReferenceFields);
		const link = parseCanonical(loaded[4], linkFields);
		const manifest = parseCanonical(loaded[5], manifestFields);
		const sealed = parseCanonical(loaded[9], sealFields);
		if (
			claim.version !== 2 ||
			claim.protocol !== "OPERATIONAL_RECOVERY_GENERATION_CLAIMED_CLOSED_V2" ||
			!packageIdPattern.test(claim.generationPackageId ?? "") ||
			!stagingIdPattern.test(claim.stagingId ?? "") ||
			![claim.stagingReferenceSha256, claim.stagingSealedSha256].every(
				(value) => hash.test(value ?? ""),
			) ||
			claim.generationPackageId !== reference.generationPackageId ||
			predecessor.version !== 2 ||
			predecessor.protocol !==
				"OPERATIONAL_RECOVERY_STAGING_REFERENCE_CLOSED_V2" ||
			!stagingIdPattern.test(predecessor.stagingId ?? "") ||
			!archiveIdPattern.test(predecessor.archiveId ?? "") ||
			!workspaceIdPattern.test(predecessor.workspaceId ?? "") ||
			![
				predecessor.archiveHandoffSha256,
				predecessor.replayFinalizedSha256,
				predecessor.sealedSha256,
			].every((value) => hash.test(value ?? "")) ||
			link.version !== 2 ||
			link.protocol !== "OPERATIONAL_RECOVERY_GENERATION_LINK_CLOSED_V2" ||
			!packageIdPattern.test(link.generationPackageId ?? "") ||
			!stagingIdPattern.test(link.stagingId ?? "") ||
			!archiveIdPattern.test(link.archiveId ?? "") ||
			!workspaceIdPattern.test(link.workspaceId ?? "") ||
			typeof link.stagingRoot !== "string" ||
			typeof link.stagingDirectory !== "string" ||
			!link.stagingRoot.startsWith("/") ||
			!link.stagingDirectory.startsWith("/") ||
			realpathSync(link.stagingRoot) !== link.stagingRoot ||
			realpathSync(link.stagingDirectory) !== link.stagingDirectory ||
			link.stagingDirectory !== join(link.stagingRoot, link.stagingId) ||
			![
				link.stagingReferenceSha256,
				link.stagingSealedSha256,
				link.stagingLinkSha256,
				link.stagingManifestSha256,
				link.sourceMainSha256,
				link.sourceSpoolSha256,
				link.generationMainSha256,
				link.generationSpoolSha256,
			].every((value) => hash.test(value ?? "")) ||
			![
				link.sourceMainDevice,
				link.sourceMainInode,
				link.sourceSpoolDevice,
				link.sourceSpoolInode,
				link.generationMainDevice,
				link.generationMainInode,
				link.generationSpoolDevice,
				link.generationSpoolInode,
			].every((value) => decimal.test(value ?? "")) ||
			link.generationPackageId !== reference.generationPackageId ||
			manifest.version !== 2 ||
			manifest.protocol !==
				"OPERATIONAL_RECOVERY_GENERATION_MANIFEST_CLOSED_V2" ||
			!packageIdPattern.test(manifest.generationPackageId ?? "") ||
			![
				manifest.claimSha256,
				manifest.predecessorReferenceSha256,
				manifest.linkSha256,
				manifest.mainSha256,
				manifest.spoolSha256,
				manifest.dirtySha256,
				manifest.reconciliationRequiredSha256,
				manifest.authorityFinalizationRequiredSha256,
			].every((value) => hash.test(value ?? "")) ||
			![manifest.mainSize, manifest.spoolSize].every((value) =>
				decimal.test(value ?? ""),
			) ||
			manifest.generationPackageId !== reference.generationPackageId ||
			sealed.version !== 2 ||
			sealed.protocol !== "OPERATIONAL_RECOVERY_GENERATION_SEALED_CLOSED_V2" ||
			!packageIdPattern.test(sealed.generationPackageId ?? "") ||
			![
				sealed.claimSha256,
				sealed.predecessorReferenceSha256,
				sealed.linkSha256,
				sealed.manifestSha256,
				sealed.mainSha256,
				sealed.spoolSha256,
				sealed.dirtySha256,
				sealed.reconciliationRequiredSha256,
				sealed.authorityFinalizationRequiredSha256,
			].every((value) => hash.test(value ?? "")) ||
			sealed.generationPackageId !== reference.generationPackageId ||
			entries.sealed.sha256 !== reference.sealedSha256 ||
			entries.claim.sha256 !== sealed.claimSha256 ||
			entries.predecessor.sha256 !== sealed.predecessorReferenceSha256 ||
			entries.link.sha256 !== sealed.linkSha256 ||
			entries.manifest.sha256 !== sealed.manifestSha256 ||
			entries.main.sha256 !== sealed.mainSha256 ||
			entries.spool.sha256 !== sealed.spoolSha256 ||
			entries.dirty.sha256 !== sealed.dirtySha256 ||
			entries.required.sha256 !== sealed.reconciliationRequiredSha256 ||
			entries.authority.sha256 !== sealed.authorityFinalizationRequiredSha256 ||
			manifest.claimSha256 !== sealed.claimSha256 ||
			manifest.predecessorReferenceSha256 !==
				sealed.predecessorReferenceSha256 ||
			manifest.linkSha256 !== sealed.linkSha256 ||
			manifest.mainSha256 !== sealed.mainSha256 ||
			manifest.spoolSha256 !== sealed.spoolSha256 ||
			manifest.dirtySha256 !== sealed.dirtySha256 ||
			manifest.reconciliationRequiredSha256 !==
				sealed.reconciliationRequiredSha256 ||
			manifest.authorityFinalizationRequiredSha256 !==
				sealed.authorityFinalizationRequiredSha256 ||
			manifest.mainSize !== String(entries.main.stat.size) ||
			manifest.spoolSize !== String(entries.spool.stat.size) ||
			link.stagingId !== claim.stagingId ||
			predecessor.stagingId !== claim.stagingId ||
			predecessor.archiveId !== link.archiveId ||
			predecessor.workspaceId !== link.workspaceId ||
			predecessor.sealedSha256 !== claim.stagingSealedSha256 ||
			link.stagingReferenceSha256 !== claim.stagingReferenceSha256 ||
			link.stagingSealedSha256 !== claim.stagingSealedSha256 ||
			entries.predecessor.sha256 !== claim.stagingReferenceSha256 ||
			link.sourceMainSha256 !== entries.main.sha256 ||
			link.sourceSpoolSha256 !== entries.spool.sha256 ||
			link.generationMainSha256 !== entries.main.sha256 ||
			link.generationSpoolSha256 !== entries.spool.sha256 ||
			link.generationMainDevice !== String(entries.main.stat.dev) ||
			link.generationMainInode !== String(entries.main.stat.ino) ||
			link.generationSpoolDevice !== String(entries.spool.stat.dev) ||
			link.generationSpoolInode !== String(entries.spool.stat.ino) ||
			(link.sourceMainDevice === link.generationMainDevice &&
				link.sourceMainInode === link.generationMainInode) ||
			(link.sourceSpoolDevice === link.generationSpoolDevice &&
				link.sourceSpoolInode === link.generationSpoolInode) ||
			link.generationGenesesInstalled !== false ||
			!loaded[6].equals(dirtyBytes) ||
			!loaded[7].equals(requiredBytes) ||
			!loaded[8].equals(authorityBytes)
		)
			throw unavailable();
		const state = buildState(
			config.generationRoot,
			directory,
			root.uid,
			entries,
			link,
			manifest,
			sealed,
		);
		assertState(state);
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, { state, used: false });
		return capability;
	} catch {
		throw unavailable();
	} finally {
		for (const bytes of loaded) bytes.fill(0);
	}
}

export function claimOperationalRecoveryGenerationPackageV2Fixture(capability) {
	fixtureEnvironment();
	const wrapper = capabilities.get(capability);
	if (!wrapper || wrapper.used) throw unavailable();
	wrapper.used = true;
	capabilities.delete(capability);
	assertState(wrapper.state);
	const session = Object.freeze(Object.create(null));
	sessions.set(session, wrapper.state);
	return session;
}

export function inspectOperationalRecoveryGenerationPackageV2Fixture(session) {
	fixtureEnvironment();
	const state = sessions.get(session);
	if (!state) throw unavailable();
	sessions.delete(session);
	assertState(state);
	return publicResult(state);
}

// Test-only one-shot bridge into a descendant installation candidate. The
// predecessor stays immutable; paths are never accepted by the consumer.
export function claimOperationalRecoveryGenerationPackageV2ForInstallationFixture(
	capability,
) {
	fixtureEnvironment();
	const wrapper = capabilities.get(capability);
	if (!wrapper || wrapper.used) throw unavailable();
	wrapper.used = true;
	capabilities.delete(capability);
	assertState(wrapper.state);
	const source = Object.freeze(Object.create(null));
	installationFixtureSources.set(source, wrapper.state);
	return source;
}

export function openOperationalRecoveryGenerationPackageV2ForInstallationFixture(
	source,
) {
	fixtureEnvironment();
	const state = installationFixtureSources.get(source);
	if (!state) throw unavailable();
	installationFixtureSources.delete(source);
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
				"OPERATIONAL_RECOVERY_GENERATION_INSTALLATION_FIXTURE_SOURCE_V2",
			referenceBytes: Buffer.from(state.referenceBytes),
			mainBytes: main.bytes,
			spoolBytes: spool.bytes,
			predecessor: publicResult(state),
			lineage: Object.freeze({
				stagingId: state.link.stagingId,
				stagingSealedSha256: state.link.stagingSealedSha256,
				archiveId: state.link.archiveId,
				workspaceId: state.link.workspaceId,
			}),
			protectedPaths: Object.freeze([
				state.root,
				state.directory,
				state.link.stagingRoot,
				state.link.stagingDirectory,
			]),
			source: Object.freeze({
				mainDevice: String(main.stat.dev),
				mainInode: String(main.stat.ino),
				mainSha256: main.sha256,
				spoolDevice: String(spool.stat.dev),
				spoolInode: String(spool.stat.ino),
				spoolSha256: spool.sha256,
			}),
			...gates,
		});
	} catch {
		main?.bytes.fill(0);
		spool?.bytes.fill(0);
		throw unavailable();
	}
}
