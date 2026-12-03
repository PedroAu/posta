// Production-only, read-only mTLS observer for AttestedClosed. It performs one
// challenge-bound observation and can never open an operational gate.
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
	accessSync,
	closeSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { Agent, request as httpsRequest } from "node:https";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import {
	captureOperationalAttestedClosedRequest,
	captureOperationalAttestedClosedResponse,
	operationalAttestedClosedDynamoObservationDigest,
	operationalAttestedClosedPath,
	operationalAttestedClosedSigningBytes,
} from "./operational-attested-closed-contract.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	new Error("operational authority observation unavailable");
const credentialDirectory = "/run/posta-authority-observer-credential-view";
const egressSocket = "/run/posta-authority-egress/dial.sock";
const authorityOrigin = "https://autoridade-posta.rhcursos.com.br";
const names = Object.freeze({
	config: "posta-authority-observer-config",
	certificate: "posta-authority-observer-certificate",
	privateKey: "posta-authority-observer-private-key",
	serverCa: "posta-authority-observer-server-ca",
});
let observationSequence = 0;
const identityFields = [
	"installationId",
	"generationId",
	"epochId",
	"sessionId",
	"apiId",
	"certificateSha256",
	"rootVersion",
	"bindingDigest",
];
const evidenceFields = [
	"mainWitnessDigest",
	"dlqWitnessDigest",
	"mainRootDigest",
	"dlqRootDigest",
	"mainBindingDigest",
	"dlqBindingDigest",
	"tableDigest",
	"dynamoObservationDigest",
];
const configFields = ["origin", ...identityFields, ...evidenceFields];

function exact(value, fields) {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).sort().join(",") !== [...fields].sort().join(",")
	)
		throw unavailable();
	return value;
}

function productionIdentity() {
	const values = [
		process.getuid?.(),
		process.geteuid?.(),
		process.getgid?.(),
		process.getegid?.(),
	];
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.POSTA_CLOSED_ROLE !== "observer" ||
		process.argv.length !== 2 ||
		process.env.CREDENTIALS_DIRECTORY !== credentialDirectory ||
		!values.every((value) => Number.isSafeInteger(value) && value > 0) ||
		values[0] !== values[1] ||
		values[2] !== values[3] ||
		Object.entries(process.env).some(
			([name, value]) =>
				Boolean(value) &&
				(name.startsWith("AWS_") ||
					name.startsWith("SES_") ||
					name.startsWith("SQS_") ||
					["SEND_ENABLED", "TEST_SEND_ENABLED", "EMAIL_PROVIDER"].includes(
						name,
					)),
		)
	)
		throw unavailable();
	return Object.freeze({ uid: values[1], gid: values[3] });
}

function readCredential(name, limit, identity) {
	const directoryBefore = lstatSync(credentialDirectory);
	if (
		!directoryBefore.isDirectory() ||
		directoryBefore.uid !== 0 ||
		!Number.isSafeInteger(directoryBefore.gid) ||
		directoryBefore.gid <= 0 ||
		directoryBefore.gid === identity.gid ||
		(directoryBefore.mode & 0o777) !== 0o550 ||
		realpathSync(credentialDirectory) !== credentialDirectory
	)
		throw unavailable();
	try {
		accessSync(credentialDirectory, fsConstants.W_OK);
		throw unavailable();
	} catch (error) {
		if (!error || !["EACCES", "EROFS"].includes(error.code)) throw error;
	}
	const path = join(credentialDirectory, name);
	const descriptor = openSync(
		path,
		fsConstants.O_RDONLY |
			fsConstants.O_NOFOLLOW |
			fsConstants.O_CLOEXEC |
			fsConstants.O_NONBLOCK,
	);
	try {
		const before = fstatSync(descriptor);
		if (
			!before.isFile() ||
			before.uid !== 0 ||
			before.gid !== directoryBefore.gid ||
			before.nlink !== 1 ||
			(before.mode & 0o777) !== 0o440 ||
			before.size < 1 ||
			before.size > limit
		)
			throw unavailable();
		const bytes = Buffer.allocUnsafe(before.size);
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(
				descriptor,
				bytes,
				offset,
				bytes.length - offset,
				null,
			);
			if (!count) throw unavailable();
			offset += count;
		}
		const after = fstatSync(descriptor);
		const current = lstatSync(path);
		if (
			[
				"dev",
				"ino",
				"uid",
				"gid",
				"mode",
				"nlink",
				"size",
				"mtimeMs",
				"ctimeMs",
			].some(
				(field) =>
					before[field] !== after[field] || before[field] !== current[field],
			)
		)
			throw unavailable();
		return bytes;
	} finally {
		closeSync(descriptor);
	}
}

