// Production-Lambda-only transport for the read-only v2 witness observation
// route. It has no administrative method and never carries an admin token.
import { capturePlainData } from "../plain-data.mjs";
import { captureAdministrativeWitnessRequest } from "./administrative-witness-state.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	new Error("operational v2 witness observer unavailable");
const branded = new WeakSet();
const clientIdPattern = /^[0-9a-f]{32}\.access$/;
const legacySecretPattern = /^[0-9a-f]{64}$/i;
const currentSecretPattern = /^cfast_[A-Za-z0-9]{48}$/;
const envelopeFields = [
	"observation",
	"signature",
	"production",
	"clean",
	"admission",
	"ack",
	"deletePermitted",
	"send",
];

function activeLambda() {
	return (
		process.env.NODE_ENV === "production" &&
		typeof process.env.AWS_LAMBDA_FUNCTION_NAME === "string" &&
		process.env.AWS_LAMBDA_FUNCTION_NAME.length > 0
	);
}

function endpoint(value) {
	if (typeof value !== "string") throw unavailable();
	let url;
	try {
		url = new URL(value);
	} catch {
		throw unavailable();
	}
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.port ||
		url.pathname !== "/v2/witness/observe" ||
		url.search ||
		url.hash ||
		url.href !== value
	)
		throw unavailable();
	return value;
}

async function boundedResponse(response, limit) {
	if (
		!(response instanceof Response) ||
		response.status !== 200 ||
		!response.body ||
		typeof response.body.getReader !== "function" ||
		response.headers.has("content-encoding") ||
		response.headers.has("transfer-encoding") ||
		!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
			response.headers.get("content-type") ?? "",
		)
	) {
		void response?.body?.cancel?.().catch(() => {});
		throw unavailable();
	}
	const declared = response.headers.get("content-length");
	if (
		declared !== null &&
		(!/^(0|[1-9][0-9]*)$/.test(declared) || Number(declared) > limit)
	) {
		void response.body.cancel().catch(() => {});
		throw unavailable();
	}
	const expected = declared === null ? null : Number(declared);
	const reader = response.body.getReader();
	const chunks = [];
	let size = 0;
	try {
		while (true) {
			const item = await reader.read();
			if (!item || typeof item.done !== "boolean") throw unavailable();
			if (item.done) break;
			if (!(item.value instanceof Uint8Array)) throw unavailable();
			size += item.value.byteLength;
			if (size > limit) throw unavailable();
			chunks.push(Buffer.from(item.value));
		}
	} catch {
		await reader.cancel().catch(() => {});
		throw unavailable();
	}
	if (size < 1 || (expected !== null && expected !== size)) throw unavailable();
	return Buffer.concat(chunks, size);
}

function envelope(value) {
	let input;
	try {
		input = capturePlainData(value, envelopeFields);
	} catch {
		throw unavailable();
	}
	if (
		Object.keys(input).length !== envelopeFields.length ||
		typeof input.signature !== "string" ||
		!/^[A-Za-z0-9_-]{86}$/.test(input.signature) ||
		input.production !== false ||
		input.clean !== false ||
		input.admission !== false ||
		input.ack !== false ||
		input.deletePermitted !== false ||
		input.send !== false
	)
		throw unavailable();
	const signature = Buffer.from(input.signature, "base64url");
	if (
		signature.length !== 64 ||
		signature.toString("base64url") !== input.signature
	)
		throw unavailable();
	return Object.freeze({ ...input });
}

export function createOperationalV2WitnessObserverClient(options) {
	let input;
	try {
		input = capturePlainData(options, [
			"endpoint",
			"serviceTokenClientId",
			"serviceTokenClientSecret",
			"timeoutMs",
			"maxResponseBytes",
		]);
	} catch {
		throw unavailable();
	}
	if (
		!activeLambda() ||
		Object.keys(input).length !== 5 ||
		!clientIdPattern.test(input.serviceTokenClientId ?? "") ||
		!(
			legacySecretPattern.test(input.serviceTokenClientSecret ?? "") ||
			currentSecretPattern.test(input.serviceTokenClientSecret ?? "")
		) ||
		!Number.isSafeInteger(input.timeoutMs) ||
		input.timeoutMs < 1 ||
		input.timeoutMs > 10_000 ||
		!Number.isSafeInteger(input.maxResponseBytes) ||
		input.maxResponseBytes < 256 ||
		input.maxResponseBytes > 16_384 ||
		typeof globalThis.fetch !== "function"
	)
		throw unavailable();
	const target = endpoint(input.endpoint);
	const challenges = new Set();
	let closed = false;
	let busy = false;
	let uncertain = false;
	let controller;
	let active;

	const client = Object.freeze({
		async observe(rawRequest, context) {
			let request;
			let invocation;
			try {
				request = captureAdministrativeWitnessRequest(rawRequest);
				invocation = capturePlainData(context, ["signal"]);
			} catch {
				throw unavailable();
			}
			if (
				!activeLambda() ||
				closed ||
				busy ||
				request.request !== "observe" ||
				challenges.has(request.challenge) ||
				Object.keys(invocation).length !== 1 ||
				!(invocation.signal instanceof AbortSignal) ||
				invocation.signal.aborted
			)
				throw unavailable();
			challenges.add(request.challenge);
			controller = new AbortController();
			busy = true;
			let finish;
			active = new Promise((resolve) => {
				finish = resolve;
			});
			const abort = () => controller.abort();
			invocation.signal.addEventListener("abort", abort, { once: true });
			const timer = setTimeout(abort, input.timeoutMs);
			try {
				const response = await globalThis.fetch(target, {
					method: "POST",
					headers: {
						accept: "application/json",
						"cache-control": "no-store",
						"content-type": "application/json",
						"cf-access-client-id": input.serviceTokenClientId,
						"cf-access-client-secret": input.serviceTokenClientSecret,
					},
					body: JSON.stringify(request),
					cache: "no-store",
					credentials: "omit",
					redirect: "error",
					referrerPolicy: "no-referrer",
					signal: controller.signal,
				});
				const bytes = await boundedResponse(response, input.maxResponseBytes);
				if (
					!activeLambda() ||
					closed ||
					controller.signal.aborted ||
					invocation.signal.aborted
				)
					throw unavailable();
				const result = envelope(
					parseStrictJson(bytes, {
						maxBytes: input.maxResponseBytes,
						maxDepth: 32,
					}),
				);
				uncertain = false;
				return result;
			} catch {
				uncertain = true;
				throw unavailable();
			} finally {
				clearTimeout(timer);
				invocation.signal.removeEventListener("abort", abort);
				controller.abort();
				controller = undefined;
				busy = false;
				finish();
				active = undefined;
			}
		},
		status: () =>
			Object.freeze({
				closed,
				busy,
				uncertain,
				production: false,
				clean: false,
				admission: false,
				ack: false,
				deletePermitted: false,
				send: false,
			}),
		async closeAndWait() {
			closed = true;
			controller?.abort();
			if (active) await active;
			return this.status();
		},
	});
	branded.add(client);
	return client;
}

export function assertOperationalV2WitnessObserverClient(value) {
	if (!branded.has(value)) throw unavailable();
	return value;
}
