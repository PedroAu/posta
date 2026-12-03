// Negative-only host preflight for the operational v2 mediator. A canonical
// unavailable response is observable, but it does not prove API Gateway,
// Lambda, mTLS, mediator identity or challenge verification. It can never
// grant admission or be treated as a successful readiness check.
import {
	constants,
	createPrivateKey,
	createPublicKey,
	randomBytes,
	sign,
	timingSafeEqual,
	X509Certificate,
} from "node:crypto";
import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { capturePlainData } from "../plain-data.mjs";
import { validateDlqServerCaPem } from "./bound-dlq-public-binding.mjs";
import { inspectProtectedCoordinatorCredential } from "./protected-coordinator-credential.mjs";
import { loadProtectedDlqPublicFiles } from "./protected-dlq-source.mjs";
import { parseStrictJson } from "./strict-json.mjs";

export const closedMediatorPreflightPath = "/v2/mediator/preflight";
const unavailable = () => new Error("closed mediator preflight unavailable");
const hashPattern = /^[0-9a-f]{64}$/;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const challengePattern = /^[A-Za-z0-9_-]{43}$/;
const fixedUnit = "posta-mediator-preflight.service";
const fixedCredentialDirectory = `/run/credentials/${fixedUnit}`;
const fixedCredentialNames = Object.freeze({
	privateKey: "posta-dlq-client-key",
	trust: "posta-dlq-trust",
});
const requestFields = [
	"format",
	"request",
	"challenge",
	"issuedAt",
	"expiresAt",
	"installationId",
	"generationId",
	"epochId",
	"sessionId",
	"apiId",
	"certificateSha256",
	"rootVersion",
	"bindingDigest",
];
const identityFields = [
	"installationId",
	"generationId",
	"epochId",
	"sessionId",
	"apiId",
	"certificateSha256",
	"rootVersion",
	"bindingDigest",
	"systemdCredentialObserved",
	"credentialKeyMatchesCertificate",
	"freshnessProved",
	"admission",
	"ack",
	"deletePermitted",
	"send",
];

function exact(value, fields) {
	let captured;
	try {
		captured = capturePlainData(value, fields);
	} catch {
		throw unavailable();
	}
	if (Object.keys(captured).length !== fields.length) throw unavailable();
	return captured;
}

function canonicalTime(value) {
	if (typeof value !== "string" || value.length !== 24) throw unavailable();
	const milliseconds = Date.parse(value);
	if (
		!Number.isFinite(milliseconds) ||
		new Date(milliseconds).toISOString() !== value
	)
		throw unavailable();
	return milliseconds;
}

export function captureClosedMediatorPreflightRequest(value, now = Date.now()) {
	const input = exact(value, requestFields);
	const issuedAt = canonicalTime(input.issuedAt);
	const expiresAt = canonicalTime(input.expiresAt);
	if (
		input.format !== 1 ||
		input.request !== "closed-preflight" ||
		!challengePattern.test(input.challenge ?? "") ||
		!Number.isFinite(now) ||
		now < issuedAt - 5_000 ||
		now >= expiresAt ||
		expiresAt <= issuedAt ||
		expiresAt - issuedAt > 15_000 ||
		![
			input.installationId,
			input.generationId,
			input.epochId,
			input.rootVersion,
		].every((value) => idPattern.test(value ?? "")) ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
			input.sessionId ?? "",
		)
	) {
		throw unavailable();
	}
	if (
		!/^[a-z0-9]{5,20}$/.test(input.apiId ?? "") ||
		!hashPattern.test(input.certificateSha256 ?? "") ||
		!hashPattern.test(input.bindingDigest ?? "")
	)
		throw unavailable();
	return Object.freeze({ ...input });
}

export function closedMediatorPreflightSigningBytes(value, now = Date.now()) {
	const request = captureClosedMediatorPreflightRequest(value, now);
	return Buffer.from(
		JSON.stringify(["posta/mediator-closed-preflight/v1", request]),
	);
}

function checkedIdentity(value) {
	const identity = exact(value, identityFields);
	if (
		identity.systemdCredentialObserved !== true ||
		identity.credentialKeyMatchesCertificate !== true ||
		identity.freshnessProved !== false ||
		identity.admission !== false ||
		identity.ack !== false ||
		identity.deletePermitted !== false ||
		identity.send !== false
	)
		throw unavailable();
	return identity;
}

