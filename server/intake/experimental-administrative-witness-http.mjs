// Closed HTTP boundary shared by mutually exclusive laboratory and operational
// witness capabilities. Cloudflare Access must authorize the service token
// before this handler, and the signed application JWT is verified again here.
// The operational endpoint is observation-only; no administrative route is
// exposed and Lambda execution remains refused by construction.
import { KeyObject, verify } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import {
	isExperimentalAdministrativeWitnessSqlite,
	isOperationalAdministrativeWitnessSqlite,
} from "./experimental-administrative-witness-sqlite.mjs";
import {
	isExperimentalCloudflareAccessJwtVerifier,
	isOperationalCloudflareAccessJwtVerifier,
} from "./experimental-cloudflare-access-jwt.mjs";
import { signedWitnessResponseBytes } from "./experimental-signed-witness.mjs";
import { isOperationalAdministrativeWitnessMode } from "./operational-administrative-witness-mode.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailableBody = '{"error":"unavailable"}';
const headers = Object.freeze({
	"cache-control": "no-store",
	"content-type": "application/json; charset=utf-8",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
});
const unavailable = () =>
	new Response(unavailableBody, { status: 503, headers });

function activeLaboratory() {
	return (
		process.env.NODE_ENV === "test" && !process.env.AWS_LAMBDA_FUNCTION_NAME
	);
}

function activeMode(mode) {
	return mode === undefined
		? activeLaboratory()
		: isOperationalAdministrativeWitnessMode(mode);
}

function strictOrigin(value) {
	if (typeof value !== "string") throw new Error("witness http unavailable");
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("witness http unavailable");
	}
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.port ||
		url.pathname !== "/" ||
		url.search ||
		url.hash ||
		url.origin !== value
	)
		throw new Error("witness http unavailable");
	return value;
}

async function boundedBody(request, maxBytes, timeoutMs) {
	if (!request.body || typeof request.body.getReader !== "function")
		throw new Error("witness http unavailable");
	const length = request.headers.get("content-length");
	if (
		length !== null &&
		(!/^(0|[1-9][0-9]*)$/.test(length) || Number(length) > maxBytes)
	)
		throw new Error("witness http unavailable");
	const expectedLength = length === null ? null : Number(length);
	const reader = request.body.getReader();
	const chunks = [];
	let size = 0;
	let expired = false;
	const timer = setTimeout(() => {
		expired = true;
		void reader.cancel().catch(() => {});
	}, timeoutMs);
	try {
		while (true) {
			const item = await reader.read();
			if (expired || !item || typeof item.done !== "boolean")
				throw new Error("witness http unavailable");
			if (item.done) break;
			if (!(item.value instanceof Uint8Array))
				throw new Error("witness http unavailable");
			size += item.value.byteLength;
			if (size > maxBytes) throw new Error("witness http unavailable");
			chunks.push(Buffer.from(item.value));
		}
	} finally {
		clearTimeout(timer);
		if (expired || size > maxBytes) await reader.cancel().catch(() => {});
	}
	if (
		expired ||
		size < 1 ||
		(expectedLength !== null && size !== expectedLength)
	)
		throw new Error("witness http unavailable");
	return Buffer.concat(chunks, size);
}

function validEnvelope(value, witnessPublicKey) {
	let envelope;
	try {
		envelope = capturePlainData(value, ["response", "signature"]);
	} catch {
		throw new Error("witness http unavailable");
	}
	if (
		Object.keys(envelope).length !== 2 ||
		typeof envelope.signature !== "string" ||
		!/^[A-Za-z0-9_-]{86}$/.test(envelope.signature)
	)
		throw new Error("witness http unavailable");
	const signature = Buffer.from(envelope.signature, "base64url");
	if (
		signature.length !== 64 ||
		signature.toString("base64url") !== envelope.signature ||
		!verify(
			null,
			signedWitnessResponseBytes(envelope.response),
			witnessPublicKey,
			signature,
		)
	)
		throw new Error("witness http unavailable");
	return Object.freeze({
		response: envelope.response,
		signature: envelope.signature,
	});
}

