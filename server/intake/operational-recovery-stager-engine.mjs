// Physical recovery staging V2. It binds a revalidated historical archive,
// finalized replay V2 and authority handover into a sealed, cold-loadable
// package. It never grants authority, recovery, activation, ACK or send power.
import { createHash, createPublicKey, sign, verify } from "node:crypto";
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
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { capturePlainData } from "../plain-data.mjs";
import {
	closeFreshnessJournalVerifier,
	createFreshnessJournalVerifier,
	inspectFreshnessJournal,
} from "./freshness-journal-verifier.mjs";
import { assertOperationalAuthorityHandoverClosed } from "./operational-authority-handover-closed-contract.mjs";
import {
	assertOperationalRecoveryHistoricalArchiveReplaySource,
	claimOperationalRecoveryHistoricalArchiveForReplay,
	closeOperationalRecoveryHistoricalArchiveReplaySource,
	openOperationalRecoveryHistoricalArchiveForReplay,
	sealOperationalRecoveryHistoricalArchiveReplayCopy,
} from "./operational-recovery-archive-engine.mjs";
import {
	consumeOperationalRecoveryJournalSealV2,
	destroyOperationalRecoveryJournalSealV2,
	inspectOperationalRecoveryJournalSealV2,
} from "./operational-recovery-journal-seal-v2-engine.mjs";
import {
	assertFinalizedOperationalRecoveryReplayV2StagingSource,
	claimFinalizedOperationalRecoveryReplayV2ForPhysicalStaging,
	closeFinalizedOperationalRecoveryReplayV2StagingSource,
	openFinalizedOperationalRecoveryReplayV2ForPhysicalStaging,
	sealFinalizedOperationalRecoveryReplayV2StagingCopy,
} from "./operational-recovery-replay-v2-engine.mjs";
import {
	deriveOperationalRecoveryStagingSigningIdentity,
	operationalRecoveryStagingVerificationBindingDigest,
} from "./operational-recovery-staging-signing.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const materializerUnit =
	"posta-coordinator-recovery-staging-v2-materialize.service";
const validatorUnit = "posta-coordinator-recovery-staging-v2-only.service";
const fixed = Object.freeze({
	archiveRoot: "/var/lib/posta-recovery/archives",
	replayRoot: "/var/lib/posta-recovery/workspaces-v2",
	stagingRoot: "/var/lib/posta-recovery/staged-v2",
	materializerCredentialDirectory: `/run/credentials/${materializerUnit}`,
	validatorCredentialDirectory: `/run/credentials/${validatorUnit}`,
});
const names = Object.freeze({
	referenceCredential: "posta-recovery-staging-ref",
	main: "main.sqlite",
	spool: "spool.sqlite",
	dirty: "generation.dirty",
	link: "recovery-link-v2.json",
	manifest: "staging-manifest-v2.json",
	required: "reconciliation.required",
	newGenesis: "new-genesis.required",
	sealed: "staging.sealed",
});
const expectedNames = Object.freeze(
	Object.values(names)
		.filter((name) => name !== names.referenceCredential)
		.sort(),
);
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const stagingIdPattern = /^staging-v2-[A-Za-z0-9_-]{6,64}$/;
const hash = /^[a-f0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const max = (1n << 64n) - 1n;
const unavailable = () =>
	new Error("operational recovery stager v2 unavailable");
const dirtyBytes = Buffer.from("POSTA_RECOVERY_STAGING_DIRTY_V2\n");
const requiredBytes = Buffer.from(
	"POSTA_RECOVERY_RECONCILIATION_REQUIRED_V2\n",
);
const newGenesisBytes = Buffer.from("POSTA_RECOVERY_NEW_GENESIS_REQUIRED_V2\n");
const headFields = Object.freeze([
	"position",
	"version",
	"commitment",
	"snapshot",
]);
const linkFields = Object.freeze([
	"version",
	"protocol",
	"stagingId",
	"archiveId",
	"workspaceId",
	"handoverId",
	"installationId",
	"mainStoreId",
	"spoolStoreId",
	"oldGenerationId",
	"newGenerationId",
	"oldEpochId",
	"newEpochId",
	"oldPolicyVersion",
	"newPolicyVersion",
	"oldRootVersion",
	"newRootVersion",
	"handoverDigest",
	"handoverSignerDigest",
	"journalSealBindingSha256",
	"journalVerificationKeysSha256",
	"archiveHandoffSha256",
	"archiveManifestSha256",
	"archiveSealedSha256",
	"inventoryManifestSha256",
	"archiveMainSha256",
	"archiveSpoolSha256",
	"dirtySha256",
	"replayClaimSha256",
	"replayReportSha256",
	"replayHandoffSha256",
	"replayFinalizedSha256",
	"replayedMainSha256",
	"replayedSpoolSha256",
	"historicalMainHead",
	"historicalSpoolHead",
	"oldMainGenesis",
	"oldSpoolGenesis",
	"newMainGenesis",
	"stagedMainSha256",
	"stagedSpoolSha256",
	"mainVerificationKey",
	"spoolVerificationKey",
	"mainSignature",
	"spoolSignature",
]);
const manifestFields = Object.freeze([
	"version",
	"protocol",
	"stagingId",
	"archiveId",
	"workspaceId",
	"archiveHandoffSha256",
	"replayFinalizedSha256",
	"linkSha256",
	"mainSha256",
	"spoolSha256",
	"dirtySha256",
	"requiredSha256",
	"newGenesisSha256",
	"mainDevice",
	"mainInode",
	"mainSize",
	"spoolDevice",
	"spoolInode",
	"spoolSize",
]);
const sealFields = Object.freeze([
	"version",
	"protocol",
	"stagingId",
	"archiveId",
	"workspaceId",
	"archiveHandoffSha256",
	"replayFinalizedSha256",
	"linkSha256",
	"manifestSha256",
	"mainSha256",
	"spoolSha256",
	"dirtySha256",
	"requiredSha256",
	"newGenesisSha256",
]);
const referenceFields = Object.freeze([
	"version",
	"protocol",
	"stagingId",
	"archiveId",
	"workspaceId",
	"archiveHandoffSha256",
	"replayFinalizedSha256",
	"sealedSha256",
]);
const replayHandoffFields = Object.freeze([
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
	production: false,
	productionReady: false,
});
const capabilities = new WeakMap();
const sessions = new WeakMap();
const generationFixtureSources = new WeakMap();

function capture(value, fields) {
	try {
		const result = capturePlainData(value, fields);
		if (Object.keys(result).length !== fields.length) throw unavailable();
		return result;
	} catch {
		throw unavailable();
	}
}

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function canonicalBytes(value, fields) {
	const exact = Object.fromEntries(
		fields.map((field) => [field, value[field]]),
	);
	return Buffer.from(`${JSON.stringify(exact)}\n`);
}

function parseCanonical(bytes, fields, limit) {
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes: limit, maxDepth: 20 });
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
	if (!canonicalBytes(normalized, fields).equals(bytes)) throw unavailable();
	return Object.freeze(normalized);
}

