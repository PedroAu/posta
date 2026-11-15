// Shared closed HTTP core for mutually incompatible laboratory and operational
// v2 capabilities. Observe and admin use distinct Cloudflare Access identities
// but share one SQLite adapter, singleton, ledger and reconciliation marker.
import { KeyObject, verify } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import {
	administrativeWitnessAdminReceiptBytes,
	administrativeWitnessObservationBytes,
} from "./administrative-witness-admin-command.mjs";
import {
	isExperimentalAdministrativeWitnessAdminSqlite,
	isOperationalV2AdministrativeWitnessAdminSqlite,
} from "./experimental-administrative-witness-admin-sqlite.mjs";
import {
	assertDistinctExperimentalCloudflareAccessJwtVerifiers,
	assertDistinctOperationalV2CloudflareAccessJwtVerifiers,
} from "./experimental-cloudflare-access-jwt.mjs";
import { isOperationalAdministrativeWitnessV2Mode } from "./operational-administrative-witness-v2-mode.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailableBody = '{"error":"unavailable"}';
const responseHeaders = Object.freeze({
	"cache-control": "no-store",
	"content-type": "application/json; charset=utf-8",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
});
const unavailable = () =>
	new Response(unavailableBody, {
		status: 503,
		headers: responseHeaders,
	});

function activeLaboratory() {
	return (
		process.env.NODE_ENV === "test" &&
		!process.env.AWS_LAMBDA_FUNCTION_NAME &&
		!process.env.AWS_LAMBDA_RUNTIME_API &&
		!process.env.LAMBDA_TASK_ROOT
	);
}

function activeMode(mode) {
	return mode === undefined
		? activeLaboratory()
		: isOperationalAdministrativeWitnessV2Mode(mode);
}

function strictOrigin(value) {
	if (typeof value !== "string") throw new Error("witness v2 http unavailable");
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("witness v2 http unavailable");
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
	) {
		throw new Error("witness v2 http unavailable");
	}
	return value;
}

async function boundedBody(request, maxBytes, timeoutMs) {
	if (!request.body || typeof request.body.getReader !== "function")
		throw new Error("witness v2 http unavailable");
	const length = request.headers.get("content-length");
	if (
		length !== null &&
		(!/^(0|[1-9][0-9]*)$/.test(length) || Number(length) > maxBytes)
	)
		throw new Error("witness v2 http unavailable");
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
				throw new Error("witness v2 http unavailable");
			if (item.done) break;
			if (!(item.value instanceof Uint8Array))
				throw new Error("witness v2 http unavailable");
			size += item.value.byteLength;
			if (size > maxBytes) throw new Error("witness v2 http unavailable");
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
		throw new Error("witness v2 http unavailable");
	return Buffer.concat(chunks, size);
}

function signatureBytes(value) {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(value))
		throw new Error("witness v2 http unavailable");
	const bytes = Buffer.from(value, "base64url");
	if (bytes.length !== 64 || bytes.toString("base64url") !== value)
		throw new Error("witness v2 http unavailable");
	return bytes;
}

function validObservation(value, publicKey) {
	let envelope;
	try {
		envelope = capturePlainData(value, [
			"observation",
			"signature",
			"production",
			"clean",
			"admission",
			"ack",
			"deletePermitted",
			"send",
		]);
	} catch {
		throw new Error("witness v2 http unavailable");
	}
	if (
		Object.keys(envelope).length !== 8 ||
		envelope.production !== false ||
		envelope.clean !== false ||
		envelope.admission !== false ||
		envelope.ack !== false ||
		envelope.deletePermitted !== false ||
		envelope.send !== false ||
		!verify(
			null,
			administrativeWitnessObservationBytes(envelope.observation),
			publicKey,
			signatureBytes(envelope.signature),
		)
	)
		throw new Error("witness v2 http unavailable");
	return Object.freeze({
		observation: envelope.observation,
		signature: envelope.signature,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	});
}

function validAdmin(value, publicKey) {
	let envelope;
	try {
		envelope = capturePlainData(value, [
			"receipt",
			"signature",
			"replay",
			"production",
			"clean",
			"admission",
			"ack",
			"deletePermitted",
			"send",
		]);
	} catch {
		throw new Error("witness v2 http unavailable");
	}
	if (
		Object.keys(envelope).length !== 9 ||
		typeof envelope.replay !== "boolean" ||
		envelope.production !== false ||
		envelope.clean !== false ||
		envelope.admission !== false ||
		envelope.ack !== false ||
		envelope.deletePermitted !== false ||
		envelope.send !== false ||
		!verify(
			null,
			administrativeWitnessAdminReceiptBytes(envelope.receipt),
			publicKey,
			signatureBytes(envelope.signature),
		)
	)
		throw new Error("witness v2 http unavailable");
	return Object.freeze({ ...envelope });
}

