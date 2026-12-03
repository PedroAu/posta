import { constants, verify, X509Certificate } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import {
	captureOperationalAttestedClosedRequest,
	operationalAttestedClosedDynamoObservationDigest,
	operationalAttestedClosedPath,
	operationalAttestedClosedRequestDigest,
	operationalAttestedClosedSigningBytes,
} from "../../server/intake/operational-attested-closed-contract.mjs";
import { parseStrictJson } from "../../server/intake/strict-json.mjs";

const root = "/run/posta-authority-observed-fixture";
if (
	process.platform !== "linux" ||
	process.env.NODE_ENV !== "test" ||
	process.argv.length !== 2 ||
	readFileSync("/run/posta-authority-observed-fixture-only", "utf8") !==
		"disposable-authority-observed\n"
)
	throw new Error("authority observed fixture unavailable");
const config = JSON.parse(readFileSync(`${root}/observer-config.json`, "utf8"));
const certificate = readFileSync(`${root}/server.crt`);
const key = readFileSync(`${root}/server.key`);
const ca = readFileSync(`${root}/ca.crt`);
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
const dynamoObservation = Object.freeze({
	status: "DYNAMO_OBSERVED_CLOSED",
	uncertain: false,
	tableDescriptionMatchedBeforeAndAfter: true,
	physicalTableBound: false,
	administrativeRootsObserved: true,
	mainHeadObserved: false,
	dlqQueueStateObserved: false,
	dlqReservationObserved: false,
	recoveryReady: false,
	production: false,
	clean: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	send: false,
});
if (
	config.dynamoObservationDigest !==
	operationalAttestedClosedDynamoObservationDigest(dynamoObservation)
)
	throw new Error("authority observed fixture unavailable");
const server = createServer(
	{
		key,
		cert: certificate,
		ca,
		requestCert: true,
		rejectUnauthorized: true,
		minVersion: "TLSv1.2",
	},
	(request, response) => {
		const chunks = [];
		let size = 0;
		request.on("data", (chunk) => {
			size += chunk.length;
			if (size > 4096) request.destroy();
			else chunks.push(Buffer.from(chunk));
		});
		request.on("end", () => {
			try {
				if (
					request.method !== "POST" ||
					request.url !== operationalAttestedClosedPath
				)
					throw new Error("unavailable");
				const value = captureOperationalAttestedClosedRequest(
					parseStrictJson(Buffer.concat(chunks, size), {
						maxBytes: 4096,
						maxDepth: 4,
					}),
				);
				for (const field of [
					"installationId",
					"generationId",
					"epochId",
					"sessionId",
					"apiId",
					"certificateSha256",
					"rootVersion",
					"bindingDigest",
				])
					if (value[field] !== config[field]) throw new Error("unavailable");
				const peer = request.socket.getPeerCertificate(true);
				const peerCertificate = new X509Certificate(peer.raw);
				const encoded = request.headers["x-posta-signature"];
				const signature = Buffer.from(encoded ?? "", "base64url");
				if (
					peerCertificate.fingerprint256.replaceAll(":", "").toLowerCase() !==
						config.certificateSha256 ||
					!verify(
						"sha256",
						operationalAttestedClosedSigningBytes(value),
						{
							key: peerCertificate.publicKey,
							padding: constants.RSA_PKCS1_PSS_PADDING,
							saltLength: 32,
						},
						signature,
					)
				)
					throw new Error("unavailable");
				const now = Date.now();
				const observedAt = new Date(now).toISOString();
				const validUntil = new Date(now + 5_000).toISOString();
				const body = JSON.stringify({
					format: 1,
					status: "ATTESTED_CLOSED",
					requestDigest: operationalAttestedClosedRequestDigest(value),
					sequence: value.sequence,
					challenge: value.challenge,
					observedAt,
					validUntil,
					issuedAt: observedAt,
					expiresAt: validUntil,
					...Object.fromEntries(
						[
							"installationId",
							"generationId",
							"epochId",
							"sessionId",
							"apiId",
							"certificateSha256",
							"rootVersion",
							"bindingDigest",
						].map((field) => [field, config[field]]),
					),
					...Object.fromEntries(
						evidenceFields.map((field) => [field, config[field]]),
					),
					dynamoObservation,
					authorityObserved: true,
					physicalTableBound: false,
					authorityCurrent: false,
					authorityHeadVerified: false,
					recoveryValidated: false,
					production: false,
					clean: false,
					admission: false,
					ack: false,
					deletePermitted: false,
					send: false,
					productionReady: false,
				});
				appendFileSync(`${root}/attested`, `${value.challenge}\n`, {
					flag: "a",
					mode: 0o400,
				});
				response.writeHead(200, {
					"content-type": "application/json",
					"cache-control": "no-store",
					"content-length": Buffer.byteLength(body),
				});
				response.end(body);
			} catch (error) {
				process.stderr.write(
					`fixture request rejected: ${error?.message ?? "unknown"}\n`,
				);
				response.writeHead(503, {
					"content-type": "application/json",
					"cache-control": "no-store",
				});
				response.end('{"error":"unavailable"}');
			}
		});
	},
);
server.on("tlsClientError", (error) => {
	process.stderr.write(
		`fixture tls rejected: ${error?.message ?? "unknown"}\n`,
	);
});
server.listen(443, "0.0.0.0", () => {
	writeFileSync(`${root}/ready`, "ready\n", { flag: "wx", mode: 0o400 });
});
for (const signal of ["SIGTERM", "SIGINT"])
	process.once(signal, () => server.close(() => process.exit(0)));