function normalizeHead(value) {
	let source;
	try {
		source = capturePlainData(value);
	} catch {
		throw unavailable();
	}
	if (headFields.some((field) => !Object.hasOwn(source, field)))
		throw unavailable();
	const head = Object.fromEntries(
		headFields.map((field) => [field, source[field]]),
	);
	if (
		!decimal.test(head.position ?? "") ||
		!decimal.test(head.version ?? "") ||
		BigInt(head.position) > max ||
		BigInt(head.version) > max ||
		!hash.test(head.commitment ?? "") ||
		!hash.test(head.snapshot ?? "")
	)
		throw unavailable();
	return Object.freeze(
		Object.fromEntries(headFields.map((field) => [field, head[field]])),
	);
}

function sameHead(left, right) {
	return headFields.every((field) => left[field] === right[field]);
}

function sameStat(left, right) {
	return stableFields.every((field) => left[field] === right[field]);
}

function sameDirectory(left, right) {
	return ["dev", "ino", "uid", "gid", "mode"].every(
		(field) => left[field] === right[field],
	);
}

function ownedBy(owner, actual) {
	return Array.isArray(owner) ? owner.includes(actual) : owner === actual;
}

function inspectRoot(path, owner) {
	const stat = lstatSync(path);
	if (
		realpathSync(path) !== path ||
		!stat.isDirectory() ||
		!ownedBy(owner, stat.uid) ||
		stat.nlink < 2 ||
		(stat.mode & 0o777) !== 0o700
	)
		throw unavailable();
	return stat;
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
		while (offset < bytes.length)
			offset += writeSync(fd, bytes, offset, bytes.length - offset);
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
		if (!sameStat(before, after) || !sameStat(before, lstatSync(path)))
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

function noSidecars(directory) {
	for (const name of [names.main, names.spool])
		for (const suffix of ["-wal", "-shm", "-journal"]) {
			try {
				lstatSync(join(directory, `${name}${suffix}`));
				throw unavailable();
			} catch (error) {
				if (error?.code !== "ENOENT") throw unavailable();
			}
		}
}

function validateLink(value) {
	if (
		value.version !== 2 ||
		value.protocol !== "OPERATIONAL_RECOVERY_SIGNED_LINK_CLOSED_V2" ||
		!stagingIdPattern.test(value.stagingId ?? "") ||
		![
			"archiveId",
			"workspaceId",
			"handoverId",
			"installationId",
			"mainStoreId",
			"spoolStoreId",
			"oldGenerationId",
			"newGenerationId",
			"oldEpochId",
			"newEpochId",
			"oldPolicyVersion",
			"newPolicyVersion",
			"oldRootVersion",
			"newRootVersion",
		].every((field) => id.test(value[field] ?? "")) ||
		![
			"handoverDigest",
			"handoverSignerDigest",
			"journalSealBindingSha256",
			"journalVerificationKeysSha256",
			"archiveHandoffSha256",
			"archiveManifestSha256",
			"archiveSealedSha256",
			"inventoryManifestSha256",
			"archiveMainSha256",
			"archiveSpoolSha256",
			"dirtySha256",
			"replayClaimSha256",
			"replayReportSha256",
			"replayHandoffSha256",
			"replayFinalizedSha256",
			"replayedMainSha256",
			"replayedSpoolSha256",
			"stagedMainSha256",
			"stagedSpoolSha256",
		].every((field) => hash.test(value[field] ?? ""))
	)
		throw unavailable();
	if (
		operationalRecoveryStagingVerificationBindingDigest({
			journalSealBindingSha256: value.journalSealBindingSha256,
			mainVerificationKey: value.mainVerificationKey,
			spoolVerificationKey: value.spoolVerificationKey,
		}) !== value.journalVerificationKeysSha256
	)
		throw unavailable();
	for (const [purpose, keyField, signatureField] of [
		["main", "mainVerificationKey", "mainSignature"],
		["spool", "spoolVerificationKey", "spoolSignature"],
	]) {
		try {
			if (
				typeof value[keyField] !== "string" ||
				!/^[A-Za-z0-9_-]{59}$/.test(value[keyField]) ||
				typeof value[signatureField] !== "string" ||
				!/^[A-Za-z0-9_-]{86}$/.test(value[signatureField])
			)
				throw unavailable();
			const publicKey = createPublicKey({
				key: Buffer.from(value[keyField], "base64url"),
				format: "der",
				type: "spki",
			});
			if (
				publicKey.asymmetricKeyType !== "ed25519" ||
				!verify(
					null,
					linkSigningBytes(value, purpose),
					publicKey,
					Buffer.from(value[signatureField], "base64url"),
				)
			)
				throw unavailable();
		} catch {
			throw unavailable();
		}
	}
	for (const field of [
		"historicalMainHead",
		"historicalSpoolHead",
		"oldMainGenesis",
		"oldSpoolGenesis",
		"newMainGenesis",
	])
		normalizeHead(value[field]);
	return value;
}

function linkSigningBytes(link, purpose) {
	if (!["main", "spool"].includes(purpose)) throw unavailable();
	return Buffer.from(
		JSON.stringify([
			`posta/operational-recovery-staging-link/${purpose}/ed25519/v2`,
			...linkFields.slice(0, -2).flatMap((field) => {
				const value = link[field];
				return headFields.every((headField) =>
					Object.hasOwn(value ?? {}, headField),
				)
					? headFields.map((headField) => value[headField])
					: [value];
			}),
		]),
	);
}

async function verifyHistoricalJournal(path, config) {
	let db;
	let verifier;
	try {
		db = new DatabaseSync(path, { readOnly: true });
		db.exec("PRAGMA query_only=ON");
		verifier = createFreshnessJournalVerifier({
			db,
			installationId: config.installationId,
			storeId: config.storeId,
			generationId: config.generationId,
			epochId: config.epochId,
			policyVersion: config.policyVersion,
			integrityKey: config.integrityKey,
			genesis: config.genesis,
			maxRows: 1_000_000,
			maxBytes: 536_870_912,
			maxJournalEntries: 10_000_000,
			resourceKind: config.resourceKind,
			orderedSpool: config.orderedSpool,
			assertFence: () => true,
		});
		db.exec("BEGIN");
		return await inspectFreshnessJournal(verifier);
	} catch {
		throw unavailable();
	} finally {
		if (verifier)
			try {
				closeFreshnessJournalVerifier(verifier);
			} catch {}
		if (db) {
			try {
				if (db.isTransaction) db.exec("ROLLBACK");
			} catch {}
			try {
				db.close();
			} catch {}
		}
	}
}

function validateIdentity(archive, replay, handover, journal) {
	const replayHandoff = replay.handoff;
	if (
		!replayHandoff ||
		replayHandoff.protocol !==
			"OPERATIONAL_RECOVERY_REPLAY_HANDOFF_CLOSED_V2" ||
		archive.identity.archiveId !== replayHandoff.archiveId ||
		archive.identity.installationId !== handover.payload.installationId ||
		archive.identity.storeId !== handover.payload.storeId ||
		archive.identity.generationId !== handover.payload.oldGenerationId ||
		archive.identity.epochId !== handover.payload.oldEpochId ||
		journal.identity.installationId !== handover.payload.installationId ||
		journal.identity.mainStoreId !== handover.payload.storeId ||
		journal.identity.oldGenerationId !== handover.payload.oldGenerationId ||
		journal.identity.newGenerationId !== handover.payload.newGenerationId ||
		journal.identity.oldEpochId !== handover.payload.oldEpochId ||
		journal.identity.newEpochId !== handover.payload.newEpochId ||
		journal.identity.handoverDigest !== handover.digest ||
		journal.identity.handoverSignerDigest !== handover.signerDigest ||
		replayHandoff.archiveHandoffSha256 !==
			archive.hashes.archiveHandoffSha256 ||
		replayHandoff.archiveManifestSha256 !==
			archive.hashes.archiveManifestSha256 ||
		replayHandoff.archiveSealedSha256 !== archive.hashes.archiveSealedSha256 ||
		replayHandoff.sourceMainSha256 !== archive.hashes.mainSha256 ||
		replayHandoff.sourceSpoolSha256 !== archive.hashes.spoolSha256 ||
		replayHandoff.dirtySha256 !== archive.hashes.dirtySha256 ||
		replay.hashes.replayedMainSha256 !== replayHandoff.replayedMainSha256 ||
		replay.hashes.replayedSpoolSha256 !== replayHandoff.replayedSpoolSha256
	)
		throw unavailable();
}

function publicResult(state) {
	return Object.freeze({
		protocol: "OPERATIONAL_RECOVERY_STAGING_CLOSED_V2",
		stagingId: state.stagingId,
		archiveId: state.link.archiveId,
		workspaceId: state.link.workspaceId,
		archiveHandoffSha256: state.link.archiveHandoffSha256,
		replayFinalizedSha256: state.link.replayFinalizedSha256,
		linkSha256: state.entries.link.sha256,
		manifestSha256: state.entries.manifest.sha256,
		sealedSha256: state.entries.sealed.sha256,
		historicalArtifactBindingVerified: true,
		preReplayCopyIdentityVerified: true,
		stagedCopyBound: true,
		...gates,
	});
}

function assertState(state) {
	if (
		!sameDirectory(state.rootStat, lstatSync(state.stagingRoot)) ||
		!sameStat(state.directoryStat, lstatSync(state.directory)) ||
		readdirSync(state.directory).sort().join("\0") !== expectedNames.join("\0")
	)
		throw unavailable();
	for (const [key, limit, mode] of [
		["main", 536_870_912, 0o600],
		["spool", 536_870_912, 0o600],
		["dirty", 4096, 0o400],
		["link", 65_536, 0o400],
		["manifest", 65_536, 0o400],
		["required", 4096, 0o400],
		["newGenesis", 4096, 0o400],
		["sealed", 65_536, 0o400],
	]) {
		const entry = state.entries[key];
		const current = readPinned(entry.path, limit, state.owner, mode);
		try {
			if (
				!sameStat(entry.stat, current.stat) ||
				entry.sha256 !== current.sha256
			)
				throw unavailable();
		} finally {
			current.bytes.fill(0);
		}
	}
	noSidecars(state.directory);
}

function maybeCrash(point, selected) {
	if (selected === point) throw unavailable();
}

async function stage(config) {
	let archiveSource;
	let replaySource;
	let journalSession;
	let openedArchive;
	let openedReplay;
	let mainKey;
	let spoolKey;
	let committed = false;
	try {
		const handover = assertOperationalAuthorityHandoverClosed(
			config.verifiedHandover,
		);
		journalSession = consumeOperationalRecoveryJournalSealV2(
			config.journalSealCapability,
		);
		const journal = inspectOperationalRecoveryJournalSealV2(journalSession);
		const oldMainKey = journal.keyProvider.read("old-main-journal");
		const oldSpoolKey = journal.keyProvider.read("old-spool-journal");
		mainKey = journal.keyProvider.read("new-main-journal");
		spoolKey = journal.keyProvider.read("new-spool-journal");
		archiveSource = claimOperationalRecoveryHistoricalArchiveForReplay(
			config.archiveSession,
		);
		openedArchive =
			openOperationalRecoveryHistoricalArchiveForReplay(archiveSource);
		replaySource = claimFinalizedOperationalRecoveryReplayV2ForPhysicalStaging(
			config.replayCapability,
		);
		openedReplay =
			openFinalizedOperationalRecoveryReplayV2ForPhysicalStaging(replaySource);
		openedReplay = Object.freeze({
			...openedReplay,
			handoff: parseCanonical(
				openedReplay.bytes.handoff,
				replayHandoffFields,
				65_536,
			),
		});
		validateIdentity(openedArchive, openedReplay, handover, journal);

		const owner = process.geteuid?.() ?? process.getuid?.();
		if (!Number.isSafeInteger(owner) || owner < 0) throw unavailable();
		const rootStat = inspectRoot(config.stagingRoot, owner);
		const directory = mkdtempSync(join(config.stagingRoot, "staging-v2-"));
		chmodSync(directory, 0o700);
		const stagingId = basename(directory);
		if (!stagingIdPattern.test(stagingId)) throw unavailable();
		const historicalMainPath = join(directory, ".archive-main.verify");
		const historicalSpoolPath = join(directory, ".archive-spool.verify");
		writeExclusive(historicalMainPath, openedArchive.bytes.main, owner, 0o400);
		writeExclusive(
			historicalSpoolPath,
			openedArchive.bytes.spool,
			owner,
			0o400,
		);
		maybeCrash("archive-copied", config.crashAfter);
		const historicalMainHead = await verifyHistoricalJournal(
			historicalMainPath,
			{
				installationId: handover.payload.installationId,
				storeId: journal.identity.mainStoreId,
				generationId: journal.identity.oldGenerationId,
				epochId: journal.identity.oldEpochId,
				policyVersion: journal.identity.oldPolicyVersion,
				integrityKey: oldMainKey,
				genesis: journal.oldGenesis.main,
				resourceKind: "main",
				orderedSpool: false,
			},
		);
		const historicalSpoolHead = await verifyHistoricalJournal(
			historicalSpoolPath,
			{
				installationId: handover.payload.installationId,
				storeId: journal.identity.spoolStoreId,
				generationId: journal.identity.oldGenerationId,
				epochId: journal.identity.oldEpochId,
				policyVersion: journal.identity.oldPolicyVersion,
				integrityKey: oldSpoolKey,
				genesis: journal.oldGenesis.spool,
				resourceKind: "spool",
				orderedSpool: true,
			},
		);
		if (!sameHead(historicalMainHead, normalizeHead(handover.payload.oldHead)))
			throw unavailable();
		unlinkSync(historicalMainPath);
		unlinkSync(historicalSpoolPath);
		sealOperationalRecoveryHistoricalArchiveReplayCopy(archiveSource);
		assertOperationalRecoveryHistoricalArchiveReplaySource(archiveSource);
		maybeCrash("history-verified", config.crashAfter);

		const entries = {};
		entries.main = {
			path: join(directory, names.main),
			stat: writeExclusive(
				join(directory, names.main),
				openedReplay.bytes.main,
				owner,
				0o600,
			),
			sha256: sha256(openedReplay.bytes.main),
		};
		entries.spool = {
			path: join(directory, names.spool),
			stat: writeExclusive(
				join(directory, names.spool),
				openedReplay.bytes.spool,
				owner,
				0o600,
			),
			sha256: sha256(openedReplay.bytes.spool),
		};
		if (
			String(entries.main.stat.dev) === openedReplay.stats.main.device &&
			String(entries.main.stat.ino) === openedReplay.stats.main.inode
		)
			throw unavailable();
		if (
			String(entries.spool.stat.dev) === openedReplay.stats.spool.device &&
			String(entries.spool.stat.ino) === openedReplay.stats.spool.inode
		)
			throw unavailable();
		if (
			entries.main.sha256 !== openedReplay.hashes.replayedMainSha256 ||
			entries.spool.sha256 !== openedReplay.hashes.replayedSpoolSha256
		)
			throw unavailable();
		sealFinalizedOperationalRecoveryReplayV2StagingCopy(replaySource);
		assertFinalizedOperationalRecoveryReplayV2StagingSource(replaySource);
		entries.dirty = {
			path: join(directory, names.dirty),
			stat: writeExclusive(
				join(directory, names.dirty),
				dirtyBytes,
				owner,
				0o400,
			),
			sha256: sha256(dirtyBytes),
		};
		entries.required = {
			path: join(directory, names.required),
			stat: writeExclusive(
				join(directory, names.required),
				requiredBytes,
				owner,
				0o400,
			),
			sha256: sha256(requiredBytes),
		};
		entries.newGenesis = {
			path: join(directory, names.newGenesis),
			stat: writeExclusive(
				join(directory, names.newGenesis),
				newGenesisBytes,
				owner,
				0o400,
			),
			sha256: sha256(newGenesisBytes),
		};
		maybeCrash("stores-copied", config.crashAfter);

		if (!hash.test(journal.bindingDigest ?? "")) throw unavailable();
		const mainSigning = deriveOperationalRecoveryStagingSigningIdentity(
			mainKey,
			"main",
		);
		const spoolSigning = deriveOperationalRecoveryStagingSigningIdentity(
			spoolKey,
			"spool",
		);
		if (
			mainSigning.publicKey !== journal.verificationKeys.main ||
			spoolSigning.publicKey !== journal.verificationKeys.spool ||
			journal.verificationBindingDigest !==
				operationalRecoveryStagingVerificationBindingDigest({
					journalSealBindingSha256: journal.bindingDigest,
					mainVerificationKey: mainSigning.publicKey,
					spoolVerificationKey: spoolSigning.publicKey,
				})
		)
			throw unavailable();
		const unsigned = {
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_SIGNED_LINK_CLOSED_V2",
			stagingId,
			archiveId: openedArchive.identity.archiveId,
			workspaceId: openedReplay.identity.workspaceId,
			handoverId: handover.payload.handoverId,
			installationId: handover.payload.installationId,
			mainStoreId: journal.identity.mainStoreId,
			spoolStoreId: journal.identity.spoolStoreId,
			oldGenerationId: journal.identity.oldGenerationId,
			newGenerationId: journal.identity.newGenerationId,
			oldEpochId: journal.identity.oldEpochId,
			newEpochId: journal.identity.newEpochId,
			oldPolicyVersion: journal.identity.oldPolicyVersion,
			newPolicyVersion: journal.identity.newPolicyVersion,
			oldRootVersion: journal.identity.oldRootVersion,
			newRootVersion: journal.identity.newRootVersion,
			handoverDigest: handover.digest,
			handoverSignerDigest: handover.signerDigest,
			journalSealBindingSha256: journal.bindingDigest,
			journalVerificationKeysSha256: journal.verificationBindingDigest,
			archiveHandoffSha256: openedArchive.hashes.archiveHandoffSha256,
			archiveManifestSha256: openedArchive.hashes.archiveManifestSha256,
			archiveSealedSha256: openedArchive.hashes.archiveSealedSha256,
			inventoryManifestSha256: openedArchive.hashes.inventoryManifestSha256,
			archiveMainSha256: openedArchive.hashes.mainSha256,
			archiveSpoolSha256: openedArchive.hashes.spoolSha256,
			dirtySha256: openedArchive.hashes.dirtySha256,
			replayClaimSha256: openedReplay.hashes.claimSha256,
			replayReportSha256: openedReplay.hashes.replayReportSha256,
			replayHandoffSha256: openedReplay.hashes.handoffSha256,
			replayFinalizedSha256: openedReplay.hashes.finalizedSha256,
			replayedMainSha256: openedReplay.hashes.replayedMainSha256,
			replayedSpoolSha256: openedReplay.hashes.replayedSpoolSha256,
			historicalMainHead: normalizeHead(historicalMainHead),
			historicalSpoolHead: normalizeHead(historicalSpoolHead),
			oldMainGenesis: normalizeHead(journal.oldGenesis.main),
			oldSpoolGenesis: normalizeHead(journal.oldGenesis.spool),
			newMainGenesis: normalizeHead(handover.payload.newGenesis),
			stagedMainSha256: entries.main.sha256,
			stagedSpoolSha256: entries.spool.sha256,
			mainVerificationKey: mainSigning.publicKey,
			spoolVerificationKey: spoolSigning.publicKey,
		};
		const link = Object.freeze({
			...unsigned,
			mainSignature: sign(
				null,
				linkSigningBytes(unsigned, "main"),
				mainSigning.privateKey,
			).toString("base64url"),
			spoolSignature: sign(
				null,
				linkSigningBytes(unsigned, "spool"),
				spoolSigning.privateKey,
			).toString("base64url"),
		});
		validateLink(link);
		const linkBytes = canonicalBytes(link, linkFields);
		entries.link = {
			path: join(directory, names.link),
			stat: writeExclusive(
				join(directory, names.link),
				linkBytes,
				owner,
				0o400,
			),
			sha256: sha256(linkBytes),
		};
		const manifest = Object.freeze({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_STAGING_MANIFEST_CLOSED_V2",
			stagingId,
			archiveId: link.archiveId,
			workspaceId: link.workspaceId,
			archiveHandoffSha256: link.archiveHandoffSha256,
			replayFinalizedSha256: link.replayFinalizedSha256,
			linkSha256: entries.link.sha256,
			mainSha256: entries.main.sha256,
			spoolSha256: entries.spool.sha256,
			dirtySha256: entries.dirty.sha256,
			requiredSha256: entries.required.sha256,
			newGenesisSha256: entries.newGenesis.sha256,
			mainDevice: String(entries.main.stat.dev),
			mainInode: String(entries.main.stat.ino),
			mainSize: String(entries.main.stat.size),
			spoolDevice: String(entries.spool.stat.dev),
			spoolInode: String(entries.spool.stat.ino),
			spoolSize: String(entries.spool.stat.size),
		});
		const manifestBytes = canonicalBytes(manifest, manifestFields);
		entries.manifest = {
			path: join(directory, names.manifest),
			stat: writeExclusive(
				join(directory, names.manifest),
				manifestBytes,
				owner,
				0o400,
			),
			sha256: sha256(manifestBytes),
		};
		noSidecars(directory);
		syncDirectory(directory);
		syncDirectory(config.stagingRoot);
		maybeCrash("predecessors-synced", config.crashAfter);
		const sealed = Object.freeze({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_STAGING_SEALED_CLOSED_V2",
			stagingId,
			archiveId: link.archiveId,
			workspaceId: link.workspaceId,
			archiveHandoffSha256: link.archiveHandoffSha256,
			replayFinalizedSha256: link.replayFinalizedSha256,
			linkSha256: entries.link.sha256,
			manifestSha256: entries.manifest.sha256,
			mainSha256: entries.main.sha256,
			spoolSha256: entries.spool.sha256,
			dirtySha256: entries.dirty.sha256,
			requiredSha256: entries.required.sha256,
			newGenesisSha256: entries.newGenesis.sha256,
		});
		const sealedBytes = canonicalBytes(sealed, sealFields);
		entries.sealed = {
			path: join(directory, names.sealed),
			stat: writeExclusive(
				join(directory, names.sealed),
				sealedBytes,
				owner,
				0o400,
			),
			sha256: sha256(sealedBytes),
		};
		syncDirectory(directory);
		syncDirectory(config.stagingRoot);
		const reference = Object.freeze({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_STAGING_REFERENCE_CLOSED_V2",
			stagingId,
			archiveId: link.archiveId,
			workspaceId: link.workspaceId,
			archiveHandoffSha256: link.archiveHandoffSha256,
			replayFinalizedSha256: link.replayFinalizedSha256,
			sealedSha256: entries.sealed.sha256,
		});
		const referenceBytes = canonicalBytes(reference, referenceFields);
		const state = {
			stagingRoot: config.stagingRoot,
			rootStat,
			directory,
			directoryStat: lstatSync(directory),
			owner,
			stagingId,
			entries,
			link,
			manifest,
			sealed,
			reference,
		};
		assertState(state);
		assertOperationalRecoveryHistoricalArchiveReplaySource(archiveSource);
		assertFinalizedOperationalRecoveryReplayV2StagingSource(replaySource);
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, { state, used: false });
		committed = true;
		return Object.freeze({
			capability,
			referenceBytes,
			...publicResult(state),
		});
	} catch {
		throw unavailable();
	} finally {
		if (openedArchive?.bytes)
			for (const bytes of Object.values(openedArchive.bytes)) bytes.fill(0);
		if (openedReplay?.bytes)
			for (const bytes of Object.values(openedReplay.bytes)) bytes.fill(0);
		if (archiveSource)
			try {
				closeOperationalRecoveryHistoricalArchiveReplaySource(archiveSource);
			} catch {}
		if (replaySource)
			try {
				closeFinalizedOperationalRecoveryReplayV2StagingSource(replaySource);
			} catch {}
		if (journalSession)
			try {
				destroyOperationalRecoveryJournalSealV2(journalSession);
			} catch {}
		if (mainKey) mainKey.fill(0);
		if (spoolKey) spoolKey.fill(0);
		void committed;
	}
}