function createAdministrativeWitnessV2Http(options, mode) {
	let input;
	try {
		input = capturePlainData(options, [
			"witness",
			"observeAccessVerifier",
			"adminAccessVerifier",
			"expectedOrigin",
			"witnessPublicKey",
			"maxBodyBytes",
			"bodyTimeoutMs",
		]);
	} catch {
		throw new Error("witness v2 http unavailable");
	}
	if (
		!activeMode(mode) ||
		Object.keys(input).length !== 7 ||
		!(mode === undefined
			? isExperimentalAdministrativeWitnessAdminSqlite(input.witness)
			: isOperationalV2AdministrativeWitnessAdminSqlite(mode, input.witness)) ||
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
		throw new Error("witness v2 http unavailable");
	}
	const access =
		mode === undefined
			? assertDistinctExperimentalCloudflareAccessJwtVerifiers(
					input.observeAccessVerifier,
					input.adminAccessVerifier,
				)
			: assertDistinctOperationalV2CloudflareAccessJwtVerifiers(
					mode,
					input.observeAccessVerifier,
					input.adminAccessVerifier,
				);
	const expectedOrigin = strictOrigin(input.expectedOrigin);
	let closed = false;
	let busy = false;
	const initialWitnessStatus = input.witness.status();
	if (typeof initialWitnessStatus?.uncertain !== "boolean")
		throw new Error("witness v2 http unavailable");
	let uncertain = initialWitnessStatus.uncertain;
	const durableUncertain = () => {
		try {
			const witnessStatus = input.witness.status();
			return typeof witnessStatus?.uncertain === "boolean"
				? witnessStatus.uncertain
				: true;
		} catch {
			return true;
		}
	};

	return Object.freeze({
		async fetch(request) {
			if (!activeMode(mode) || closed || busy || !(request instanceof Request))
				return unavailable();
			busy = true;
			let storageAttempted = false;
			try {
				const url = new URL(request.url);
				const route =
					url.pathname === "/v2/witness/observe"
						? "observe"
						: url.pathname === "/v2/witness/admin"
							? "admin"
							: null;
				if (
					!route ||
					url.origin !== expectedOrigin ||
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
					throw new Error("witness v2 http unavailable");
				}
				const verifier =
					route === "observe" ? access.observeVerifier : access.adminVerifier;
				// Authentication deliberately precedes framing reads, JSON parsing and
				// every adapter/storage call.
				verifier.verify(request.headers.get("cf-access-jwt-assertion"));
				const body = await boundedBody(
					request,
					input.maxBodyBytes,
					input.bodyTimeoutMs,
				);
				const value = parseStrictJson(body, {
					maxBytes: input.maxBodyBytes,
					maxDepth: 24,
				});
				storageAttempted = true;
				const result =
					route === "observe"
						? validObservation(
								await input.witness.observe(value),
								input.witnessPublicKey,
							)
						: validAdmin(
								await input.witness.execute(value),
								input.witnessPublicKey,
							);
				if (!activeMode(mode) || closed)
					throw new Error("witness v2 http unavailable");
				uncertain = input.witness.status().uncertain;
				return new Response(JSON.stringify(result), {
					status: 200,
					headers: responseHeaders,
				});
			} catch {
				if (storageAttempted) uncertain = true;
				return unavailable();
			} finally {
				busy = false;
			}
		},
		status() {
			uncertain = uncertain || !activeMode(mode) || durableUncertain();
			return Object.freeze({
				closed,
				busy,
				uncertain,
				administrativeRoute: true,
				production: false,
				provision: false,
				clean: false,
				admission: false,
				ack: false,
				deletePermitted: false,
				send: false,
			});
		},
		close() {
			uncertain = uncertain || busy || !activeMode(mode) || durableUncertain();
			closed = true;
			input.witness.close();
			return Object.freeze({
				closed: true,
				uncertain,
				production: false,
				provision: false,
				clean: false,
				admission: false,
				ack: false,
				deletePermitted: false,
				send: false,
			});
		},
	});
}

export function createExperimentalAdministrativeWitnessV2Http(options) {
	return createAdministrativeWitnessV2Http(options, undefined);
}

export function createOperationalAdministrativeWitnessV2Http(mode, options) {
	if (!isOperationalAdministrativeWitnessV2Mode(mode))
		throw new Error("witness v2 http unavailable");
	return createAdministrativeWitnessV2Http(options, mode);
}
