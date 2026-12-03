// Fixture-only cold loader for a future generation-genesis phase seal. The
// plain input is not provenance and this module has no production issuer.
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { types as utilTypes } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import {
	closeFreshnessJournalVerifier,
	createFreshnessJournalVerifier,
	inspectFreshnessJournal,
	issueOperationalOrderedSpoolJournalV2ColdValidation,
	prepareOperationalOrderedSpoolJournalV2ColdValidation,
	prepareOperationalOrderedSpoolJournalV2ValidationFixture,
	validateOperationalOrderedSpoolJournalV2ColdValidation,
	validateOperationalOrderedSpoolJournalV2Fixture,
} from "./freshness-journal-verifier.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";

const unavailable = () =>
	new Error(
		"operational recovery generation genesis cold loader v2 unavailable",
	);
const productionUnit =
	"posta-coordinator-recovery-generation-genesis-cold-v2.service";
const productionFixed = Object.freeze({
	unit: productionUnit,
	installationRoot: "/var/lib/posta-recovery/generation-genesis-v2",
	credentialDirectory: `/run/credentials/${productionUnit}`,
	referenceCredential: "posta-recovery-generation-genesis-phase-ref",
	mainIntegrityKeyCredential: "posta-recovery-generation-main-journal-key-v2",
	spoolIntegrityKeyCredential: "posta-recovery-generation-spool-journal-key-v2",
	maxRows: 1_000_000,
	maxBytes: 536_870_912,
	maxJournalEntries: 10_000_000,
});
const inherited = Object.freeze({
	installationRoot: 3,
	candidate: 4,
	reference: 5,
	mainIntegrityKey: 6,
	spoolIntegrityKey: 7,
	main: 8,
	spool: 9,
	dirty: 10,
	cold: 11,
	reconciliation: 12,
	authority: 13,
	started: 14,
	mainInstalled: 15,
	spoolInstalled: 16,
	validated: 17,
	seal: 18,
});
const hash = /^[a-f0-9]{64}$/;
const id = /^[A-Za-z0-9._-]{1,128}$/;
const installedId = /^generation-genesis-v2-[A-Za-z0-9_-]{6,64}$/;
const candidateId = /^generation-install-v2-[A-Za-z0-9_-]{6,64}$/;
const predecessorPackageId = /^generation-v2-[A-Za-z0-9_-]{6,64}$/;
const stagingId = /^staging-v2-[A-Za-z0-9_-]{6,64}$/;
const archiveId = /^archive-[A-Za-z0-9_-]{6,64}$/;
const workspaceId = /^recovery-v2-[A-Za-z0-9_-]{6,64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const maxUint64 = (1n << 64n) - 1n;
const configFields = Object.freeze([
	"installationRoot",
	"referenceBytes",
	"newMainIntegrityKey",
	"newSpoolIntegrityKey",
	"assertFence",
	"maxRows",
	"maxBytes",
	"maxJournalEntries",
]);
const referenceFields = Object.freeze([
	"version",
	"protocol",
	"installedCandidateId",
	"phaseSealSha256",
]);
const startedFields = Object.freeze([
	"version",
	"protocol",
	"candidateId",
	"installedCandidateId",
	"predecessorPackageId",
	"candidateSealSha256",
	"genesisBindingSha256",
	"originalMainSha256",
	"originalSpoolSha256",
	"stagingId",
	"stagingSealedSha256",
	"archiveId",
	"workspaceId",
	"generationGenesesInstalled",
	"generationColdReopened",
]);
const headFields = Object.freeze([
	"position",
	"version",
	"commitment",
	"snapshot",
]);
const mainInstalledFields = Object.freeze([
	"version",
	"protocol",
	"candidateId",
	"installedCandidateId",
	"position",
	"commitment",
	"snapshot",
	"generationColdReopened",
]);
const spoolInstalledFields = Object.freeze([
	...mainInstalledFields.slice(0, -1),
	"checkpointProtocol",
	"generationColdReopened",
]);
const validatedFields = Object.freeze([
	"version",
	"protocol",
	"candidateId",
	"installedCandidateId",
	"predecessorPackageId",
	"candidateSealSha256",
	"genesisBindingSha256",
	"installationId",
	"mainStoreId",
	"spoolStoreId",
	"generationId",
	"epochId",
	"policyVersion",
	"stagingId",
	"stagingSealedSha256",
	"archiveId",
	"workspaceId",
	"mainDevice",
	"mainInode",
	"mainSize",
	"mainSha256",
	"spoolDevice",
	"spoolInode",
	"spoolSize",
	"spoolSha256",
	"mainJournalVerified",
	"spoolJournalVerified",
	"generationGenesesInstalled",
	"generationPackageBound",
	"generationColdReopened",
	"finalSealProduced",
]);
const sealFields = Object.freeze([
	"version",
	"protocol",
	"candidateId",
	"installedCandidateId",
	"predecessorPackageId",
	"candidateSealSha256",
	"genesisBindingSha256",
	"installationId",
	"mainStoreId",
	"spoolStoreId",
	"generationId",
	"epochId",
	"policyVersion",
	"stagingId",
	"stagingSealedSha256",
	"archiveId",
	"workspaceId",
	"startedSha256",
	"mainGenesisInstalledSha256",
	"spoolGenesisInstalledSha256",
	"validatedSha256",
	"mainSha256",
	"spoolSha256",
	"dirtySha256",
	"coldReopenRequiredSha256",
	"reconciliationRequiredSha256",
	"authorityFinalizationRequiredSha256",
	"generationGenesesInstalled",
	"generationPackageBound",
	"generationColdReopened",
	"finalSealProduced",
]);
const names = Object.freeze({
	main: "main.sqlite",
	spool: "spool.sqlite",
	dirty: "generation-installation.dirty",
	cold: "cold-reopen.required",
	reconciliation: "reconciliation.required",
	authority: "authority-finalization.required",
	started: "genesis-installation.started",
	mainInstalled: "main-genesis.installed",
	spoolInstalled: "spool-genesis.installed",
	validated: "genesis-installation.validated",
	seal: "generation-genesis.validated.sealed",
});
const expectedNames = Object.freeze(Object.values(names).sort());
const fixedMarkers = Object.freeze({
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
const sessions = new WeakMap();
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

function copyKey(value) {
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

function assertFence(fn) {
	try {
		requireSynchronousGuard(fn(), unavailable().message);
	} catch {
		throw unavailable();
	}
}

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function canonical(value) {
	return Buffer.from(`${JSON.stringify(value)}\n`);
}

function parseCanonical(bytes, fields, limit = 65_536) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 2 || bytes.length > limit)
		throw unavailable();
	let text;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
			bytes,
		);
	} catch {
		throw unavailable();
	}
	if (text.includes("\0") || text.includes("\uFEFF")) throw unavailable();
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw unavailable();
	}
	const result = capture(parsed, fields);
	if (!canonical(result).equals(bytes)) throw unavailable();
	return Object.freeze(result);
}