function createAdministrativeWitnessHttp(options, mode) {
	let input;
	try {
		input = capturePlainData(options, [
			"witness",
			"accessVerifier",
			"expectedOrigin",
			"witnessPublicKey",
			"maxBodyBytes",
			"bodyTimeoutMs",
		]);
	} catch {
		throw new Error("witness http unavailable");
	}
	const witnessValid =
		mode === undefined
			? isExperimentalAdministrativeWitnessSqlite(input.witness)
			: isOperationalAdministrativeWitnessSqlite(input.witness);
	const accessValid =
		mode === undefined
			? isExperimentalCloudflareAccessJwtVerifier(input.accessVerifier)
			: isOperationalCloudflareAccessJwtVerifier(input.accessVerifier);
	if (
		!activeMode(mode) ||
		Object.keys(input).length !== 6 ||
		!witnessValid ||
		!accessValid ||
		!(input.witnessPublicKey instanceof KeyObject) ||
		input.witnessPublicKey.type !== "public" ||
		input.witnessPublicKey.asymmetricKeyType !== "ed25519" ||
		!Number.isSafeInteger(input.maxBodyBytes) ||
		input.maxBodyBytes < 256 ||
		input.maxBodyBytes > 16384 ||
		!Number.isSafeInteger(input.bodyTimeoutMs) ||
		input.bodyTimeoutMs < 1 ||
		input.bodyTimeoutMs > 10000
	) {
		throw new Error("witness http unavailable");
	}
	const expectedOrigin = strictOrigin(input.expectedOrigin);
	let closed = false;
	let busy = false;
	let uncertain = false;

	return Object.freeze({
		async fetch(request) {
			if (!activeMode(mode) || closed || busy || !(request instanceof Request))
				return unavailable();
			busy = true;
			let exchangeAttempted = false;
			try {
				const url = new URL(request.url);
				if (
					url.origin !== expectedOrigin ||
					url.pathname !== "/v1/witness/exchange" ||
					url.search ||
					url.hash ||
					url.username ||
					url.password ||
					request.method !== "POST" ||
					request.headers.has("content-encoding") ||
					request.headers.has("transfer-encoding") ||
					!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
						request.headers.get("content-type") ?? "",
					)
				) {
					throw new Error("witness http unavailable");
				}
				const token = request.headers.get("cf-access-jwt-assertion");
				input.accessVerifier.verify(token);
				const body = await boundedBody(
					request,
					input.maxBodyBytes,
					input.bodyTimeoutMs,
				);
				const value = parseStrictJson(body, {
					maxBytes: input.maxBodyBytes,
					maxDepth: 16,
				});
				// The operational service-token endpoint is deliberately read-only.
				// Transport possession must never be enough to reserve a transition or
				// choose its winner; those mutations require a separate administrative
				// ceremony which is not part of this route.
				if (mode !== undefined && value?.request !== "observe") {
					throw new Error("witness http unavailable");
				}
				exchangeAttempted = true;
				const envelope = validEnvelope(
					await input.witness.exchange(value),
					input.witnessPublicKey,
				);
				if (!activeMode(mode) || closed)
					throw new Error("witness http unavailable");
				uncertain = false;
				return new Response(JSON.stringify(envelope), { status: 200, headers });
			} catch {
				if (exchangeAttempted) uncertain = true;
				return unavailable();
			} finally {
				busy = false;
			}
		},
		status() {
			return Object.freeze({
				closed,
				busy,
				uncertain,
				administrativeRoute: false,
				production: mode !== undefined,
				admission: false,
				ack: false,
				send: false,
			});
		},
		close() {
			closed = true;
			input.witness.close();
			return Object.freeze({
				closed: true,
				uncertain,
				production: mode !== undefined,
				admission: false,
				ack: false,
				send: false,
			});
		},
	});
}

export function createExperimentalAdministrativeWitnessHttp(options) {
	return createAdministrativeWitnessHttp(options, undefined);
}

export function createOperationalAdministrativeWitnessHttp(mode, options) {
	if (!isOperationalAdministrativeWitnessMode(mode)) {
		throw new Error("witness http unavailable");
	}
	return createAdministrativeWitnessHttp(options, mode);
}
