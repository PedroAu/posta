// Internal loader for the sealed, offline inputs used by copy-only recovery.
// The public production surface exports only the zero-argument loader. This
// module never opens a database, contacts a provider or grants authority.
import {
	createHash,
	createPublicKey,
	timingSafeEqual,
	verify,
	X509Certificate,
} from "node:crypto";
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
import { parseStrictJson } from "./strict-json.mjs";

const unit = "posta-coordinator-recovery-replay-only.service";
const fixedDirectory = `/run/credentials/${unit}`;
const names = Object.freeze({
	manifest: "posta-recovery-replay-manifest",
	keyring: "posta-recovery-keyring",
	trust: "posta-recovery-sns-trust",
	main: "posta-recovery-main-closed",
	dlq: "posta-recovery-dlq-closed",
});
const limits = Object.freeze({
	manifest: 32_768,
	keyring: 262_144,
	trust: 524_288,
	main: 65_536,
	dlq: 65_536,
});
const manifestFields = Object.freeze([
	"version",
	"installationId",
	"tenantId",
	"storeId",
	"dlqSessionId",
	"generationId",
	"epochId",
	"policyVersion",
	"rootVersion",
	"mainSha256",
	"spoolSha256",
	"dirtySha256",
	"inventoryManifestSha256",
	"keyringSha256",
	"snsTrustSha256",
	"mainBindingSha256",
	"dlqBindingSha256",
	"mainBindingDigest",
	"dlqBindingDigest",
	"observerPublicKeySha256",
]);
const keyringFields = Object.freeze(["version", "installationId", "entries"]);
const keyFields = Object.freeze(["purpose", "keyId", "epochId", "material"]);
const trustFields = Object.freeze([
	"version",
	"installationId",
	"region",
	"topicArn",
	"certificates",
]);
const certificateFields = Object.freeze(["url", "sha256", "pem"]);
const bindingFields = Object.freeze([
	"version",
	"kind",
	"installationId",
	"subjectId",
	"generationId",
	"epochId",
	"rootVersion",
	"bindingDigest",
	"phase",
	"observedStatus",
	"observedAt",
	"observerKeyId",
	"authorityCurrent",
	"authorityHeadVerified",
	"physicalTableBound",
	"signature",
	"publicKeyPem",
]);
const signedBindingFields = bindingFields.slice(0, -2);
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const sessionPattern =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const unavailable = () =>
	new Error("protected recovery replay inputs unavailable");
const capabilities = new WeakMap();
const sessions = new WeakMap();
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

const sameStat = (left, right) =>
	stableFields.every((field) => left[field] === right[field]);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sameBytes = (left, right) =>
	left.length === right.length && timingSafeEqual(left, right);

function credentialAccess(path, directory) {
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

function inspectDirectory(path, owner, group) {
	const stat = lstatSync(path);
	const permissions = stat.mode & 0o777;
	if (
		!stat.isDirectory() ||
		![0, owner].includes(stat.uid) ||
		![0, group].includes(stat.gid) ||
		(permissions & 0o222) !== 0 ||
		(permissions & 0o007) !== 0 ||
		realpathSync(path) !== path
	)
		throw unavailable();
	credentialAccess(path, true);
	return stat;
}

function readCredential(path, limit, owner, group) {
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
		if (
			!before.isFile() ||
			before.nlink !== 1 ||
			![0, owner].includes(before.uid) ||
			![0, group].includes(before.gid) ||
			(permissions & 0o222) !== 0 ||
			(permissions & 0o117) !== 0 ||
			before.size < 1 ||
			before.size > limit
		)
			throw unavailable();
		credentialAccess(path, false);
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
	} finally {
		closeSync(fd);
	}
}

function canonical(bytes, fields, maxDepth = 32) {
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes: bytes.length, maxDepth });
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
	return normalized;
}

function parseManifest(bytes) {
	const value = canonical(bytes, manifestFields);
	if (
		value.version !== 2 ||
		![
			"installationId",
			"tenantId",
			"storeId",
			"generationId",
			"epochId",
			"policyVersion",
			"rootVersion",
		].every((field) => idPattern.test(value[field] ?? "")) ||
		!sessionPattern.test(value.dlqSessionId ?? "") ||
		manifestFields
			.filter((field) => field.endsWith("Sha256") || field.endsWith("Digest"))
			.some((field) => !digestPattern.test(value[field] ?? ""))
	)
		throw unavailable();
	return Object.freeze(value);
}