function readPinned(path, limit, uid, mode) {
	let fd;
	let bytes;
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
			!(Array.isArray(uid) ? uid.includes(before.uid) : before.uid === uid) ||
			before.nlink !== 1 ||
			(before.mode & 0o777) !== mode ||
			before.size < 1 ||
			before.size > limit
		)
			throw unavailable();
		bytes = Buffer.allocUnsafe(before.size);
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
			if (!count) throw unavailable();
			offset += count;
		}
		const after = fstatSync(fd);
		const pathStat = lstatSync(path);
		if (
			before.dev !== after.dev ||
			before.ino !== after.ino ||
			before.size !== after.size ||
			before.uid !== after.uid ||
			before.gid !== after.gid ||
			before.nlink !== after.nlink ||
			before.mode !== after.mode ||
			before.mtimeMs !== after.mtimeMs ||
			before.ctimeMs !== after.ctimeMs ||
			before.dev !== pathStat.dev ||
			before.ino !== pathStat.ino ||
			before.size !== pathStat.size ||
			before.uid !== pathStat.uid ||
			before.gid !== pathStat.gid ||
			before.nlink !== pathStat.nlink ||
			before.mode !== pathStat.mode ||
			before.mtimeMs !== pathStat.mtimeMs ||
			before.ctimeMs !== pathStat.ctimeMs
		)
			throw unavailable();
		return Object.freeze({
			bytes,
			device: String(before.dev),
			inode: String(before.ino),
			size: String(before.size),
			sha256: sha256(bytes),
		});
	} catch {
		bytes?.fill(0);
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function rootPin(path) {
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
	});
}

function assertRoot(path, expected) {
	const current = rootPin(path);
	if (
		current.uid !== expected.uid ||
		current.device !== expected.device ||
		current.inode !== expected.inode
	)
		throw unavailable();
}