function checkedOrigin(value) {
	let target;
	try {
		target = new URL(value);
	} catch {
		throw unavailable();
	}
	if (
		target.protocol !== "https:" ||
		target.username ||
		target.password ||
		target.pathname !== "/" ||
		target.search ||
		target.hash ||
		target.origin !== value
	)
		throw unavailable();
	return target;
}

function privateCredential(privateKeyBytes, certificatePem, identity) {
	if (
		!Buffer.isBuffer(privateKeyBytes) ||
		privateKeyBytes.length < 1 ||
		privateKeyBytes.length > 16_384
	)
		throw unavailable();
	let privateKey;
	let certificate;
	try {
		privateKey = createPrivateKey(privateKeyBytes);
		certificate = new X509Certificate(certificatePem);
	} catch {
		throw unavailable();
	}
	const now = Date.now();
	const validFrom = Date.parse(certificate.validFrom);
	const validTo = Date.parse(certificate.validTo);
	if (
		!Number.isFinite(now) ||
		!Number.isFinite(validFrom) ||
		!Number.isFinite(validTo) ||
		now < validFrom ||
		now >= validTo ||
		privateKey.asymmetricKeyType !== "rsa" ||
		certificate.publicKey.asymmetricKeyType !== "rsa" ||
		certificate.fingerprint256.replaceAll(":", "").toLowerCase() !==
			identity.certificateSha256
	)
		throw unavailable();
	const actual = createPublicKey(privateKey).export({
		type: "spki",
		format: "der",
	});
	const expected = certificate.publicKey.export({
		type: "spki",
		format: "der",
	});
	if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
		throw unavailable();
	return { privateKey, certificate };
}

function negativeResult() {
	return Object.freeze({
		canonicalUnavailableObserved: true,
		ready: false,
		httpStatus: 503,
		mediatorIdentityProved: false,
		mutualTlsProved: false,
		challengeProved: false,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	});
}

function validateResponse(statusCode, headers, bytes) {
	if (
		statusCode !== 503 ||
		!headers ||
		!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
			headers["content-type"] ?? "",
		) ||
		(headers.location ?? null) !== null ||
		bytes.length !== 23 ||
		bytes.toString("utf8") !== '{"error":"unavailable"}'
	)
		throw unavailable();
	return negativeResult();
}