function inspectManifest(value) {
	if (
		value.version !== 2 ||
		value.protocol !== "OPERATIONAL_RECOVERY_STAGING_MANIFEST_CLOSED_V2" ||
		!stagingIdPattern.test(value.stagingId ?? "") ||
		!id.test(value.archiveId ?? "") ||
		!id.test(value.workspaceId ?? "") ||
		![
			"archiveHandoffSha256",
			"replayFinalizedSha256",
			"linkSha256",
			"mainSha256",
			"spoolSha256",
			"dirtySha256",
			"requiredSha256",
			"newGenesisSha256",
		].every((field) => hash.test(value[field] ?? "")) ||
		![
			"mainDevice",
			"mainInode",
			"mainSize",
			"spoolDevice",
			"spoolInode",
			"spoolSize",
		].every((field) => decimal.test(value[field] ?? ""))
	)
		throw unavailable();
	return value;
}

function load(config) {
	let referenceInput;
	const loaded = [];
	try {
		const owner = config.owner;
		const rootStat = inspectRoot(config.stagingRoot, owner);
		referenceInput = config.referenceBytes
			? Object.freeze({
					bytes: Buffer.from(config.referenceBytes),
					sha256: sha256(config.referenceBytes),
				})
			: readPinned(
					join(config.credentialDirectory, names.referenceCredential),
					4096,
					config.credentialOwner,
					0o400,
				);
		const reference = parseCanonical(
			referenceInput.bytes,
			referenceFields,
			4096,
		);
		if (
			reference.version !== 2 ||
			reference.protocol !==
				"OPERATIONAL_RECOVERY_STAGING_REFERENCE_CLOSED_V2" ||
			!stagingIdPattern.test(reference.stagingId ?? "") ||
			!id.test(reference.archiveId ?? "") ||
			!id.test(reference.workspaceId ?? "") ||
			!["archiveHandoffSha256", "replayFinalizedSha256", "sealedSha256"].every(
				(field) => hash.test(reference[field] ?? ""),
			)
		)
			throw unavailable();
		const directory = join(config.stagingRoot, reference.stagingId);
		const directoryStat = lstatSync(directory);
		if (
			realpathSync(directory) !== directory ||
			!directoryStat.isDirectory() ||
			directoryStat.uid !== owner ||
			(directoryStat.mode & 0o777) !== 0o700 ||
			readdirSync(directory).sort().join("\0") !== expectedNames.join("\0")
		)
			throw unavailable();
		const entries = {};
		for (const [key, limit, mode] of [
			["main", 536_870_912, 0o600],
			["spool", 536_870_912, 0o600],
			["dirty", 4096, 0o400],
			["link", 65_536, 0o400],
			["manifest", 65_536, 0o400],
			["required", 4096, 0o400],
			["newGenesis", 4096, 0o400],
			["sealed", 65_536, 0o400],
		]) {
			const read = readPinned(join(directory, names[key]), limit, owner, mode);
			loaded.push(read.bytes);
			entries[key] = {
				path: join(directory, names[key]),
				stat: read.stat,
				sha256: read.sha256,
			};
		}
		const link = validateLink(parseCanonical(loaded[3], linkFields, 65_536));
		const manifest = inspectManifest(
			parseCanonical(loaded[4], manifestFields, 65_536),
		);
		const sealed = parseCanonical(loaded[7], sealFields, 65_536);
		if (
			sealed.version !== 2 ||
			sealed.protocol !== "OPERATIONAL_RECOVERY_STAGING_SEALED_CLOSED_V2" ||
			sealed.stagingId !== reference.stagingId ||
			sealed.archiveId !== reference.archiveId ||
			sealed.workspaceId !== reference.workspaceId ||
			sealed.archiveHandoffSha256 !== reference.archiveHandoffSha256 ||
			sealed.replayFinalizedSha256 !== reference.replayFinalizedSha256 ||
			entries.sealed.sha256 !== reference.sealedSha256 ||
			entries.link.sha256 !== sealed.linkSha256 ||
			entries.manifest.sha256 !== sealed.manifestSha256 ||
			entries.main.sha256 !== sealed.mainSha256 ||
			entries.spool.sha256 !== sealed.spoolSha256 ||
			entries.dirty.sha256 !== sealed.dirtySha256 ||
			entries.required.sha256 !== sealed.requiredSha256 ||
			entries.newGenesis.sha256 !== sealed.newGenesisSha256 ||
			manifest.linkSha256 !== entries.link.sha256 ||
			manifest.mainSha256 !== entries.main.sha256 ||
			manifest.spoolSha256 !== entries.spool.sha256 ||
			manifest.dirtySha256 !== entries.dirty.sha256 ||
			manifest.requiredSha256 !== entries.required.sha256 ||
			manifest.newGenesisSha256 !== entries.newGenesis.sha256 ||
			manifest.stagingId !== reference.stagingId ||
			manifest.archiveId !== reference.archiveId ||
			manifest.workspaceId !== reference.workspaceId ||
			manifest.archiveHandoffSha256 !== reference.archiveHandoffSha256 ||
			manifest.replayFinalizedSha256 !== reference.replayFinalizedSha256 ||
			manifest.mainDevice !== String(entries.main.stat.dev) ||
			manifest.mainInode !== String(entries.main.stat.ino) ||
			manifest.mainSize !== String(entries.main.stat.size) ||
			manifest.spoolDevice !== String(entries.spool.stat.dev) ||
			manifest.spoolInode !== String(entries.spool.stat.ino) ||
			manifest.spoolSize !== String(entries.spool.stat.size) ||
			link.archiveHandoffSha256 !== reference.archiveHandoffSha256 ||
			link.replayFinalizedSha256 !== reference.replayFinalizedSha256 ||
			link.stagingId !== reference.stagingId ||
			link.archiveId !== reference.archiveId ||
			link.workspaceId !== reference.workspaceId
		)
			throw unavailable();
		if (
			!loaded[2].equals(dirtyBytes) ||
			!loaded[5].equals(requiredBytes) ||
			!loaded[6].equals(newGenesisBytes)
		)
			throw unavailable();
		noSidecars(directory);
		const state = {
			stagingRoot: config.stagingRoot,
			rootStat,
			directory,
			directoryStat,
			owner,
			stagingId: reference.stagingId,
			entries,
			link,
			manifest,
			sealed,
			reference,
		};
		assertState(state);
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, { state, used: false });
		return capability;
	} catch {
		throw unavailable();
	} finally {
		for (const bytes of loaded) bytes.fill(0);
		if (referenceInput?.bytes) referenceInput.bytes.fill(0);
	}
}