function samePin(left, right) {
	return ["device", "inode", "size", "sha256"].every(
		(field) => left[field] === right[field],
	);
}

function normalizeHead(value) {
	const head = capture(value, headFields);
	if (
		head.position !== "0" ||
		!decimal.test(head.position) ||
		!decimal.test(head.version ?? "") ||
		BigInt(head.position) > maxUint64 ||
		BigInt(head.version) > maxUint64 ||
		!hash.test(head.commitment ?? "") ||
		!hash.test(head.snapshot ?? "")
	)
		throw unavailable();
	return Object.freeze({ ...head });
}

function readTree(root, reference) {
	const directory = join(root.path, reference.installedCandidateId);
	const stat = lstatSync(directory);
	if (
		realpathSync(directory) !== directory ||
		!stat.isDirectory() ||
		stat.uid !== root.uid ||
		(stat.mode & 0o777) !== 0o700 ||
		readdirSync(directory).sort().join("\0") !== expectedNames.join("\0")
	)
		throw unavailable();
	const entries = {};
	try {
		for (const key of ["main", "spool"])
			entries[key] = readPinned(
				join(directory, names[key]),
				536_870_912,
				root.uid,
				0o600,
			);
		for (const key of [
			"dirty",
			"cold",
			"reconciliation",
			"authority",
			"started",
			"mainInstalled",
			"spoolInstalled",
			"validated",
			"seal",
		])
			entries[key] = readPinned(
				join(directory, names[key]),
				65_536,
				root.uid,
				0o400,
			);
		return Object.freeze({
			directory,
			directoryPin: Object.freeze({
				device: String(stat.dev),
				inode: String(stat.ino),
				uid: stat.uid,
				gid: stat.gid,
				mode: stat.mode,
			}),
			entries,
		});
	} catch {
		for (const entry of Object.values(entries)) entry.bytes.fill(0);
		throw unavailable();
	}
}

