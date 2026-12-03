// V2 main-authority boundary. The HTTP route never activates a generation:
// every operation is checked by the V2 backend against ACTIVE + exact GENV2.
// Gateway invocation policy, certificate custody and host containment must
// still be established independently before deploying this runtime.
import {
	constants,
	timingSafeEqual,
	verify,
	X509Certificate,
} from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { capturePlainData } from "../plain-data.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";
import { createOperationalV2InspectedDynamoAuthority } from "./inspected-dynamo-authority.mjs";
import {
	buildOperationalV2AuthorityResponse,
	captureOperationalV2AuthorityRequest,
	deriveOperationalV2AuthorityIdentity,
	operationalV2AuthorityRequestSigningBytes,
} from "./operational-v2-authority-protocol.mjs";
import { assertOperationalV2UnifiedWitnessBindings } from "./operational-v2-unified-witness-bindings.mjs";
import { singleAttemptRetryStrategy } from "./single-attempt-retry.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () => new Error("operational v2 mediator unavailable");
const routePattern =
	/^\/v2\/authority\/(reserve|confirm|observe|observeHead|observeFinalization|observeFinalizationPrepared|discoverPrepared|claimCancellation|finalizeCancellation|installRecoveryBarrier)$/;
const identityFields = [
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"rootVersion",
	"generationRecordSha256",
];
const MAX_TIMEOUT_MS = 25_000;
const INVOCATION_BUFFER_MS = 4_000;
const gates = Object.freeze({
	clean: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	send: false,
});
const activeLambda = () =>
	process.env.NODE_ENV === "production" &&
	typeof process.env.AWS_LAMBDA_FUNCTION_NAME === "string" &&
	process.env.AWS_LAMBDA_FUNCTION_NAME.length > 0;
const response = (statusCode, body) => ({
	statusCode,
	headers: { "content-type": "application/json", "cache-control": "no-store" },
	body: JSON.stringify(body),
});
const failure = (statusCode = 503) =>
	response(statusCode, { error: "unavailable" });

function exact(value, fields) {
	const result = capturePlainData(value, fields);
	if (Object.keys(result).length !== fields.length) throw unavailable();
	return result;
}

function validateTimeout(timeoutMs) {
	if (
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > MAX_TIMEOUT_MS
	)
		throw unavailable();
}

function authenticate(event, bindings) {
	const context = event?.requestContext;
	const apiId = bindings.identity.apiId;
	if (
		event?.version !== "2.0" ||
		context?.accountId !== bindings.identity.table.account ||
		context?.apiId !== apiId ||
		context?.http?.method !== "POST" ||
		event?.isBase64Encoded !== false ||
		event.rawQueryString !== "" ||
		typeof event.body !== "string" ||
		Buffer.byteLength(event.body) > 8192 ||
		Buffer.from(event.body, "utf8").toString("utf8") !== event.body
	)
		throw unavailable();
	const method = event.rawPath?.match(routePattern)?.[1];
	if (
		!method ||
		context.http.path !== event.rawPath ||
		event.routeKey !== `POST ${event.rawPath}` ||
		!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
			event.headers?.["content-type"] ?? "",
		)
	)
		throw unavailable();
	const pem = context.authentication?.clientCert?.clientCertPem;
	if (typeof pem !== "string" || Buffer.byteLength(pem) > 16384)
		throw unavailable();
	const certificate = new X509Certificate(pem);
	const now = Date.now();
	const starts = Date.parse(certificate.validFrom);
	const expires = Date.parse(certificate.validTo);
	if (
		![now, starts, expires].every(Number.isFinite) ||
		now < starts ||
		now >= expires
	)
		throw unavailable();
	const actual = Buffer.from(
		certificate.fingerprint256.replaceAll(":", ""),
		"hex",
	);
	const expected = Buffer.from(bindings.identity.certificateSha256, "hex");
	if (
		actual.length !== 32 ||
		expected.length !== 32 ||
		!timingSafeEqual(actual, expected)
	)
		throw unavailable();
	const key = certificate.publicKey;
	const bits = key.asymmetricKeyDetails?.modulusLength;
	const encoded = event.headers?.["x-posta-signature"];
	if (
		key.asymmetricKeyType !== "rsa" ||
		!Number.isSafeInteger(bits) ||
		bits < 2048 ||
		bits > 4096 ||
		typeof encoded !== "string" ||
		!/^[A-Za-z0-9_-]{342,683}$/.test(encoded)
	)
		throw unavailable();
	const signature = Buffer.from(encoded, "base64url");
	if (
		signature.toString("base64url") !== encoded ||
		!verify(
			"sha256",
			operationalV2AuthorityRequestSigningBytes(
				apiId,
				event.rawPath,
				event.body,
			),
			{ key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
			signature,
		)
	)
		throw unavailable();
	return method;
}