function config(bytes) {
	const value = exact(
		parseStrictJson(bytes, { maxBytes: 4096, maxDepth: 8 }),
		configFields,
	);
	let origin;
	try {
		origin = new URL(value.origin);
	} catch {
		throw unavailable();
	}
	if (
		origin.protocol !== "https:" ||
		origin.username ||
		origin.password ||
		origin.pathname !== "/" ||
		origin.search ||
		origin.hash ||
		origin.origin !== value.origin ||
		value.origin !== authorityOrigin ||
		origin.port !== "" ||
		!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.installationId) ||
		!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.generationId) ||
		!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.epochId) ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
			value.sessionId,
		) ||
		!/^[a-z0-9]{5,20}$/.test(value.apiId) ||
		![
			value.certificateSha256,
			value.bindingDigest,
			...evidenceFields.map((field) => value[field]),
		].every((item) => /^[0-9a-f]{64}$/.test(item ?? "")) ||
		!/^([1-9][0-9]{0,19}|0)$/.test(value.rootVersion)
	)
		throw unavailable();
	return Object.freeze({ ...value, target: origin });
}

function keys(certificateBytes, privateKeyBytes, caBytes, expectedFingerprint) {
	let certificate;
	let privateKey;
	let serverCa;
	try {
		certificate = new X509Certificate(certificateBytes);
		privateKey = createPrivateKey(privateKeyBytes);
		serverCa = new X509Certificate(caBytes);
	} catch {
		throw unavailable();
	}
	const now = Date.now();
	if (
		Date.parse(certificate.validFrom) > now ||
		Date.parse(certificate.validTo) <= now ||
		certificate.fingerprint256.replaceAll(":", "").toLowerCase() !==
			expectedFingerprint ||
		certificate.publicKey.asymmetricKeyType !== "rsa" ||
		privateKey.asymmetricKeyType !== "rsa" ||
		serverCa.ca !== true
	)
		throw unavailable();
	const expected = certificate.publicKey.export({
		type: "spki",
		format: "der",
	});
	const actual = createPublicKey(privateKey).export({
		type: "spki",
		format: "der",
	});
	if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
		throw unavailable();
	return Object.freeze({ certificate, privateKey });
}

function requestObservation(
	target,
	certificateBytes,
	privateKeyBytes,
	caBytes,
	requestBody,
	signature,
) {
	const body = JSON.stringify(requestBody);
	return new Promise((resolve, reject) => {
		let settled = false;
		let size = 0;
		const chunks = [];
		const agent = new Agent({
			keepAlive: false,
			maxSockets: 1,
			maxFreeSockets: 0,
		});
		agent.createConnection = () =>
			tlsConnect({
				path: egressSocket,
				servername: target.hostname,
				key: privateKeyBytes,
				cert: certificateBytes,
				ca: caBytes,
				rejectUnauthorized: true,
				minVersion: "TLSv1.2",
			});
		const fail = () => {
			if (!settled) {
				settled = true;
				agent.destroy();
				reject(unavailable());
			}
		};
		const request = httpsRequest(
			{
				protocol: "https:",
				hostname: target.hostname,
				port: target.port || 443,
				path: operationalAttestedClosedPath,
				method: "POST",
				rejectUnauthorized: true,
				minVersion: "TLSv1.2",
				agent,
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
					if (size > 4096) request.destroy();
					else chunks.push(Buffer.from(chunk));
				});
				response.once("error", fail);
				response.once("aborted", fail);
				response.once("end", () => {
					if (settled) return;
					if (
						response.statusCode !== 200 ||
						!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
							response.headers["content-type"] ?? "",
						) ||
						response.headers["cache-control"] !== "no-store"
					)
						return fail();
					try {
						settled = true;
						const value = parseStrictJson(Buffer.concat(chunks, size), {
							maxBytes: 4096,
							maxDepth: 8,
						});
						agent.destroy();
						resolve(value);
					} catch {
						fail();
					}
				});
			},
		);
		const timer = setTimeout(() => request.destroy(unavailable()), 10_000);
		request.once("error", fail);
		request.once("close", () => clearTimeout(timer));
		request.end(body);
	});
}