function parseTree(tree, reference) {
	for (const [key, bytes] of Object.entries(fixedMarkers))
		if (!tree.entries[key].bytes.equals(bytes)) throw unavailable();
	const started = parseCanonical(tree.entries.started.bytes, startedFields);
	const mainInstalled = parseCanonical(
		tree.entries.mainInstalled.bytes,
		mainInstalledFields,
	);
	const spoolInstalled = parseCanonical(
		tree.entries.spoolInstalled.bytes,
		spoolInstalledFields,
	);
	const validated = parseCanonical(
		tree.entries.validated.bytes,
		validatedFields,
	);
	const seal = parseCanonical(tree.entries.seal.bytes, sealFields);
	const hashes = [
		seal.candidateSealSha256,
		seal.genesisBindingSha256,
		seal.stagingSealedSha256,
		seal.startedSha256,
		seal.mainGenesisInstalledSha256,
		seal.spoolGenesisInstalledSha256,
		seal.validatedSha256,
		seal.mainSha256,
		seal.spoolSha256,
		seal.dirtySha256,
		seal.coldReopenRequiredSha256,
		seal.reconciliationRequiredSha256,
		seal.authorityFinalizationRequiredSha256,
	];
	if (
		seal.version !== 2 ||
		seal.protocol !==
			"OPERATIONAL_RECOVERY_GENERATION_GENESIS_VALIDATED_PHASE_SEALED_CLOSED_V2" ||
		!installedId.test(seal.installedCandidateId ?? "") ||
		!candidateId.test(seal.candidateId ?? "") ||
		!predecessorPackageId.test(seal.predecessorPackageId ?? "") ||
		!stagingId.test(seal.stagingId ?? "") ||
		!archiveId.test(seal.archiveId ?? "") ||
		!workspaceId.test(seal.workspaceId ?? "") ||
		seal.installedCandidateId !== reference.installedCandidateId ||
		seal.mainStoreId === seal.spoolStoreId ||
		![
			seal.installationId,
			seal.mainStoreId,
			seal.spoolStoreId,
			seal.generationId,
			seal.epochId,
			seal.policyVersion,
		].every((value) => typeof value === "string" && id.test(value)) ||
		hashes.some((value) => !hash.test(value ?? "")) ||
		seal.generationGenesesInstalled !== true ||
		seal.generationPackageBound !== false ||
		seal.generationColdReopened !== false ||
		seal.finalSealProduced !== false ||
		tree.entries.seal.sha256 !== reference.phaseSealSha256 ||
		seal.startedSha256 !== tree.entries.started.sha256 ||
		seal.mainGenesisInstalledSha256 !== tree.entries.mainInstalled.sha256 ||
		seal.spoolGenesisInstalledSha256 !== tree.entries.spoolInstalled.sha256 ||
		seal.validatedSha256 !== tree.entries.validated.sha256 ||
		seal.mainSha256 !== tree.entries.main.sha256 ||
		seal.spoolSha256 !== tree.entries.spool.sha256 ||
		seal.dirtySha256 !== tree.entries.dirty.sha256 ||
		seal.coldReopenRequiredSha256 !== tree.entries.cold.sha256 ||
		seal.reconciliationRequiredSha256 !== tree.entries.reconciliation.sha256 ||
		seal.authorityFinalizationRequiredSha256 !== tree.entries.authority.sha256
	)
		throw unavailable();
	const shared = [
		"candidateId",
		"installedCandidateId",
		"predecessorPackageId",
		"candidateSealSha256",
		"genesisBindingSha256",
		"stagingId",
		"stagingSealedSha256",
		"archiveId",
		"workspaceId",
	];
	const identity = [
		"installationId",
		"mainStoreId",
		"spoolStoreId",
		"generationId",
		"epochId",
		"policyVersion",
	];
	if (
		validated.version !== 2 ||
		validated.protocol !==
			"OPERATIONAL_RECOVERY_GENERATION_GENESIS_INSTALLATION_VALIDATED_CLOSED_V2" ||
		shared.some(
			(field) =>
				validated[field] !== seal[field] ||
				(["candidateId", "installedCandidateId"].includes(field) &&
					mainInstalled[field] !== seal[field]) ||
				(["candidateId", "installedCandidateId"].includes(field) &&
					spoolInstalled[field] !== seal[field]),
		) ||
		identity.some((field) => validated[field] !== seal[field]) ||
		started.version !== 2 ||
		started.protocol !==
			"OPERATIONAL_RECOVERY_GENERATION_GENESIS_INSTALLATION_STARTED_CLOSED_V2" ||
		shared.some((field) => started[field] !== seal[field]) ||
		!hash.test(started.originalMainSha256 ?? "") ||
		!hash.test(started.originalSpoolSha256 ?? "") ||
		started.generationGenesesInstalled !== false ||
		started.generationColdReopened !== false ||
		mainInstalled.protocol !==
			"OPERATIONAL_RECOVERY_MAIN_GENESIS_INSTALLED_CLOSED_V2" ||
		spoolInstalled.protocol !==
			"OPERATIONAL_RECOVERY_SPOOL_GENESIS_INSTALLED_CLOSED_V2" ||
		spoolInstalled.checkpointProtocol !==
			"OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2" ||
		mainInstalled.generationColdReopened !== false ||
		spoolInstalled.generationColdReopened !== false ||
		validated.mainJournalVerified !== true ||
		validated.spoolJournalVerified !== true ||
		validated.generationGenesesInstalled !== true ||
		validated.generationPackageBound !== false ||
		validated.generationColdReopened !== false ||
		validated.finalSealProduced !== false ||
		validated.mainDevice !== tree.entries.main.device ||
		validated.mainInode !== tree.entries.main.inode ||
		validated.mainSize !== tree.entries.main.size ||
		validated.mainSha256 !== tree.entries.main.sha256 ||
		validated.spoolDevice !== tree.entries.spool.device ||
		validated.spoolInode !== tree.entries.spool.inode ||
		validated.spoolSize !== tree.entries.spool.size ||
		validated.spoolSha256 !== tree.entries.spool.sha256
	)
		throw unavailable();
	return Object.freeze({
		started,
		mainInstalled: Object.freeze({
			...mainInstalled,
			genesis: normalizeHead(
				Object.fromEntries(
					headFields.map((field) => [field, mainInstalled[field]]),
				),
			),
		}),
		spoolInstalled: Object.freeze({
			...spoolInstalled,
			genesis: normalizeHead(
				Object.fromEntries(
					headFields.map((field) => [field, spoolInstalled[field]]),
				),
			),
		}),
		validated,
		seal,
	});
}