// This is an assembly seam for the trusted Lambda bootstrap, not an API that
// accepts a caller-supplied authority or a boolean assertion of ownership.
export function createOperationalV2MediatorComposition(options) {
	if (!activeLambda()) throw unavailable();
	const input = exact(options, [
		"client",
		"bindings",
		"verifiedHandover",
		"timeoutMs",
		"assertDispatchAllowed",
	]);
	validateTimeout(input.timeoutMs);
	if (typeof input.assertDispatchAllowed !== "function") throw unavailable();
	const bindings = assertOperationalV2UnifiedWitnessBindings(input.bindings);
	const identity = deriveOperationalV2AuthorityIdentity({
		bindings,
		verifiedHandover: input.verifiedHandover,
	});
	let closed = false;
	let busy = false;
	let uncertain = false;
	let pending;
	const assertDispatchAllowed = () => {
		if (!activeLambda() || closed || uncertain) throw unavailable();
		return requireSynchronousGuard(
			input.assertDispatchAllowed(),
			"operational v2 mediator unavailable",
		);
	};
	const authority = createOperationalV2InspectedDynamoAuthority({
		...input,
		assertDispatchAllowed,
	});
	const close = () => {
		if (busy) uncertain = true;
		closed = true;
		authority.close();
	};
	const status = () => {
		const state = authority.status();
		return Object.freeze({
			closed,
			busy: busy || state.busy,
			uncertain: uncertain || state.uncertain,
			pending: state.pending,
			...gates,
		});
	};
	const handler = async (event) => {
		if (!activeLambda() || closed || busy || uncertain) return failure();
		let method;
		try {
			method = authenticate(event, bindings);
		} catch {
			return failure(403);
		}
		const requestBody = event.body;
		let request;
		try {
			request = captureOperationalV2AuthorityRequest(
				method,
				parseStrictJson(Buffer.from(requestBody, "utf8"), {
					maxBytes: 8192,
					maxDepth: 8,
				}),
			);
			if (
				identityFields.some(
					(field) => request.identity[field] !== identity[field],
				)
			)
				return failure(403);
		} catch {
			return failure(400);
		}
		busy = true;
		let finish;
		pending = new Promise((resolve) => {
			finish = resolve;
		});
		try {
			assertDispatchAllowed();
			const result = await authority[method](request.payload);
			if (
				!activeLambda() ||
				closed ||
				authority.status().uncertain ||
				result.transport !== "RESPONSE_RECEIVED"
			)
				throw unavailable();
			const body = buildOperationalV2AuthorityResponse(
				method,
				request,
				requestBody,
				result,
			);
			assertDispatchAllowed();
			return response(200, body);
		} catch {
			uncertain = true;
			close();
			return failure();
		} finally {
			busy = false;
			finish();
			pending = undefined;
		}
	};
	return Object.freeze({
		handler,
		close,
		status,
		async closeAndWait() {
			close();
			await authority.closeAndWait();
			if (pending) await pending;
			return status();
		},
	});
}

// The deployable assembly creates its own single-attempt SDK client. No
// endpoint, credentials or retry policy can be provided by an HTTP request.
export function createOperationalV2MediatorRuntime(options) {
	if (!activeLambda()) throw unavailable();
	const input = exact(options, ["bindings", "verifiedHandover", "timeoutMs"]);
	validateTimeout(input.timeoutMs);
	let closed = false;
	let busy = false;
	let activeContext;
	let closing;
	let sdkDestroyed = false;
	let drainFailed = false;
	const remaining = (context) => {
		const value = context?.getRemainingTimeInMillis?.();
		if (!Number.isSafeInteger(value) || value < 0) throw unavailable();
		return value;
	};
	const client = new DynamoDBClient({
		region: "us-east-2",
		maxAttempts: 1,
		retryStrategy: singleAttemptRetryStrategy,
		ignoreConfiguredEndpointUrls: true,
	});
	let composition;
	try {
		composition = createOperationalV2MediatorComposition({
			...input,
			client,
			assertDispatchAllowed() {
				if (
					!activeLambda() ||
					closed ||
					!activeContext ||
					remaining(activeContext) <= input.timeoutMs + INVOCATION_BUFFER_MS
				)
					throw unavailable();
			},
		});
	} catch (error) {
		client.destroy();
		throw error;
	}
	const close = () => {
		if (closed) return;
		closed = true;
		composition.close();
		closing = composition.closeAndWait().then((result) => {
			client.destroy();
			sdkDestroyed = true;
			return result;
		});
		void closing.catch(() => {
			drainFailed = true;
		});
	};
	return Object.freeze({
		async handleWithDeadline(event, context) {
			if (!activeLambda() || closed || busy) return failure();
			try {
				if (remaining(context) <= input.timeoutMs + INVOCATION_BUFFER_MS)
					return failure();
			} catch {
				return failure();
			}
			busy = true;
			activeContext = context;
			try {
				const result = await composition.handler(event);
				if (
					!activeLambda() ||
					closed ||
					result.statusCode === 503 ||
					remaining(context) <= INVOCATION_BUFFER_MS
				) {
					close();
					return failure();
				}
				return result;
			} catch {
				close();
				return failure();
			} finally {
				activeContext = undefined;
				busy = false;
			}
		},
		close,
		async closeAndWait() {
			close();
			return closing;
		},
		status: () =>
			Object.freeze({
				closed,
				busy,
				sdkDestroyed,
				drainFailed,
				authority: composition.status(),
				...gates,
			}),
	});
}
