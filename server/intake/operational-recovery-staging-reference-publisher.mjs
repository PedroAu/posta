// Root-only, networkless publisher for a sealed staging-reference candidate.
// It never removes the candidate, invokes the validator or opens any recovery,
// authority, ACK, delete, retry, send or production gate.
import { createHash, timingSafeEqual } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { parseStrictJson } from "./strict-json.mjs";

const unit = "posta-coordinator-recovery-staging-v2-publish.service";
const fixed = Object.freeze({
	unit,
	sourceRoot: "/var/lib/posta-recovery/staging-reference-candidate-v2",
	destinationRoot: "/etc/posta/recovery",
	referenceName: "pending.ref",
	sealName: "pending.sealed",
	targetName: "posta-recovery-staging-ref.json",
	temporaryName: ".posta-recovery-staging-ref.publish",
});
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
const sealFields = Object.freeze([
	"version",
	"protocol",
	"stagingId",
	"referenceSha256",
]);
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const stagingId = /^staging-v2-[A-Za-z0-9_-]{6,64}$/;
const digest = /^[a-f0-9]{64}$/;
const unavailable = () =>
	new Error("operational recovery staging reference publisher unavailable");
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

const sameStat = (left, right) =>
	stableFields.every((field) => left[field] === right[field]);
const sameBytes = (left, right) =>
	left.length === right.length && timingSafeEqual(left, right);

function canonical(bytes, fields, maxDepth) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 4096)
		throw unavailable();
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes: 4096, maxDepth });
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

function parseReference(bytes) {
	const value = canonical(bytes, referenceFields, 8);
	if (
		value.version !== 2 ||
		value.protocol !== "OPERATIONAL_RECOVERY_STAGING_REFERENCE_CLOSED_V2" ||
		!stagingId.test(value.stagingId ?? "") ||
		!["archiveId", "workspaceId"].every((field) =>
			id.test(value[field] ?? ""),
		) ||
		!["archiveHandoffSha256", "replayFinalizedSha256", "sealedSha256"].every(
			(field) => digest.test(value[field] ?? ""),
		)
	)
		throw unavailable();
	return value;
}

function parseSeal(bytes, referenceBytes, reference) {
	const value = canonical(bytes, sealFields, 4);
	if (
		value.version !== 1 ||
		value.protocol !==
			"OPERATIONAL_RECOVERY_STAGING_PUBLICATION_CANDIDATE_V1" ||
		value.stagingId !== reference.stagingId ||
		value.referenceSha256 !==
			createHash("sha256").update(referenceBytes).digest("hex")
	)
		throw unavailable();
	return value;
}

function inspectDirectory(path, owner, group, modes, writable) {
	try {
		if (realpathSync(path) !== path) throw unavailable();
		const stat = lstatSync(path);
		if (
			!stat.isDirectory() ||
			stat.uid !== owner ||
			stat.gid !== group ||
			!modes.includes(stat.mode & 0o777)
		)
			throw unavailable();
		accessSync(
			path,
			constants.R_OK | constants.X_OK | (writable ? constants.W_OK : 0),
		);
		return stat;
	} catch {
		throw unavailable();
	}
}