function parseKeyring(bytes, manifest) {
	const value = canonical(bytes, keyringFields, 16);
	if (
		value.version !== 1 ||
		value.installationId !== manifest.installationId ||
		!Array.isArray(value.entries) ||
		value.entries.length < 2 ||
		value.entries.length > 256
	)
		throw unavailable();
	const entries = [];
	const identities = new Set();
	const materials = [];
	let complete = false;
	try {
		for (const candidate of value.entries) {
			if (
				!candidate ||
				typeof candidate !== "object" ||
				Array.isArray(candidate) ||
				Object.keys(candidate).length !== keyFields.length ||
				keyFields.some((field) => !Object.hasOwn(candidate, field)) ||
				!["dedup", "payload"].includes(candidate.purpose) ||
				!idPattern.test(candidate.keyId ?? "") ||
				!idPattern.test(candidate.epochId ?? "") ||
				typeof candidate.material !== "string" ||
				!/^[A-Za-z0-9_-]{43}$/.test(candidate.material)
			)
				throw unavailable();
			const normalized = Object.fromEntries(
				keyFields.map((field) => [field, candidate[field]]),
			);
			if (JSON.stringify(normalized) !== JSON.stringify(candidate))
				throw unavailable();
			const material = Buffer.from(candidate.material, "base64url");
			materials.push(material);
			if (
				material.length !== 32 ||
				material.toString("base64url") !== candidate.material
			)
				throw unavailable();
			const identity = `${candidate.purpose}\0${candidate.keyId}\0${candidate.epochId}`;
			if (
				identities.has(identity) ||
				materials.slice(0, -1).some((item) => sameBytes(item, material))
			)
				throw unavailable();
			identities.add(identity);
			entries.push(
				Object.freeze({
					purpose: candidate.purpose,
					keyId: candidate.keyId,
					epochId: candidate.epochId,
					material,
				}),
			);
		}
		if (
			entries.filter((entry) => entry.purpose === "dedup").length !== 1 ||
			!entries.some((entry) => entry.purpose === "payload")
		)
			throw unavailable();
		complete = true;
		return Object.freeze(entries);
	} finally {
		if (!complete) for (const material of materials) material.fill(0);
	}
}

function snsCertificateUrl(value, region) {
	let url;
	try {
		url = new URL(value);
	} catch {
		throw unavailable();
	}
	const hostname = `sns.${region}.amazonaws.com`;
	if (
		url.protocol !== "https:" ||
		url.hostname !== hostname ||
		url.port ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		!/^\/SimpleNotificationService-[A-Za-z0-9_-]{1,200}\.pem$/.test(
			url.pathname,
		)
	)
		throw unavailable();
	return url.href;
}

function parseTrust(bytes, manifest) {
	const value = canonical(bytes, trustFields, 16);
	if (
		value.version !== 1 ||
		value.installationId !== manifest.installationId ||
		typeof value.region !== "string" ||
		!/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(value.region) ||
		value.topicArn !==
			`arn:aws:sns:${value.region}:620444453976:posta-ses-events` ||
		!Array.isArray(value.certificates) ||
		value.certificates.length < 1 ||
		value.certificates.length > 16
	)
		throw unavailable();
	const certificates = new Map();
	for (const candidate of value.certificates) {
		if (
			!candidate ||
			typeof candidate !== "object" ||
			Array.isArray(candidate) ||
			Object.keys(candidate).length !== certificateFields.length ||
			certificateFields.some((field) => !Object.hasOwn(candidate, field)) ||
			!digestPattern.test(candidate.sha256 ?? "") ||
			typeof candidate.pem !== "string" ||
			Buffer.byteLength(candidate.pem) > 16_384
		)
			throw unavailable();
		const normalized = Object.fromEntries(
			certificateFields.map((field) => [field, candidate[field]]),
		);
		if (JSON.stringify(normalized) !== JSON.stringify(candidate))
			throw unavailable();
		const url = snsCertificateUrl(candidate.url, value.region);
		let certificate;
		try {
			certificate = new X509Certificate(candidate.pem);
		} catch {
			throw unavailable();
		}
		if (sha256(certificate.raw) !== candidate.sha256 || certificates.has(url))
			throw unavailable();
		certificates.set(url, candidate.pem);
	}
	return Object.freeze({
		region: value.region,
		topicArn: value.topicArn,
		certificates,
	});
}