function assertRepinned(root, reference, expected) {
	assertRoot(root.path, root);
	const current = readTree(root, reference);
	try {
		if (
			["device", "inode", "uid", "gid", "mode"].some(
				(field) => current.directoryPin[field] !== expected.directoryPin[field],
			)
		)
			throw unavailable();
		for (const key of Object.keys(expected.entries))
			if (!samePin(current.entries[key], expected.entries[key]))
				throw unavailable();
	} finally {
		for (const entry of Object.values(current.entries)) entry.bytes.fill(0);
	}
}

async function validateJournal({
	database,
	kind,
	identity,
	genesis,
	key,
	assertion,
	limits,
	operational,
}) {
	const db = new DatabaseSync(database, { readOnly: true });
	let capability;
	let mainCapability = false;
	try {
		if (operational) {
			db.exec(
				"PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA foreign_keys=ON",
			);
			const integrity = db.prepare("PRAGMA integrity_check").get();
			if (Object.values(integrity ?? {})[0] !== "ok") throw unavailable();
			if (db.prepare("PRAGMA foreign_key_check").all().length !== 0)
				throw unavailable();
		}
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
		if (kind === "main") {
			mainCapability = true;
			capability = createFreshnessJournalVerifier({
				...common,
				resourceKind: "main",
				orderedSpool: false,
			});
		} else if (operational) {
			const issuer = issueOperationalOrderedSpoolJournalV2ColdValidation();
			capability = prepareOperationalOrderedSpoolJournalV2ColdValidation(
				issuer,
				common,
			);
		} else
			capability =
				prepareOperationalOrderedSpoolJournalV2ValidationFixture(common);
		db.exec("BEGIN");
		const result =
			kind === "main"
				? await inspectFreshnessJournal(capability)
				: operational
					? await validateOperationalOrderedSpoolJournalV2ColdValidation(
							capability,
						)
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
		if (mainCapability) {
			closeFreshnessJournalVerifier(capability);
			mainCapability = false;
		}
		return result;
	} catch {
		if (db.isTransaction)
			try {
				db.exec("ROLLBACK");
			} catch {}
		throw unavailable();
	} finally {
		if (mainCapability && capability)
			try {
				closeFreshnessJournalVerifier(capability);
			} catch {}
		db.close();
	}
}

async function loadCold(config, observation, descriptorSource) {
	let mainKey;
	let spoolKey;
	let tree;
	let referenceBytes;
	try {
		if (
			!Buffer.isBuffer(config.referenceBytes) ||
			typeof config.assertFence !== "function" ||
			utilTypes.isProxy(config.assertFence) ||
			!Number.isSafeInteger(config.maxRows) ||
			config.maxRows < 0 ||
			!Number.isSafeInteger(config.maxBytes) ||
			config.maxBytes < 1 ||
			!Number.isSafeInteger(config.maxJournalEntries) ||
			config.maxJournalEntries < 1
		)
			throw unavailable();
		mainKey = copyKey(config.newMainIntegrityKey);
		spoolKey = copyKey(config.newSpoolIntegrityKey);
		if (mainKey.equals(spoolKey)) throw unavailable();
		assertFence(config.assertFence);
		const root = descriptorSource
			? descriptorSource.root
			: Object.freeze({
					...rootPin(config.installationRoot),
					path: config.installationRoot,
				});
		referenceBytes = Buffer.from(config.referenceBytes);
		const reference = parseCanonical(referenceBytes, referenceFields, 4096);
		if (
			reference.version !== 2 ||
			reference.protocol !==
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_PHASE_REFERENCE_CLOSED_V2" ||
			!installedId.test(reference.installedCandidateId ?? "") ||
			!hash.test(reference.phaseSealSha256 ?? "")
		)
			throw unavailable();
		if (!descriptorSource) assertRoot(root.path, root);
		tree = descriptorSource
			? descriptorSource.readTree(reference)
			: readTree(root, reference);
		const parsed = parseTree(tree, reference);
		const identity = Object.freeze({
			installationId: parsed.seal.installationId,
			mainStoreId: parsed.seal.mainStoreId,
			spoolStoreId: parsed.seal.spoolStoreId,
			generationId: parsed.seal.generationId,
			epochId: parsed.seal.epochId,
			policyVersion: parsed.seal.policyVersion,
		});
		const limits = Object.freeze({
			maxRows: config.maxRows,
			maxBytes: config.maxBytes,
			maxJournalEntries: config.maxJournalEntries,
		});
		if (descriptorSource) descriptorSource.assertRepinned(reference, tree);
		else assertRepinned(root, reference, tree);
		const main = await validateJournal({
			database: descriptorSource
				? descriptorSource.mainDatabase
				: join(tree.directory, names.main),
			kind: "main",
			identity,
			genesis: parsed.mainInstalled.genesis,
			key: mainKey,
			assertion: config.assertFence,
			limits,
			operational: observation.surface === "production",
		});
		assertFence(config.assertFence);
		if (descriptorSource) descriptorSource.assertRepinned(reference, tree);
		else assertRepinned(root, reference, tree);
		const spool = await validateJournal({
			database: descriptorSource
				? descriptorSource.spoolDatabase
				: join(tree.directory, names.spool),
			kind: "spool",
			identity,
			genesis: parsed.spoolInstalled.genesis,
			key: spoolKey,
			assertion: config.assertFence,
			limits,
			operational: observation.surface === "production",
		});
		assertFence(config.assertFence);
		if (descriptorSource) descriptorSource.assertRepinned(reference, tree);
		else assertRepinned(root, reference, tree);
		const capability = Object.freeze(Object.create(null));
		const fact = Object.freeze({
			protocol: observation.protocol,
			installedCandidateId: reference.installedCandidateId,
			phaseSealSha256: reference.phaseSealSha256,
			referenceSha256: sha256(referenceBytes),
			identity,
			mainJournalVerified: main.journalVerified,
			spoolJournalVerified: spool.journalVerified,
			spoolCheckpointProtocol: spool.checkpointProtocol,
			phaseSealValidated: true,
			fixtureOnly: observation.fixtureOnly,
			provenanceVerified: false,
			generationGenesesInstalled: true,
			generationPackageBound: false,
			generationColdReopened: true,
			finalSealProduced: false,
			stagingPackageBound: false,
			...falseGates,
		});
		sessions.set(
			capability,
			Object.freeze({ surface: observation.surface, fact }),
		);
		return capability;
	} catch {
		throw unavailable();
	} finally {
		mainKey?.fill(0);
		spoolKey?.fill(0);
		referenceBytes?.fill(0);
		if (tree)
			for (const entry of Object.values(tree.entries)) entry.bytes.fill(0);
	}
}