function testConfig(value, fields) {
	assertFixtureEnvironment();
	return capture(value, fields);
}

function assertFixtureEnvironment() {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
}

export async function prepareOperationalRecoveryStagingV2Fixture(config) {
	try {
		const input = testConfig(config, [
			"archiveSession",
			"replayCapability",
			"verifiedHandover",
			"journalSealCapability",
			"stagingRoot",
			"crashAfter",
		]);
		if (
			typeof input.stagingRoot !== "string" ||
			!input.stagingRoot.startsWith("/") ||
			!new Set([
				"",
				"archive-copied",
				"history-verified",
				"stores-copied",
				"predecessors-synced",
			]).has(input.crashAfter)
		)
			throw unavailable();
		return await stage(input);
	} catch {
		throw unavailable();
	}
}

export async function stageOperationalRecoveryV2(...args) {
	try {
		if (args.length !== 1) throw unavailable();
		const input = capture(args[0], [
			"archiveSession",
			"replayCapability",
			"verifiedHandover",
			"journalSealCapability",
		]);
		const production = productionConfig({
			unit: materializerUnit,
			credentialDirectory: fixed.materializerCredentialDirectory,
		});
		return await stage({
			...input,
			stagingRoot: production.stagingRoot,
			crashAfter: "",
		});
	} catch {
		throw unavailable();
	}
}