function bindingBytes(binding) {
	const signed = Object.fromEntries(
		signedBindingFields.map((field) => [field, binding[field]]),
	);
	return Buffer.concat([
		Buffer.from("posta/recovery-closed-binding/v1\0"),
		Buffer.from(JSON.stringify(signed)),
	]);
}

function isCanonicalIsoTimestamp(value) {
	if (typeof value !== "string") return false;
	const timestamp = new Date(value);
	return (
		Number.isFinite(timestamp.getTime()) && timestamp.toISOString() === value
	);
}

function parseBinding(bytes, manifest, kind) {
	const value = canonical(bytes, bindingFields, 16);
	if (
		value.version !== 1 ||
		value.kind !== kind ||
		value.installationId !== manifest.installationId ||
		value.subjectId !==
			(kind === "main" ? manifest.storeId : manifest.dlqSessionId) ||
		value.generationId !== manifest.generationId ||
		value.epochId !== manifest.epochId ||
		value.rootVersion !== manifest.rootVersion ||
		value.bindingDigest !==
			(kind === "main"
				? manifest.mainBindingDigest
				: manifest.dlqBindingDigest) ||
		value.phase !== "CLOSED" ||
		value.observedStatus !== "DYNAMO_OBSERVED_CLOSED" ||
		value.authorityCurrent !== false ||
		value.authorityHeadVerified !== false ||
		value.physicalTableBound !== false ||
		!idPattern.test(value.observerKeyId ?? "") ||
		!isCanonicalIsoTimestamp(value.observedAt) ||
		typeof value.publicKeyPem !== "string" ||
		Buffer.byteLength(value.publicKeyPem) > 4096 ||
		typeof value.signature !== "string" ||
		!/^[A-Za-z0-9_-]{86}$/.test(value.signature)
	)
		throw unavailable();
	let publicKey;
	try {
		publicKey = createPublicKey(value.publicKeyPem);
	} catch {
		throw unavailable();
	}
	const publicBytes = publicKey.export({ type: "spki", format: "der" });
	const signature = Buffer.from(value.signature, "base64url");
	if (
		publicKey.type !== "public" ||
		publicKey.asymmetricKeyType !== "ed25519" ||
		sha256(publicBytes) !== manifest.observerPublicKeySha256 ||
		signature.length !== 64 ||
		signature.toString("base64url") !== value.signature ||
		!verify(null, bindingBytes(value), publicKey, signature)
	)
		throw unavailable();
	return Object.freeze(
		Object.fromEntries(
			signedBindingFields.map((field) => [field, value[field]]),
		),
	);
}

function revalidate(state) {
	const directory = inspectDirectory(state.directory, state.owner, state.group);
	if (!sameStat(directory, state.directoryStat)) throw unavailable();
	for (const [key, entry] of Object.entries(state.files)) {
		const current = readCredential(
			entry.path,
			limits[key],
			state.owner,
			state.group,
		);
		try {
			if (
				!sameStat(current.stat, entry.stat) ||
				current.sha256 !== entry.sha256
			)
				throw unavailable();
		} finally {
			current.bytes.fill(0);
		}
	}
}