export async function loadOperationalRecoveryGenerationGenesisColdV2Fixture(
	input,
	...extra
) {
	try {
		fixtureEnvironment();
		if (extra.length !== 0) throw unavailable();
		const config = capture(input, configFields);
		return await loadCold(config, {
			surface: "fixture",
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_COLD_REOPENED_FIXTURE_V2",
			fixtureOnly: true,
		});
	} catch {
		throw unavailable();
	}
}

export function inspectOperationalRecoveryGenerationGenesisColdV2Fixture(
	capability,
	...extra
) {
	const session = sessions.get(capability);
	if (!session || session.surface !== "fixture") throw unavailable();
	sessions.delete(capability);
	try {
		fixtureEnvironment();
		if (extra.length !== 0) throw unavailable();
		return session.fact;
	} catch {
		throw unavailable();
	}
}

const inheritedEntryKeys = Object.freeze([
	"main",
	"spool",
	"dirty",
	"cold",
	"reconciliation",
	"authority",
	"started",
	"mainInstalled",
	"spoolInstalled",
	"validated",
	"seal",
]);
const descriptorMetadataFields = Object.freeze([
	"device",
	"inode",
	"uid",
	"gid",
	"mode",
	"nlink",
	"size",
	"mtimeNs",
	"ctimeNs",
]);

function descriptorMetadata(stat) {
	return Object.freeze({
		device: String(stat.dev),
		inode: String(stat.ino),
		uid: String(stat.uid),
		gid: String(stat.gid),
		mode: String(stat.mode),
		nlink: String(stat.nlink),
		size: String(stat.size),
		mtimeNs: String(stat.mtimeNs),
		ctimeNs: String(stat.ctimeNs),
	});
}

function sameDescriptorMetadata(left, right) {
	return descriptorMetadataFields.every(
		(field) => left[field] === right[field],
	);
}

function inheritedDirectory(fd, owners, mode) {
	const stat = fstatSync(fd, { bigint: true });
	if (
		!stat.isDirectory() ||
		!owners.some((owner) => BigInt(owner) === stat.uid) ||
		(stat.mode & 0o777n) !== BigInt(mode)
	)
		throw unavailable();
	return descriptorMetadata(stat);
}