export async function observeOperationalAuthorityClosed() {
	const identity = productionIdentity();
	const buffers = [];
	try {
		const configBytes = readCredential(names.config, 4096, identity);
		const certificateBytes = readCredential(
			names.certificate,
			16_384,
			identity,
		);
		const privateKeyBytes = readCredential(names.privateKey, 16_384, identity);
		const caBytes = readCredential(names.serverCa, 16_384, identity);
		buffers.push(configBytes, certificateBytes, privateKeyBytes, caBytes);
		const expected = config(configBytes);
		const material = keys(
			certificateBytes,
			privateKeyBytes,
			caBytes,
			expected.certificateSha256,
		);
		const now = Date.now();
		if (observationSequence >= Number.MAX_SAFE_INTEGER) throw unavailable();
		const sequence = ++observationSequence;
		const challenge = randomBytes(32).toString("base64url");
		const requestBody = captureOperationalAttestedClosedRequest(
			{
				format: 1,
				request: "attest-closed",
				sequence,
				challenge,
				issuedAt: new Date(now).toISOString(),
				expiresAt: new Date(now + 10_000).toISOString(),
				...Object.fromEntries(
					identityFields.map((field) => [field, expected[field]]),
				),
			},
			now,
		);
		const signature = sign(
			"sha256",
			operationalAttestedClosedSigningBytes(requestBody, now),
			{
				key: material.privateKey,
				padding: constants.RSA_PKCS1_PSS_PADDING,
				saltLength: 32,
			},
		).toString("base64url");
		const attestation = captureOperationalAttestedClosedResponse(
			await requestObservation(
				expected.target,
				certificateBytes,
				privateKeyBytes,
				caBytes,
				requestBody,
				signature,
			),
			requestBody,
			Object.fromEntries(
				evidenceFields.map((field) => [field, expected[field]]),
			),
		);
		if (
			evidenceFields.some((field) => attestation[field] !== expected[field]) ||
			attestation.dlqBindingDigest !== requestBody.bindingDigest ||
			attestation.dynamoObservationDigest !==
				operationalAttestedClosedDynamoObservationDigest(
					attestation.dynamoObservation,
				) ||
			attestation.authorityObserved !== true ||
			[
				"production",
				"clean",
				"admission",
				"ack",
				"deletePermitted",
				"send",
				"productionReady",
			].some((field) => attestation[field] !== false)
		)
			throw unavailable();
		return Object.freeze({
			phase: "AUTHORITY_OBSERVED_CLOSED",
			challengeBound: true,
			mutualTlsObserved: true,
			authorityObserved: true,
			sequence: attestation.sequence,
			observedAt: attestation.observedAt,
			validUntil: attestation.validUntil,
			...Object.fromEntries(
				evidenceFields.map((field) => [field, attestation[field]]),
			),
			reconciliationRequired: true,
			production: false,
			clean: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			send: false,
			productionReady: false,
		});
	} catch {
		throw unavailable();
	} finally {
		for (const buffer of buffers) buffer.fill(0);
	}
}