function load(directory, owner, group) {
	const directoryStat = inspectDirectory(directory, owner, group);
	const files = Object.create(null);
	let keyring;
	let committed = false;
	try {
		for (const [key, name] of Object.entries(names)) {
			const path = join(directory, name);
			const input = readCredential(path, limits[key], owner, group);
			files[key] = Object.freeze({ path, ...input });
		}
		const manifest = parseManifest(files.manifest.bytes);
		if (
			files.keyring.sha256 !== manifest.keyringSha256 ||
			files.trust.sha256 !== manifest.snsTrustSha256 ||
			files.main.sha256 !== manifest.mainBindingSha256 ||
			files.dlq.sha256 !== manifest.dlqBindingSha256
		)
			throw unavailable();
		keyring = parseKeyring(files.keyring.bytes, manifest);
		const trust = parseTrust(files.trust.bytes, manifest);
		const main = parseBinding(files.main.bytes, manifest, "main");
		const dlq = parseBinding(files.dlq.bytes, manifest, "dlq");
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, {
			used: false,
			directory,
			directoryStat,
			owner,
			group,
			manifest,
			keyring,
			trust,
			main,
			dlq,
			files: Object.freeze(
				Object.fromEntries(
					Object.entries(files).map(([key, entry]) => [
						key,
						Object.freeze({
							path: entry.path,
							stat: entry.stat,
							sha256: entry.sha256,
						}),
					]),
				),
			),
		});
		committed = true;
		return capability;
	} finally {
		for (const entry of Object.values(files)) entry.bytes.fill(0);
		if (!committed && keyring)
			for (const entry of keyring) entry.material.fill(0);
	}
}

export function loadProtectedRecoveryReplayInputs() {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.CREDENTIALS_DIRECTORY !== fixedDirectory ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 2 ||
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
	return load(fixedDirectory, owner, group);
}

export function prepareProtectedRecoveryReplayInputsFixture(directory) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		typeof directory !== "string" ||
		!directory.startsWith("/")
	)
		throw unavailable();
	const owner = process.geteuid?.() ?? process.getuid?.();
	const group = process.getegid?.() ?? process.getgid?.();
	if (!Number.isSafeInteger(owner) || !Number.isSafeInteger(group))
		throw unavailable();
	return load(directory, owner, group);
}

// Internal bridge for the copy-local executor. Not re-exported by the public
// operational module. The returned handle exposes fixed lookups, not raw maps.
export function consumeProtectedRecoveryReplayInputs(capability) {
	const state = capabilities.get(capability);
	if (!state || state.used) throw unavailable();
	revalidate(state);
	state.used = true;
	const session = Object.freeze(Object.create(null));
	sessions.set(session, { ...state, destroyed: false, issuedKeys: new Set() });
	return session;
}

export function inspectProtectedRecoveryReplayInputs(session) {
	const state = sessions.get(session);
	if (!state || state.destroyed) throw unavailable();
	revalidate(state);
	const findKey = (purpose, keyId, epochId) => {
		if (![purpose, keyId, epochId].every((value) => typeof value === "string"))
			throw unavailable();
		const matches = state.keyring.filter(
			(entry) =>
				entry.purpose === purpose &&
				entry.keyId === keyId &&
				entry.epochId === epochId,
		);
		if (matches.length !== 1) throw unavailable();
		const issued = Buffer.from(matches[0].material);
		state.issuedKeys.add(issued);
		return issued;
	};
	const certificateFor = (url) => {
		const pem = state.trust.certificates.get(url);
		if (!pem) throw unavailable();
		return pem;
	};
	return Object.freeze({
		identity: Object.freeze({ ...state.manifest }),
		trust: Object.freeze({
			region: state.trust.region,
			topicArn: state.trust.topicArn,
			certificateFor,
		}),
		bindings: Object.freeze({ main: state.main, dlq: state.dlq }),
		keyProvider: Object.freeze({ readById: findKey }),
		authorityCurrent: false,
		authorityHeadVerified: false,
		physicalTableBound: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	});
}

export function destroyProtectedRecoveryReplayInputs(session) {
	const state = sessions.get(session);
	if (!state || state.destroyed) throw unavailable();
	state.destroyed = true;
	for (const entry of state.keyring) entry.material.fill(0);
	for (const issued of state.issuedKeys) issued.fill(0);
	state.issuedKeys.clear();
	sessions.delete(session);
}

export const recoveryClosedBindingBytesForFixture = (binding) => {
	if (process.env.NODE_ENV !== "test" || process.env.POSTA_TEST_SLICE !== "1")
		throw unavailable();
	return bindingBytes(binding);
};
