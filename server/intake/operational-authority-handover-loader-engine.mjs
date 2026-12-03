// Closed loader for the signed operational-authority handover used by the
// recovery staging V2 unit. Production accepts exactly one systemd credential
// from one fixed credential directory. It has no provider, transport, database,
// configurable path or operational gate.
import { createHash, createPublicKey, timingSafeEqual } from "node:crypto";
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
import {
	assertOperationalAuthorityHandoverClosed,
	verifyOperationalAuthorityHandoverClosed,
} from "./operational-authority-handover-closed-contract.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unit = "posta-coordinator-recovery-staging-v2-materialize.service";
const credentialName = "posta-recovery-authority-handover-v2";
const fixed = Object.freeze({
	credentialDirectory: `/run/credentials/${unit}`,
	credentialName,
	unit,
});
const fields = Object.freeze([
	"version",
	"protocol",
	"expectedDigest",
	"publicKey",
	"envelope",
]);
const digestPattern = /^[0-9a-f]{64}$/;
const publicKeyPattern = /^[A-Za-z0-9_-]{59}$/;
const unavailable = () =>
	new Error("operational authority handover loader unavailable");
const capabilities = new WeakMap();
const sessions = new WeakMap();
const stagingGuards = new WeakMap();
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
const gates = Object.freeze({
	physicalTableBound: false,
	authorityCurrent: false,
	authorityHeadVerified: false,
	recoveryValidated: false,
	recoveryPermitted: false,
	activationPermitted: false,
	production: false,
	clean: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	retryPermitted: false,
	send: false,
	productionReady: false,
});

const same = (left, right, selected = stableFields) =>
	selected.every((field) => left[field] === right[field]);
const ownedBy = (expected, actual) => expected.includes(actual);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest();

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

function readPinned(config) {
	const path = `${config.credentialDirectory}/${credentialName}`;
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
			!ownedBy(config.credentialOwner, before.uid) ||
			!ownedBy(config.credentialGroup, before.gid) ||
			![0o400, 0o440].includes(before.mode & 0o777) ||
			before.size < 1 ||
			before.size > 65_536
		)
			throw unavailable();
		assertNoWrite(path, false);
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
		return Object.freeze({ bytes, stat: before, digest: sha256(bytes) });
	} catch {
		throw unavailable();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function parseCredential(bytes) {
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes: 65_536, maxDepth: 20 });
	} catch {
		throw unavailable();
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== fields.length ||
		fields.some((field) => !Object.hasOwn(value, field)) ||
		value.version !== 1 ||
		value.protocol !== "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2" ||
		!digestPattern.test(value.expectedDigest ?? "") ||
		!publicKeyPattern.test(value.publicKey ?? "")
	)
		throw unavailable();
	let publicKey;
	let publicKeyDer;
	try {
		publicKeyDer = Buffer.from(value.publicKey, "base64url");
		if (
			publicKeyDer.length !== 44 ||
			publicKeyDer.toString("base64url") !== value.publicKey
		)
			throw unavailable();
		publicKey = createPublicKey({
			key: publicKeyDer,
			format: "der",
			type: "spki",
		});
		if (!publicKey.export({ format: "der", type: "spki" }).equals(publicKeyDer))
			throw unavailable();
	} catch {
		throw unavailable();
	} finally {
		publicKeyDer?.fill(0);
	}
	let verified;
	try {
		verified = verifyOperationalAuthorityHandoverClosed({
			envelope: value.envelope,
			publicKey,
			expectedDigest: value.expectedDigest,
		});
	} catch {
		throw unavailable();
	}
	const normalized = {
		version: 1,
		protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2",
		expectedDigest: verified.digest,
		publicKey: value.publicKey,
		envelope: {
			payload: verified.payload,
			signature: verified.signature,
		},
	};
	if (!Buffer.from(`${JSON.stringify(normalized)}\n`).equals(bytes))
		throw unavailable();
	return verified;
}

function load(config) {
	const directoryStat = inspectDirectory(config);
	const credential = readPinned(config);
	try {
		const verified = parseCredential(credential.bytes);
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, {
			config,
			directoryStat,
			credentialStat: credential.stat,
			credentialDigest: credential.digest,
			verified,
			used: false,
		});
		return capability;
	} catch {
		throw unavailable();
	} finally {
		credential.bytes.fill(0);
	}
}