export function loadOperationalRecoveryStagingV2Fixture(config) {
	try {
		const input = testConfig(config, ["stagingRoot", "referenceBytes"]);
		if (
			typeof input.stagingRoot !== "string" ||
			!input.stagingRoot.startsWith("/") ||
			!Buffer.isBuffer(input.referenceBytes)
		)
			throw unavailable();
		const owner = process.geteuid?.() ?? process.getuid?.();
		return load({ ...input, owner, credentialOwner: [owner] });
	} catch {
		throw unavailable();
	}
}

// Test-only branded bridge for exercising a future generation package without
// accepting paths, hashes, snapshots or database bytes from the installer.
// Production must use a dedicated fixed-unit loader with the same one-shot
// shape; this bridge deliberately remains unavailable outside the fixture.
export function claimOperationalRecoveryStagingV2ForGenerationFixture(
	capability,
) {
	assertFixtureEnvironment();
	const wrapper = capabilities.get(capability);
	if (!wrapper || wrapper.used) throw unavailable();
	wrapper.used = true;
	capabilities.delete(capability);
	assertState(wrapper.state);
	const source = Object.freeze(Object.create(null));
	generationFixtureSources.set(source, wrapper.state);
	return source;
}

export function openOperationalRecoveryStagingV2ForGenerationFixture(source) {
	assertFixtureEnvironment();
	const state = generationFixtureSources.get(source);
	if (!state) throw unavailable();
	generationFixtureSources.delete(source);
	assertState(state);
	let main;
	let spool;
	try {
		main = readPinned(state.entries.main.path, 536_870_912, state.owner, 0o600);
		spool = readPinned(
			state.entries.spool.path,
			536_870_912,
			state.owner,
			0o600,
		);
		if (
			main.sha256 !== state.entries.main.sha256 ||
			spool.sha256 !== state.entries.spool.sha256
		)
			throw unavailable();
		return Object.freeze({
			protocol: "OPERATIONAL_RECOVERY_STAGING_GENERATION_FIXTURE_SOURCE_V2",
			referenceBytes: canonicalBytes(state.reference, referenceFields),
			mainBytes: main.bytes,
			spoolBytes: spool.bytes,
			staging: publicResult(state),
			protectedPaths: Object.freeze([state.stagingRoot, state.directory]),
			source: Object.freeze({
				mainDevice: String(main.stat.dev),
				mainInode: String(main.stat.ino),
				mainSize: String(main.stat.size),
				mainSha256: main.sha256,
				spoolDevice: String(spool.stat.dev),
				spoolInode: String(spool.stat.ino),
				spoolSize: String(spool.stat.size),
				spoolSha256: spool.sha256,
			}),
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
	} catch {
		main?.bytes.fill(0);
		spool?.bytes.fill(0);
		throw unavailable();
	}
}

function productionConfig(identity) {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.CREDENTIALS_DIRECTORY !== identity.credentialDirectory ||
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
	const credentialDirectory = identity.credentialDirectory;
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
		return Object.freeze({
			stagingRoot: fixed.stagingRoot,
			credentialDirectory,
			owner,
			credentialOwner: [0, owner],
		});
	}
	throw unavailable();
}

export function loadOperationalRecoveryStagingV2(...args) {
	try {
		if (args.length !== 0) throw unavailable();
		return load(
			productionConfig({
				unit: validatorUnit,
				credentialDirectory: fixed.validatorCredentialDirectory,
			}),
		);
	} catch {
		throw unavailable();
	}
}

export function claimOperationalRecoveryStagingV2(capability) {
	const wrapper = capabilities.get(capability);
	if (!wrapper || wrapper.used) throw unavailable();
	wrapper.used = true;
	capabilities.delete(capability);
	assertState(wrapper.state);
	const session = Object.freeze(Object.create(null));
	sessions.set(session, wrapper.state);
	return session;
}

export function inspectOperationalRecoveryStagingV2(session) {
	const state = sessions.get(session);
	if (!state) throw unavailable();
	sessions.delete(session);
	assertState(state);
	return publicResult(state);
}

export function operationalRecoveryStagerV2ProductionIdentity() {
	return Object.freeze({
		archiveRoot: fixed.archiveRoot,
		replayRoot: fixed.replayRoot,
		stagingRoot: fixed.stagingRoot,
		materializerCredentialDirectory: fixed.materializerCredentialDirectory,
		validatorCredentialDirectory: fixed.validatorCredentialDirectory,
		materializerUnit,
		validatorUnit,
	});
}