function readPinned(path, owner, group, nlinks = [1]) {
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
			before.uid !== owner ||
			before.gid !== group ||
			(before.mode & 0o777) !== 0o400 ||
			!nlinks.includes(before.nlink) ||
			before.size < 1 ||
			before.size > 4096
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
		return Object.freeze({ bytes, stat: before });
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

function writeTemporary(path, bytes) {
	let fd;
	try {
		fd = openSync(
			path,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW |
				constants.O_CLOEXEC,
			0o600,
		);
		let offset = 0;
		while (offset < bytes.length) {
			const count = writeSync(fd, bytes, offset, bytes.length - offset, null);
			if (!count) throw unavailable();
			offset += count;
		}
		fsyncSync(fd);
		fchmodSync(fd, 0o400);
		fsyncSync(fd);
	} catch {
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function fileExists(path) {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		if (error?.code === "ENOENT") return false;
		throw unavailable();
	}
}

function verifyExisting(path, bytes, owner, group, nlinks = [1]) {
	const existing = readPinned(path, owner, group, nlinks);
	try {
		if (!sameBytes(existing.bytes, bytes)) throw unavailable();
		parseReference(existing.bytes);
		return existing.stat;
	} finally {
		existing.bytes.fill(0);
	}
}

function revalidateSource(state) {
	const reference = readPinned(
		state.referencePath,
		state.sourceOwner,
		state.sourceGroup,
	);
	const seal = readPinned(state.sealPath, state.sourceOwner, state.sourceGroup);
	try {
		if (
			!sameStat(reference.stat, state.referenceStat) ||
			!sameStat(seal.stat, state.sealStat) ||
			!sameBytes(reference.bytes, state.referenceBytes) ||
			!sameBytes(seal.bytes, state.sealBytes)
		)
			throw unavailable();
		parseSeal(seal.bytes, reference.bytes, parseReference(reference.bytes));
	} finally {
		reference.bytes.fill(0);
		seal.bytes.fill(0);
	}
}

function loadSource(config) {
	const sourceStat = lstatSync(config.sourceRoot);
	if (sourceStat.uid === 0) throw unavailable();
	inspectDirectory(
		config.sourceRoot,
		sourceStat.uid,
		sourceStat.gid,
		[0o700],
		false,
	);
	if (
		readdirSync(config.sourceRoot).sort().join("\0") !==
		[fixed.referenceName, fixed.sealName].sort().join("\0")
	)
		throw unavailable();
	const referencePath = join(config.sourceRoot, fixed.referenceName);
	const sealPath = join(config.sourceRoot, fixed.sealName);
	const reference = readPinned(referencePath, sourceStat.uid, sourceStat.gid);
	const seal = readPinned(sealPath, sourceStat.uid, sourceStat.gid);
	try {
		const parsed = parseReference(reference.bytes);
		parseSeal(seal.bytes, reference.bytes, parsed);
		return Object.freeze({
			referencePath,
			sealPath,
			sourceOwner: sourceStat.uid,
			sourceGroup: sourceStat.gid,
			referenceBytes: Buffer.from(reference.bytes),
			sealBytes: Buffer.from(seal.bytes),
			referenceStat: reference.stat,
			sealStat: seal.stat,
			stagingId: parsed.stagingId,
		});
	} finally {
		reference.bytes.fill(0);
		seal.bytes.fill(0);
	}
}

function reconcileTemporary(config, state, temporaryPath, targetPath) {
	if (!fileExists(temporaryPath)) return false;
	const temporaryStat = verifyExisting(
		temporaryPath,
		state.referenceBytes,
		config.destinationOwner,
		config.destinationGroup,
		[1, 2],
	);
	if (fileExists(targetPath)) {
		const targetStat = verifyExisting(
			targetPath,
			state.referenceBytes,
			config.destinationOwner,
			config.destinationGroup,
			[1, 2],
		);
		if (
			temporaryStat.dev === targetStat.dev &&
			temporaryStat.ino === targetStat.ino
		) {
			if (temporaryStat.nlink !== 2 || targetStat.nlink !== 2)
				throw unavailable();
		} else if (temporaryStat.nlink !== 1 || targetStat.nlink !== 1) {
			throw unavailable();
		}
		unlinkSync(temporaryPath);
		syncDirectory(config.destinationRoot);
		verifyExisting(
			targetPath,
			state.referenceBytes,
			config.destinationOwner,
			config.destinationGroup,
		);
		return true;
	}
	if (temporaryStat.nlink !== 1) throw unavailable();
	linkSync(temporaryPath, targetPath);
	syncDirectory(config.destinationRoot);
	unlinkSync(temporaryPath);
	syncDirectory(config.destinationRoot);
	verifyExisting(
		targetPath,
		state.referenceBytes,
		config.destinationOwner,
		config.destinationGroup,
	);
	return true;
}

function publish(config) {
	let state;
	try {
		state = loadSource(config);
		inspectDirectory(
			config.destinationRoot,
			config.destinationOwner,
			config.destinationGroup,
			[0o700, 0o750],
			true,
		);
		const temporaryPath = join(config.destinationRoot, fixed.temporaryName);
		const targetPath = join(config.destinationRoot, fixed.targetName);
		if (reconcileTemporary(config, state, temporaryPath, targetPath)) {
			revalidateSource(state);
			return Object.freeze({
				installed: true,
				idempotent: true,
				reconciled: true,
				stagingId: state.stagingId,
			});
		}
		if (fileExists(targetPath)) {
			verifyExisting(
				targetPath,
				state.referenceBytes,
				config.destinationOwner,
				config.destinationGroup,
			);
			revalidateSource(state);
			syncDirectory(config.destinationRoot);
			return Object.freeze({
				installed: false,
				idempotent: true,
				reconciled: false,
				stagingId: state.stagingId,
			});
		}
		writeTemporary(temporaryPath, state.referenceBytes);
		linkSync(temporaryPath, targetPath);
		syncDirectory(config.destinationRoot);
		unlinkSync(temporaryPath);
		syncDirectory(config.destinationRoot);
		verifyExisting(
			targetPath,
			state.referenceBytes,
			config.destinationOwner,
			config.destinationGroup,
		);
		revalidateSource(state);
		return Object.freeze({
			installed: true,
			idempotent: false,
			reconciled: false,
			stagingId: state.stagingId,
		});
	} catch {
		throw unavailable();
	} finally {
		if (state?.referenceBytes) state.referenceBytes.fill(0);
		if (state?.sealBytes) state.sealBytes.fill(0);
	}
}

function productionConfig() {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 2 ||
		typeof process.geteuid !== "function" ||
		typeof process.getegid !== "function" ||
		process.getuid() !== 0 ||
		process.geteuid() !== 0 ||
		process.getgid() !== 0 ||
		process.getegid() !== 0 ||
		Object.entries(process.env).some(
			([name, value]) =>
				Boolean(value) &&
				(name.startsWith("AWS_") ||
					name.startsWith("SES_") ||
					name.startsWith("SQS_") ||
					name === "SEND_ENABLED" ||
					name === "TEST_SEND_ENABLED"),
		)
	)
		throw unavailable();
	return Object.freeze({
		sourceRoot: fixed.sourceRoot,
		destinationRoot: fixed.destinationRoot,
		destinationOwner: 0,
		destinationGroup: 0,
	});
}

export function publishOperationalRecoveryStagingReference(...unexpected) {
	if (unexpected.length !== 0) throw unavailable();
	return publish(productionConfig());
}

export function publishOperationalRecoveryStagingReferenceFixture(config) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		!config ||
		Object.keys(config).sort().join(",") !== "destinationRoot,sourceRoot" ||
		![config.sourceRoot, config.destinationRoot].every(
			(path) => typeof path === "string" && path.startsWith("/"),
		)
	)
		throw unavailable();
	const destination = lstatSync(config.destinationRoot);
	return publish({
		...config,
		destinationOwner: destination.uid,
		destinationGroup: destination.gid,
	});
}

export function operationalRecoveryStagingReferencePublisherIdentity() {
	return fixed;
}