function inheritedFile(fd, limit, owners, mode) {
	let bytes;
	try {
		const beforeStat = fstatSync(fd, { bigint: true });
		const before = descriptorMetadata(beforeStat);
		if (
			!beforeStat.isFile() ||
			!owners.some((owner) => BigInt(owner) === beforeStat.uid) ||
			beforeStat.nlink !== 1n ||
			(beforeStat.mode & 0o777n) !== BigInt(mode) ||
			beforeStat.size < 1n ||
			beforeStat.size > BigInt(limit)
		)
			throw unavailable();
		bytes = Buffer.allocUnsafe(Number(beforeStat.size));
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
			if (!count) throw unavailable();
			offset += count;
		}
		if (
			!sameDescriptorMetadata(
				before,
				descriptorMetadata(fstatSync(fd, { bigint: true })),
			)
		)
			throw unavailable();
		return Object.freeze({ ...before, bytes, sha256: sha256(bytes) });
	} catch {
		bytes?.fill(0);
		throw unavailable();
	}
}

function assertInheritedDirectory(fd, expected, owners, mode) {
	if (!sameDescriptorMetadata(inheritedDirectory(fd, owners, mode), expected))
		throw unavailable();
}

function inheritedTree(owner) {
	const entries = {};
	try {
		for (const key of inheritedEntryKeys) {
			const database = key === "main" || key === "spool";
			entries[key] = inheritedFile(
				inherited[key],
				database ? 536_870_912 : 65_536,
				[owner],
				database ? 0o600 : 0o400,
			);
		}
		return Object.freeze({
			directory: `/proc/self/fd/${inherited.candidate}`,
			directoryPin: inheritedDirectory(inherited.candidate, [owner], 0o700),
			entries,
		});
	} catch {
		for (const entry of Object.values(entries)) entry.bytes.fill(0);
		throw unavailable();
	}
}

function exactInheritedNames() {
	if (
		readdirSync(`/proc/self/fd/${inherited.candidate}`).sort().join("\0") !==
		expectedNames.join("\0")
	)
		throw unavailable();
}

function assertInheritedEdges(candidate, expectedCandidate, expectedEntries) {
	if (!installedId.test(candidate)) throw unavailable();
	const candidateEdge = descriptorMetadata(
		lstatSync(`/proc/self/fd/${inherited.installationRoot}/${candidate}`, {
			bigint: true,
		}),
	);
	const candidateDescriptor = inheritedDirectory(
		inherited.candidate,
		[process.geteuid()],
		0o700,
	);
	if (
		!sameDescriptorMetadata(candidateEdge, expectedCandidate) ||
		!sameDescriptorMetadata(candidateDescriptor, expectedCandidate)
	)
		throw unavailable();
	for (const key of inheritedEntryKeys) {
		const edge = descriptorMetadata(
			lstatSync(`/proc/self/fd/${inherited.candidate}/${names[key]}`, {
				bigint: true,
			}),
		);
		const descriptor = descriptorMetadata(
			fstatSync(inherited[key], { bigint: true }),
		);
		if (
			!sameDescriptorMetadata(edge, descriptor) ||
			(expectedEntries && !sameDescriptorMetadata(edge, expectedEntries[key]))
		)
			throw unavailable();
	}
}

function assertProductionEnvironment() {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.CREDENTIALS_DIRECTORY !== productionFixed.credentialDirectory ||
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
}

