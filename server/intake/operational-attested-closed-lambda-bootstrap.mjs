// Positive, read-only AttestedClosed Lambda surface. This module is packaged
// separately from ObservedClosed. Every 200 response follows a new witness and
// DynamoDB observation; no replay cache or operational capability is created.
import { constants, verify, X509Certificate } from "node:crypto";
import {
	captureOperationalAttestedClosedDynamoObservation,
	captureOperationalAttestedClosedRequest,
	operationalAttestedClosedDynamoObservationDigest,
	operationalAttestedClosedPath,
	operationalAttestedClosedRequestDigest,
	operationalAttestedClosedSigningBytes,
} from "./operational-attested-closed-contract.mjs";
import {
	createObservedClosedMediatorLambdaBootstrap,
	packagedArtifacts,
	packagedEnvironment,
} from "./operational-mediator-lambda-bootstrap.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	Object.freeze({
		statusCode: 503,
		headers: Object.freeze({
			"content-type": "application/json",
			"cache-control": "no-store",
		}),
		body: '{"error":"unavailable"}',
	});

function signedRequest(event) {
	const context = event?.requestContext;
	if (
		event?.version !== "2.0" ||
		event.rawPath !== operationalAttestedClosedPath ||
		context?.http?.method !== "POST" ||
		event.isBase64Encoded !== false ||
		typeof event.body !== "string" ||
		Buffer.byteLength(event.body) > 4096
	)
		throw new Error("attested closed bootstrap unavailable");
	const request = captureOperationalAttestedClosedRequest(
		parseStrictJson(Buffer.from(event.body), { maxBytes: 4096, maxDepth: 4 }),
	);
	if (context?.apiId !== request.apiId)
		throw new Error("attested closed bootstrap unavailable");
	const pem = context?.authentication?.clientCert?.clientCertPem;
	if (typeof pem !== "string" || Buffer.byteLength(pem) > 16_384)
		throw new Error("attested closed bootstrap unavailable");
	const certificate = new X509Certificate(pem);
	const now = Date.now();
	const encoded = event.headers?.["x-posta-signature"];
	if (
		now < Date.parse(certificate.validFrom) ||
		now >= Date.parse(certificate.validTo) ||
		certificate.fingerprint256.replaceAll(":", "").toLowerCase() !==
			request.certificateSha256 ||
		certificate.publicKey.asymmetricKeyType !== "rsa" ||
		typeof encoded !== "string" ||
		!/^[A-Za-z0-9_-]{342,683}$/.test(encoded)
	)
		throw new Error("attested closed bootstrap unavailable");
	const signature = Buffer.from(encoded, "base64url");
	if (
		signature.toString("base64url") !== encoded ||
		!verify(
			"sha256",
			operationalAttestedClosedSigningBytes(request),
			{
				key: certificate.publicKey,
				padding: constants.RSA_PKCS1_PSS_PADDING,
				saltLength: 32,
			},
			signature,
		)
	)
		throw new Error("attested closed bootstrap unavailable");
	return request;
}

function matches(request, fresh) {
	const bindings = fresh.bindings;
	return (
		request.installationId === bindings.identity.installationId &&
		request.generationId === bindings.identity.generationId &&
		request.epochId === bindings.identity.epochId &&
		request.sessionId === bindings.dlq.binding.sessionId &&
		request.apiId === bindings.identity.apiId &&
		request.certificateSha256 === bindings.identity.certificateSha256 &&
		request.rootVersion === bindings.identity.rootVersion &&
		request.bindingDigest === bindings.dlq.expectedBindingDigest &&
		fresh.dynamoObservation.status === "DYNAMO_OBSERVED_CLOSED"
	);
}

export async function createAttestedClosedMediatorLambdaBootstrap(
	options,
	observer,
) {
	if (typeof observer !== "function")
		throw new Error("attested closed bootstrap unavailable");
	const closed = await createObservedClosedMediatorLambdaBootstrap(
		options,
		observer,
	);
	let stopped = false;
	return Object.freeze({
		async handler(event) {
			if (stopped) return unavailable();
			try {
				const request = signedRequest(event);
				const fresh = await closed.observeFreshly();
				if (!matches(request, fresh))
					throw new Error("attested closed bootstrap unavailable");
				const observation = captureOperationalAttestedClosedDynamoObservation(
					fresh.dynamoObservation,
				);
				const now = Date.now();
				const body = Object.freeze({
					format: 1,
					status: "ATTESTED_CLOSED",
					requestDigest: operationalAttestedClosedRequestDigest(request),
					sequence: request.sequence,
					challenge: request.challenge,
					observedAt: new Date(now).toISOString(),
					validUntil: new Date(now + 5_000).toISOString(),
					issuedAt: new Date(now).toISOString(),
					expiresAt: new Date(now + 5_000).toISOString(),
					installationId: request.installationId,
					generationId: request.generationId,
					epochId: request.epochId,
					sessionId: request.sessionId,
					apiId: request.apiId,
					certificateSha256: request.certificateSha256,
					rootVersion: request.rootVersion,
					bindingDigest: request.bindingDigest,
					...fresh.evidence,
					dynamoObservation: observation,
					dynamoObservationDigest:
						operationalAttestedClosedDynamoObservationDigest(observation),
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
				return Object.freeze({
					statusCode: 200,
					headers: Object.freeze({
						"content-type": "application/json",
						"cache-control": "no-store",
					}),
					body: JSON.stringify(body),
				});
			} catch {
				return unavailable();
			}
		},
		status() {
			return Object.freeze({
				phase: "AttestedClosed",
				closed: true,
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
		},
		async closeAndWait() {
			stopped = true;
			return closed.closeAndWait();
		},
	});
}

export function createAttestedClosedPackagedHandler(observer) {
	if (typeof observer !== "function")
		throw new Error("attested closed bootstrap unavailable");
	let initialization;
	let initializationFailed = false;
	return async (event) => {
		if (
			initializationFailed ||
			process.env.NODE_ENV !== "production" ||
			!process.env.AWS_LAMBDA_FUNCTION_NAME ||
			process.env.POSTA_MEDIATOR_PHASE !== "AttestedClosed"
		)
			return unavailable();
		try {
			initialization ??= createAttestedClosedMediatorLambdaBootstrap(
				{
					artifacts: packagedArtifacts(),
					environment: Object.freeze({
						...packagedEnvironment(),
						authorityTableArn: process.env.POSTA_AUTHORITY_TABLE_ARN,
					}),
				},
				observer,
			);
			const runtime = await initialization;
			return runtime.handler(event);
		} catch {
			initializationFailed = true;
			return unavailable();
		}
	};
}
