// Durable, fail-closed handoff from the unprivileged recovery materializer to
// a later root publisher. This file never installs /etc credentials and never
// grants recovery, activation, ACK, delete or send authority.
import { createHash, timingSafeEqual } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { parseStrictJson } from "./strict-json.mjs";

const unit = "posta-coordinator-recovery-staging-v2-materialize.service";
const fixed = Object.freeze({
	root: "/var/lib/posta-recovery/staging-reference-candidate-v2",
	credentialDirectory: `/run/credentials/${unit}`,
	referenceName: "pending.ref",
	sealName: "pending.sealed",
});
const fields = Object.freeze([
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
	new Error("operational recovery staging reference candidate unavailable");
const stable = Object.freeze([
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
	stable.every((field) => left[field] === right[field]);

function canonicalReference(referenceBytes) {
	if (!Buffer.isBuffer(referenceBytes) || referenceBytes.length > 4096)
		throw unavailable();
	let value;
	try {
		value = parseStrictJson(referenceBytes, {
			maxBytes: 4096,
			maxDepth: 8,
		});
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
	if (
		normalized.version !== 2 ||
		normalized.protocol !==
			"OPERATIONAL_RECOVERY_STAGING_REFERENCE_CLOSED_V2" ||
		!stagingId.test(normalized.stagingId ?? "") ||
		!["archiveId", "workspaceId"].every((field) =>
			id.test(normalized[field] ?? ""),
		) ||
		!["archiveHandoffSha256", "replayFinalizedSha256", "sealedSha256"].every(
			(field) => digest.test(normalized[field] ?? ""),
		)
	)
		throw unavailable();
	const canonical = Buffer.from(`${JSON.stringify(normalized)}\n`);
	if (!canonical.equals(referenceBytes)) throw unavailable();
	return canonical;
}

function assertRoot(root, owner, group) {
	try {
		if (realpathSync(root) !== root) throw unavailable();
		const stat = lstatSync(root);
		if (
			!stat.isDirectory() ||
			stat.uid !== owner ||
			stat.gid !== group ||
			(stat.mode & 0o777) !== 0o700
		)
			throw unavailable();
		accessSync(root, constants.R_OK | constants.W_OK | constants.X_OK);
		return stat;
	} catch {
		throw unavailable();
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

function readPinned(path, owner, group) {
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
			before.nlink !== 1 ||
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
		return bytes;
	} catch {
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function writeExclusive(path, bytes) {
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

function sealFor(reference) {
	return Buffer.from(
		`${JSON.stringify({
			version: 1,
			protocol: "OPERATIONAL_RECOVERY_STAGING_PUBLICATION_CANDIDATE_V1",
			stagingId: reference.stagingId,
			referenceSha256: createHash("sha256")
				.update(reference.bytes)
				.digest("hex"),
		})}\n`,
	);
}

function inspectSeal(bytes, reference) {
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes: 4096, maxDepth: 4 });
	} catch {
		throw unavailable();
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== sealFields.length ||
		sealFields.some((field) => !Object.hasOwn(value, field)) ||
		value.version !== 1 ||
		value.protocol !==
			"OPERATIONAL_RECOVERY_STAGING_PUBLICATION_CANDIDATE_V1" ||
		value.stagingId !== reference.stagingId ||
		value.referenceSha256 !==
			createHash("sha256").update(reference.bytes).digest("hex") ||
		!Buffer.from(`${JSON.stringify(value)}\n`).equals(bytes)
	)
		throw unavailable();
}

function install({ root, owner, group, referenceBytes }) {
	const canonical = canonicalReference(referenceBytes);
	const reference = Object.freeze({
		bytes: canonical,
		stagingId: JSON.parse(canonical).stagingId,
	});
	const referencePath = join(root, fixed.referenceName);
	const sealPath = join(root, fixed.sealName);
	const sealBytes = sealFor(reference);
	try {
		assertRoot(root, owner, group);
		const entries = readdirSync(root).sort();
		const expected = [fixed.referenceName, fixed.sealName].sort();
		if (
			entries.length !== 0 &&
			JSON.stringify(entries) !== JSON.stringify(expected)
		)
			throw unavailable();
		if (entries.length === expected.length) {
			const existing = readPinned(referencePath, owner, group);
			const existingSeal = readPinned(sealPath, owner, group);
			try {
				if (
					existing.length !== canonical.length ||
					!timingSafeEqual(existing, canonical)
				)
					throw unavailable();
				inspectSeal(existingSeal, {
					bytes: existing,
					stagingId: reference.stagingId,
				});
				syncDirectory(root);
				return Object.freeze({ installed: false, idempotent: true });
			} finally {
				existing.fill(0);
				existingSeal.fill(0);
			}
		}
		writeExclusive(referencePath, canonical);
		syncDirectory(root);
		writeExclusive(sealPath, sealBytes);
		syncDirectory(root);
		const installed = readPinned(referencePath, owner, group);
		const installedSeal = readPinned(sealPath, owner, group);
		try {
			if (
				installed.length !== canonical.length ||
				!timingSafeEqual(installed, canonical)
			)
				throw unavailable();
			inspectSeal(installedSeal, {
				bytes: installed,
				stagingId: reference.stagingId,
			});
		} finally {
			installed.fill(0);
			installedSeal.fill(0);
		}
		return Object.freeze({ installed: true, idempotent: false });
	} catch {
		throw unavailable();
	} finally {
		sealBytes.fill(0);
		canonical.fill(0);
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
		root: fixed.root,
		owner: process.geteuid(),
		group: process.getegid(),
	});
}

export function installOperationalRecoveryStagingReferenceCandidate(
	referenceBytes,
) {
	try {
		return install({ ...productionConfig(), referenceBytes });
	} catch {
		throw unavailable();
	}
}

export function installOperationalRecoveryStagingReferenceCandidateFixture(
	config,
) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		!config ||
		Object.keys(config).sort().join(",") !== "referenceBytes,root" ||
		typeof config.root !== "string" ||
		!config.root.startsWith("/")
	)
		throw unavailable();
	const owner = process.geteuid?.() ?? process.getuid?.();
	const group = process.getegid?.() ?? process.getgid?.();
	return install({ ...config, owner, group });
}

export function operationalRecoveryStagingReferenceCandidateIdentity() {
	return fixed;
}