function productionDescriptorConfig() {
	assertProductionEnvironment();
	const owner = process.geteuid();
	let reference;
	let main;
	let spool;
	let source;
	try {
		const root = inheritedDirectory(inherited.installationRoot, [owner], 0o700);
		const candidate = inheritedDirectory(inherited.candidate, [owner], 0o700);
		exactInheritedNames();
		reference = inheritedFile(inherited.reference, 4096, [0, owner], 0o400);
		main = inheritedFile(inherited.mainIntegrityKey, 32, [0, owner], 0o400);
		spool = inheritedFile(inherited.spoolIntegrityKey, 32, [0, owner], 0o400);
		if (main.bytes.length !== 32 || spool.bytes.length !== 32)
			throw unavailable();
		if (main.bytes.equals(spool.bytes)) throw unavailable();
		const expectedInstalledCandidateId = parseCanonical(
			reference.bytes,
			referenceFields,
			4096,
		).installedCandidateId;
		let closed = false;
		const assertFence = (expectedTree) => {
			assertProductionEnvironment();
			if (closed) throw unavailable();
			assertInheritedDirectory(
				inherited.installationRoot,
				root,
				[owner],
				0o700,
			);
			assertInheritedDirectory(inherited.candidate, candidate, [owner], 0o700);
			exactInheritedNames();
			assertInheritedEdges(
				expectedInstalledCandidateId,
				candidate,
				expectedTree?.entries,
			);
			for (const [fd, expected, limit] of [
				[inherited.reference, reference, 4096],
				[inherited.mainIntegrityKey, main, 32],
				[inherited.spoolIntegrityKey, spool, 32],
			]) {
				const current = inheritedFile(fd, limit, [0, owner], 0o400);
				try {
					if (
						!sameDescriptorMetadata(current, expected) ||
						current.sha256 !== expected.sha256
					)
						throw unavailable();
				} finally {
					current.bytes.fill(0);
				}
			}
			return true;
		};
		source = Object.freeze({
			root,
			mainDatabase: `file:/proc/self/fd/${inherited.main}?mode=ro&immutable=1`,
			spoolDatabase: `file:/proc/self/fd/${inherited.spool}?mode=ro&immutable=1`,
			readTree(candidateReference) {
				if (
					candidateReference.installedCandidateId !==
					expectedInstalledCandidateId
				)
					throw unavailable();
				assertFence();
				return inheritedTree(owner);
			},
			assertRepinned(candidateReference, expected) {
				if (
					candidateReference.installedCandidateId !==
					expectedInstalledCandidateId
				)
					throw unavailable();
				assertFence(expected);
				const current = inheritedTree(owner);
				try {
					if (
						!sameDescriptorMetadata(current.directoryPin, expected.directoryPin)
					)
						throw unavailable();
					for (const key of inheritedEntryKeys)
						if (
							!sameDescriptorMetadata(
								current.entries[key],
								expected.entries[key],
							) ||
							current.entries[key].sha256 !== expected.entries[key].sha256
						)
							throw unavailable();
				} finally {
					for (const entry of Object.values(current.entries))
						entry.bytes.fill(0);
				}
			},
			close() {
				if (closed) return;
				closed = true;
				for (let fd = inherited.seal; fd >= inherited.installationRoot; fd--)
					try {
						closeSync(fd);
					} catch {}
			},
		});
		return Object.freeze({
			source,
			config: Object.freeze({
				installationRoot: productionFixed.installationRoot,
				referenceBytes: Buffer.from(reference.bytes),
				newMainIntegrityKey: new Uint8Array(main.bytes),
				newSpoolIntegrityKey: new Uint8Array(spool.bytes),
				assertFence,
				maxRows: productionFixed.maxRows,
				maxBytes: productionFixed.maxBytes,
				maxJournalEntries: productionFixed.maxJournalEntries,
			}),
		});
	} catch {
		source?.close();
		throw unavailable();
	} finally {
		reference?.bytes.fill(0);
		main?.bytes.fill(0);
		spool?.bytes.fill(0);
	}
}

export async function loadOperationalRecoveryGenerationGenesisColdV2(
	...unexpected
) {
	let prepared;
	try {
		if (unexpected.length !== 0) throw unavailable();
		prepared = productionDescriptorConfig();
		return await loadCold(
			prepared.config,
			{
				surface: "production",
				protocol:
					"OPERATIONAL_RECOVERY_GENERATION_GENESIS_COLD_REOPENED_CLOSED_V2",
				fixtureOnly: false,
			},
			prepared.source,
		);
	} catch {
		throw unavailable();
	} finally {
		prepared?.config.referenceBytes.fill(0);
		prepared?.config.newMainIntegrityKey.fill(0);
		prepared?.config.newSpoolIntegrityKey.fill(0);
		prepared?.source.close();
	}
}

export function inspectOperationalRecoveryGenerationGenesisColdV2(
	capability,
	...extra
) {
	const session = sessions.get(capability);
	if (!session || session.surface !== "production") throw unavailable();
	sessions.delete(capability);
	try {
		assertProductionEnvironment();
		if (extra.length !== 0) throw unavailable();
		return session.fact;
	} catch {
		throw unavailable();
	}
}

export function operationalRecoveryGenerationGenesisColdV2ProductionIdentity() {
	return Object.freeze({ ...productionFixed });
}
