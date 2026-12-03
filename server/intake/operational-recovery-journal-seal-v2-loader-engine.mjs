// Fixed systemd-credential loader for the recovery journal seal V2. It pins a
// public canonical manifest and a systemd-decrypted keyring without parsing or
// exposing either one. The journal seal engine consumes the opaque capability
// and revalidates both credentials immediately before its own one-shot claim.
import { createHash, timingSafeEqual } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { join } from "node:path";
import { capturePlainData } from "../plain-data.mjs";

const unit = "posta-coordinator-recovery-staging-v2-materialize.service";
const names = Object.freeze({
	manifest: "posta-recovery-journal-manifest-v2",
	keyring: "posta-recovery-journal-keyring-v2",
});
const fixed = Object.freeze({
	unit,
	credentialDirectory: `/run/credentials/${unit}`,
	...names,
});
const limits = Object.freeze({ manifest: 65_536, keyring: 65_536 });
const unavailable = () =>
	new Error("operational recovery journal seal v2 loader unavailable");
const capabilities = new WeakMap();
const guards = new WeakMap();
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
const directoryFields = Object.freeze([
	"dev",
	"ino",
	"uid",
	"gid",
	"mode",
	"nlink",
	"mtimeMs",
	"ctimeMs",
]);

const sameStat = (left, right, fields = stableFields) =>
	fields.every((field) => left[field] === right[field]);
const ownedBy = (expected, actual) => expected.includes(actual);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest();

function capture(value, fields) {
	try {
		const result = capturePlainData(value, fields);
		if (Object.keys(result).length !== fields.length) throw unavailable();
		return result;
	} catch {
		throw unavailable();
	}
}

function zeroBytes(value) {
	try {
		Uint8Array.prototype.fill.call(value, 0);
	} catch {}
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

function inspectDirectory(config) {
	try {
		if (realpathSync(config.credentialDirectory) !== config.credentialDirectory)
			throw unavailable();
		const stat = lstatSync(config.credentialDirectory);
		if (
			!stat.isDirectory() ||
			!ownedBy(config.credentialOwner, stat.uid) ||
			!ownedBy(config.credentialGroup, stat.gid) ||
			![0o500, 0o700].includes(stat.mode & 0o777)
		)
			throw unavailable();
		assertNoWrite(config.credentialDirectory, true);
		return stat;
	} catch {
		throw unavailable();
	}
}

function readPinned(config, kind) {
	const path = join(config.credentialDirectory, names[kind]);
	let fd;
	let bytes;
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
			!ownedBy(config.credentialOwner, before.uid) ||
			!ownedBy(config.credentialGroup, before.gid) ||
			![0o400, 0o440].includes(before.mode & 0o777) ||
			before.size < 1 ||
			before.size > limits[kind]
		)
			throw unavailable();
		assertNoWrite(path, false);
		bytes = Buffer.allocUnsafe(before.size);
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
		return Object.freeze({ bytes, stat: before, digest: sha256(bytes) });
	} catch {
		if (bytes) zeroBytes(bytes);
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function destroyState(state) {
	for (const entry of Object.values(state.files)) zeroBytes(entry.digest);
}

function readAll(config) {
	const directoryStat = inspectDirectory(config);
	const files = Object.create(null);
	let complete = false;
	try {
		for (const kind of Object.keys(names))
			files[kind] = readPinned(config, kind);
		complete = true;
		return Object.freeze({ config, directoryStat, files });
	} finally {
		if (!complete) {
			for (const entry of Object.values(files)) {
				zeroBytes(entry.bytes);
				zeroBytes(entry.digest);
			}
		}
	}
}

function samePinned(expected, current) {
	return (
		sameStat(expected.stat, current.stat) &&
		expected.digest.length === current.digest.length &&
		timingSafeEqual(expected.digest, current.digest)
	);
}

function revalidate(state, releaseBytes) {
	const current = readAll(state.config);
	let valid = false;
	try {
		if (
			!sameStat(state.directoryStat, current.directoryStat, directoryFields) ||
			Object.keys(names).some(
				(kind) => !samePinned(state.files[kind], current.files[kind]),
			)
		)
			throw unavailable();
		valid = true;
		if (releaseBytes)
			return Object.freeze({
				manifestBytes: current.files.manifest.bytes,
				keyringBytes: current.files.keyring.bytes,
			});
	} finally {
		for (const entry of Object.values(current.files)) {
			if (!valid || !releaseBytes) zeroBytes(entry.bytes);
			zeroBytes(entry.digest);
		}
	}
}

function load(config) {
	const initial = readAll(config);
	try {
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, {
			config,
			directoryStat: initial.directoryStat,
			files: Object.freeze(
				Object.fromEntries(
					Object.entries(initial.files).map(([kind, entry]) => [
						kind,
						Object.freeze({ stat: entry.stat, digest: entry.digest }),
					]),
				),
			),
		});
		return capability;
	} finally {
		for (const entry of Object.values(initial.files)) zeroBytes(entry.bytes);
	}
}

function productionConfig() {
	const uid = process.getuid?.();
	const euid = process.geteuid?.();
	const gid = process.getgid?.();
	const egid = process.getegid?.();
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.CREDENTIALS_DIRECTORY !== fixed.credentialDirectory ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 2 ||
		![uid, euid, gid, egid].every(
			(value) => Number.isSafeInteger(value) && value >= 0,
		) ||
		uid !== euid ||
		gid !== egid ||
		euid === 0
	)
		throw unavailable();
	return Object.freeze({
		...fixed,
		credentialOwner: Object.freeze([0, euid]),
		credentialGroup: Object.freeze([0, egid]),
	});
}

export function loadOperationalRecoveryJournalSealV2PinnedCredentials() {
	try {
		return load(productionConfig());
	} catch {
		throw unavailable();
	}
}

export function prepareOperationalRecoveryJournalSealV2CredentialsFixture(
	config,
) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
	const input = capture(config, ["credentialDirectory"]);
	if (
		typeof input.credentialDirectory !== "string" ||
		!input.credentialDirectory.startsWith("/")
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
	try {
		return load(
			Object.freeze({
				...fixed,
				credentialDirectory: input.credentialDirectory,
				credentialOwner: Object.freeze([owner]),
				credentialGroup: Object.freeze([group]),
			}),
		);
	} catch {
		throw unavailable();
	}
}

// Internal bridge for the journal seal engine. Both the source capability and
// the returned guard are WeakMap-branded; objects with matching properties are
// rejected. The returned keyring bytes must be wiped by the caller.
export function claimOperationalRecoveryJournalSealV2PinnedCredentials(
	capability,
) {
	const state = capabilities.get(capability);
	if (!state) throw unavailable();
	capabilities.delete(capability);
	try {
		const bytes = revalidate(state, true);
		const guard = Object.freeze(Object.create(null));
		guards.set(guard, state);
		return Object.freeze({ ...bytes, guard });
	} catch {
		destroyState(state);
		throw unavailable();
	}
}

export function assertOperationalRecoveryJournalSealV2CredentialsCurrent(
	guard,
) {
	const state = guards.get(guard);
	if (!state) throw unavailable();
	try {
		revalidate(state, false);
		return guard;
	} catch {
		throw unavailable();
	}
}

export function closeOperationalRecoveryJournalSealV2Credentials(guard) {
	const state = guards.get(guard);
	if (!state) throw unavailable();
	guards.delete(guard);
	destroyState(state);
}

export function operationalRecoveryJournalSealV2LoaderProductionIdentity() {
	return fixed;
}