function revalidate(state) {
	const directoryStat = inspectDirectory(state.config);
	if (!same(state.directoryStat, directoryStat, directoryFields))
		throw unavailable();
	const credential = readPinned(state.config);
	try {
		if (
			!same(state.credentialStat, credential.stat) ||
			!timingSafeEqual(state.credentialDigest, credential.digest)
		)
			throw unavailable();
		const current = parseCredential(credential.bytes);
		if (current.digest !== state.verified.digest) throw unavailable();
	} finally {
		credential.bytes.fill(0);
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
		Object.entries(process.env).some(
			([name, value]) =>
				Boolean(value) &&
				(name.startsWith("AWS_") ||
					name.startsWith("SES_") ||
					name.startsWith("SQS_") ||
					["SEND_ENABLED", "TEST_SEND_ENABLED", "EMAIL_PROVIDER"].includes(
						name,
					)),
		) ||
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

export function loadOperationalAuthorityHandoverClosed() {
	try {
		return load(productionConfig());
	} catch {
		throw unavailable();
	}
}

export function prepareOperationalAuthorityHandoverLoaderFixture(config) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		!config ||
		Object.keys(config).join(",") !== "credentialDirectory" ||
		typeof config.credentialDirectory !== "string" ||
		!config.credentialDirectory.startsWith("/")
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
				credentialDirectory: config.credentialDirectory,
				credentialOwner: Object.freeze([owner]),
				credentialGroup: Object.freeze([group]),
			}),
		);
	} catch {
		throw unavailable();
	}
}

export function claimOperationalAuthorityHandoverClosed(capability) {
	const state = capabilities.get(capability);
	if (!state || state.used) throw unavailable();
	state.used = true;
	try {
		revalidate(state);
	} catch {
		throw unavailable();
	}
	const session = Object.freeze(Object.create(null));
	sessions.set(session, { state, used: false });
	return session;
}

export function inspectOperationalAuthorityHandoverClosed(session) {
	const wrapper = sessions.get(session);
	if (!wrapper || wrapper.used) throw unavailable();
	wrapper.used = true;
	sessions.delete(session);
	try {
		revalidate(wrapper.state);
	} catch {
		throw unavailable();
	}
	const handover = assertOperationalAuthorityHandoverClosed(
		wrapper.state.verified,
	);
	return Object.freeze({
		protocol: handover.payload.protocol,
		handoverId: handover.payload.handoverId,
		installationId: handover.payload.installationId,
		storeId: handover.payload.storeId,
		oldGenerationId: handover.payload.oldGenerationId,
		newGenerationId: handover.payload.newGenerationId,
		oldEpochId: handover.payload.oldEpochId,
		newEpochId: handover.payload.newEpochId,
		handoverDigest: handover.digest,
		handoverSignerDigest: handover.signerDigest,
		handoverVerified: true,
		...gates,
	});
}

// Internal bridge for the staging engine. The narrow production wrapper does
// not re-export it. The returned value remains branded by the signing contract.
export function openOperationalAuthorityHandoverForStaging(session) {
	const wrapper = sessions.get(session);
	if (!wrapper || wrapper.used) throw unavailable();
	wrapper.used = true;
	sessions.delete(session);
	try {
		revalidate(wrapper.state);
		return assertOperationalAuthorityHandoverClosed(wrapper.state.verified);
	} catch {
		throw unavailable();
	}
}

// Internal guarded bridge for the productive compositor. It keeps the pinned
// credential state alive until the final check immediately before staging.
export function openOperationalAuthorityHandoverForStagingGuarded(session) {
	const wrapper = sessions.get(session);
	if (!wrapper || wrapper.used) throw unavailable();
	wrapper.used = true;
	sessions.delete(session);
	try {
		revalidate(wrapper.state);
		const verifiedHandover = assertOperationalAuthorityHandoverClosed(
			wrapper.state.verified,
		);
		const guard = Object.freeze(Object.create(null));
		stagingGuards.set(guard, wrapper.state);
		return Object.freeze({ verifiedHandover, guard });
	} catch {
		throw unavailable();
	}
}

export function consumeOperationalAuthorityHandoverStagingGuard(guard) {
	const state = stagingGuards.get(guard);
	if (!state) throw unavailable();
	stagingGuards.delete(guard);
	try {
		revalidate(state);
		return true;
	} catch {
		throw unavailable();
	}
}

export function operationalAuthorityHandoverLoaderProductionIdentity() {
	return fixed;
}