function readFixedCredential(name, limit) {
	const directoryBefore = lstatSync(fixedCredentialDirectory);
	const allowedOwner =
		typeof process.getuid === "function" ? process.getuid() : -1;
	if (
		!directoryBefore.isDirectory() ||
		![0, allowedOwner].includes(directoryBefore.uid) ||
		(directoryBefore.mode & 0o022) !== 0 ||
		realpathSync(fixedCredentialDirectory) !== fixedCredentialDirectory
	)
		throw unavailable();
	const path = join(fixedCredentialDirectory, name);
	if (realpathSync(path) !== path) throw unavailable();
	const fd = openSync(
		path,
		fsConstants.O_RDONLY |
			fsConstants.O_NOFOLLOW |
			fsConstants.O_CLOEXEC |
			fsConstants.O_NONBLOCK,
	);
	try {
		const before = fstatSync(fd);
		if (
			!before.isFile() ||
			![0, allowedOwner].includes(before.uid) ||
			before.nlink !== 1 ||
			(before.mode & 0o222) !== 0 ||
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
		const current = lstatSync(path);
		const directoryAfter = lstatSync(fixedCredentialDirectory);
		if (
			after.dev !== before.dev ||
			after.ino !== before.ino ||
			after.size !== before.size ||
			after.mtimeMs !== before.mtimeMs ||
			after.ctimeMs !== before.ctimeMs ||
			current.dev !== before.dev ||
			current.ino !== before.ino ||
			directoryAfter.dev !== directoryBefore.dev ||
			directoryAfter.ino !== directoryBefore.ino
		)
			throw unavailable();
		return bytes;
	} finally {
		closeSync(fd);
	}
}

export async function performClosedMediatorPreflight(options) {
	const input = exact(options, [
		"identity",
		"origin",
		"certificatePem",
		"privateKeyBytes",
		"serverCaPem",
		"timeoutMs",
	]);
	const identity = checkedIdentity(input.identity);
	const target = checkedOrigin(input.origin);
	if (
		typeof input.certificatePem !== "string" ||
		Buffer.byteLength(input.certificatePem) > 16_384 ||
		typeof input.serverCaPem !== "string" ||
		!Number.isSafeInteger(input.timeoutMs) ||
		input.timeoutMs < 1 ||
		input.timeoutMs > 15_000
	)
		throw unavailable();
	validateDlqServerCaPem(input.serverCaPem);
	const { privateKey } = privateCredential(
		input.privateKeyBytes,
		input.certificatePem,
		identity,
	);
	const now = Date.now();
	const challenge = randomBytes(32).toString("base64url");
	const requestBody = Object.freeze({
		format: 1,
		request: "closed-preflight",
		challenge,
		issuedAt: new Date(now).toISOString(),
		expiresAt: new Date(now + 10_000).toISOString(),
		installationId: identity.installationId,
		generationId: identity.generationId,
		epochId: identity.epochId,
		sessionId: identity.sessionId,
		apiId: identity.apiId,
		certificateSha256: identity.certificateSha256,
		rootVersion: identity.rootVersion,
		bindingDigest: identity.bindingDigest,
	});
	const body = JSON.stringify(
		captureClosedMediatorPreflightRequest(requestBody, now),
	);
	const signature = sign(
		"sha256",
		closedMediatorPreflightSigningBytes(requestBody, now),
		{
			key: privateKey,
			padding: constants.RSA_PKCS1_PSS_PADDING,
			saltLength: 32,
		},
	).toString("base64url");
	return await new Promise((resolve, reject) => {
		let settled = false;
		let size = 0;
		const chunks = [];
		const fail = () => {
			if (!settled) {
				settled = true;
				reject(unavailable());
			}
		};
		const request = httpsRequest(
			{
				protocol: "https:",
				hostname: target.hostname,
				port: target.port || 443,
				path: closedMediatorPreflightPath,
				method: "POST",
				// Node TLS does not accept a PrivateKeyObject here. These are the
				// original protected PEM bytes, already parsed and SPKI-matched above.
				key: input.privateKeyBytes,
				cert: input.certificatePem,
				ca: input.serverCaPem,
				rejectUnauthorized: true,
				minVersion: "TLSv1.2",
				agent: false,
				headers: {
					accept: "application/json",
					"cache-control": "no-store",
					"content-type": "application/json",
					"content-length": Buffer.byteLength(body),
					"x-posta-signature": signature,
				},
			},
			(response) => {
				response.on("data", (chunk) => {
					size += chunk.length;
					if (size > 256) request.destroy();
					else chunks.push(Buffer.from(chunk));
				});
				response.once("aborted", fail);
				response.once("error", fail);
				response.once("end", () => {
					if (settled) return;
					try {
						const result = validateResponse(
							response.statusCode,
							response.headers,
							Buffer.concat(chunks, size),
						);
						settled = true;
						resolve(result);
					} catch {
						fail();
					}
				});
			},
		);
		const timer = setTimeout(
			() => request.destroy(unavailable()),
			input.timeoutMs,
		);
		request.once("error", fail);
		request.once("close", () => clearTimeout(timer));
		request.end(body);
	});
}

export async function runFixedClosedMediatorPreflight() {
	let privateKeyBytes;
	let trustBytes;
	try {
		if (
			process.platform !== "linux" ||
			process.env.NODE_ENV !== "test" ||
			process.env.CREDENTIALS_DIRECTORY !== fixedCredentialDirectory ||
			process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
			!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
			process.argv.length !== 2
		)
			throw unavailable();
		privateKeyBytes = readFixedCredential(
			fixedCredentialNames.privateKey,
			16_384,
		);
		trustBytes = readFixedCredential(fixedCredentialNames.trust, 16_384);
		const trust = parseStrictJson(trustBytes, {
			maxBytes: 16_384,
			maxDepth: 12,
		});
		const publicFiles = loadProtectedDlqPublicFiles();
		const identity = inspectProtectedCoordinatorCredential({
			publicFiles,
			trust,
			privateKeyBytes,
		});
		return await performClosedMediatorPreflight({
			identity,
			origin: publicFiles.origin,
			certificatePem: publicFiles.certificatePem,
			privateKeyBytes,
			serverCaPem: publicFiles.serverCaPem,
			timeoutMs: 10_000,
		});
	} catch {
		throw unavailable();
	} finally {
		privateKeyBytes?.fill(0);
		trustBytes?.fill(0);
	}
}
