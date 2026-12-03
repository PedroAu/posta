// Strict SPOOL-only wire boundary. Parsing/signing bytes and pure Dynamo builders
// grant no identity provenance, authority, fencing, persistence, ACK or deletion.
// MAIN wrappers remain unchanged; production capability issuance is separate.
import { createHash } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { parseStrictJson } from "./strict-json.mjs";

export const OPERATIONAL_SPOOL_AUTHORITY_PROTOCOL = "POSTA_SPOOL_AUTHORITY_RPC_V1";
export const OPERATIONAL_SPOOL_AUTHORITY_METHODS = Object.freeze([
	"reserve",
	"confirm",
	"observe",
	"observeHead",
	"discoverPrepared",
	"claimCancellation",
	"finalizeCancellation",
	"installRecoveryBarrier",
]);

const methodSet = new Set(OPERATIONAL_SPOOL_AUTHORITY_METHODS);
const mutationMethods = new Set([
	"reserve",
	"confirm",
	"claimCancellation",
	"finalizeCancellation",
	"installRecoveryBarrier",
]);
const baseFields = Object.freeze([
	"operationId",
	"operationType",
	"expectedVersion",
	"previousCommitment",
	"previousPosition",
]);
const confirmationFields = Object.freeze([
	...baseFields,
	"position",
	"nextCommitment",
]);
const identityFields = Object.freeze([
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"rootVersion",
	"generationRecordSha256",
]);
const requestFields = Object.freeze([
	"protocol",
	"requestId",
	"identity",
	"payload",
]);
const responseFields = Object.freeze([
	"protocol",
	"requestId",
	"requestDigest",
	"identity",
	"result",
]);
const uuid =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const coreId = /^[A-Za-z0-9._-]{1,128}$/;
const hash = /^[a-f0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const MAX_U64 = (1n << 64n) - 1n;
const commitment = hash;
const operationTypes = new Set([
	"schema",
	"open",
	"nonce",
	"binding",
	"intent",
	"conflict",
	"quarantine",
	"replay-spool",
	"checkpoint",
]);
const states = new Set([
	"UNCERTAIN",
	"PREPARED",
	"CANCELLING",
	"REJECTED",
	"CONFIRMED",
	"CANCELLED",
]);

function unavailable() {
	return new Error("operational spool authority protocol unavailable");
}

function ownData(value, fields) {
	try {
		const result = capturePlainData(value, fields);
		if (
			Object.keys(result).length !== fields.length ||
			fields.some((field) => !Object.hasOwn(result, field))
		)
			throw unavailable();
		return result;
	} catch {
		throw unavailable();
	}
}

function string(value, pattern = id) {
	if (typeof value !== "string" || !pattern.test(value)) throw unavailable();
	return value;
}

function captureIdentity(value) {
	const captured = ownData(value, identityFields);
	string(captured.installationId);
	if (captured.storeId !== "spool") throw unavailable();
	string(captured.generationId);
	string(captured.epochId);
	uint64(captured.rootVersion);
	string(captured.generationRecordSha256, hash);
	const result = Object.freeze({ ...captured });
	return result;
}

function uint64(value) {
	if (
		typeof value !== "string" ||
		!decimal.test(value) ||
		BigInt(value) > MAX_U64
	)
		throw unavailable();
	return value;
}

function capturedPayload(method, value) {
	if (!methodSet.has(method)) throw unavailable();
	const noInput = method === "discoverPrepared";
	if (noInput) {
		const empty = ownData(value, []);
		return Object.freeze({ ...empty });
	}
	if (method === "observeHead") {
		const result = ownData(value, [
			"expectedVersion",
			"previousPosition",
			"previousCommitment",
		]);
		uint64(result.expectedVersion);
		uint64(result.previousPosition);
		string(result.previousCommitment, commitment);
		return Object.freeze({ ...result });
	}
	value = capturePlainData(value, confirmationFields);
	const confirmation =
		method === "confirm" ||
		method === "finalizeCancellation" ||
		(method === "observe" && value && Object.hasOwn(value, "position"));
	const fields = confirmation ? confirmationFields : baseFields;
	const result = ownData(value, fields);
	string(result.operationId, coreId);
	if (
		typeof result.operationType !== "string" ||
		!operationTypes.has(result.operationType)
	)
		throw unavailable();
	uint64(result.expectedVersion);
	string(result.previousCommitment, commitment);
	uint64(result.previousPosition);
	if (confirmation) {
		uint64(result.position);
		string(result.nextCommitment, commitment);
	}
	return Object.freeze({ ...result });
}

function capturedRequest(method, value) {
	const input = ownData(value, requestFields);
	if (
		input.protocol !== OPERATIONAL_SPOOL_AUTHORITY_PROTOCOL ||
		typeof input.requestId !== "string" ||
		!uuid.test(input.requestId)
	)
		throw unavailable();
	const identity = captureIdentity(input.identity);
	const payload = capturedPayload(method, input.payload);
	return Object.freeze({
		protocol: input.protocol,
		requestId: input.requestId,
		identity,
		payload,
	});
}

function assertResult(method, value) {
	const fields = ["transport", "remoteState", "clean", "admission", "ack"];
	value = capturePlainData(value, [...fields, "operation"]);
	const input = ownData(
		value,
		fields.concat(Object.hasOwn(value ?? {}, "operation") ? ["operation"] : []),
	);
	const allowedStates =
		method === "observe"
			? states
			: method === "observeHead"
				? new Set(["UNCERTAIN", "CONFIRMED"])
				: method === "discoverPrepared"
					? new Set(["UNCERTAIN", "PREPARED", "CANCELLING"])
					: new Set(["UNCERTAIN"]);
	if (
		!["UNKNOWN", "RESPONSE_RECEIVED"].includes(input.transport) ||
		!allowedStates.has(input.remoteState) ||
		input.clean !== false ||
		input.admission !== false ||
		input.ack !== false
	)
		throw unavailable();
	if (
		input.transport === "UNKNOWN" &&
		(input.remoteState !== "UNCERTAIN" || Object.hasOwn(input, "operation"))
	)
		throw unavailable();
	if (Object.hasOwn(input, "operation")) {
		if (
			method !== "discoverPrepared" ||
			!["PREPARED", "CANCELLING"].includes(input.remoteState)
		)
			throw unavailable();
		const operation = capturedPayload("reserve", input.operation);
		if (Object.keys(operation).length !== baseFields.length)
			throw unavailable();
		return Object.freeze({ ...input, operation });
	}
	if (
		method === "discoverPrepared" &&
		["PREPARED", "CANCELLING"].includes(input.remoteState)
	)
		throw unavailable();
	return Object.freeze({ ...input });
}

function equalIdentity(left, right) {
	return identityFields.every((field) => left[field] === right[field]);
}

function requestDigest(body) {
	if (
		typeof body !== "string" ||
		Buffer.byteLength(body, "utf8") > 8192 ||
		Buffer.from(body, "utf8").toString("utf8") !== body
	)
		throw unavailable();
	return createHash("sha256").update(body, "utf8").digest("hex");
}

function sameRequest(left, right) {
	if (left.protocol !== right.protocol || left.requestId !== right.requestId)
		return false;
	if (!equalIdentity(left.identity, right.identity)) return false;
	const leftPayload = left.payload;
	const rightPayload = right.payload;
	const fields = Object.keys(leftPayload);
	return (
		fields.length === Object.keys(rightPayload).length &&
		fields.every((field) => leftPayload[field] === rightPayload[field])
	);
}

function requestBodyDigest(method, request, body) {
	const expected = capturedRequest(method, request);
	const digest = requestDigest(body);
	let parsed;
	try {
		parsed = parseStrictJson(Buffer.from(body, "utf8"), {
			maxBytes: 8192,
			maxDepth: 8,
		});
	} catch {
		throw unavailable();
	}
	const actual = capturedRequest(method, parsed);
	if (!sameRequest(expected, actual)) throw unavailable();
	return digest;
}

export function captureOperationalSpoolAuthorityRequest(method, value) {
	return capturedRequest(method, value);
}

export function buildOperationalSpoolAuthorityResponse(
	method,
	request,
	requestBody,
	result,
) {
	const capturedRequestValue = capturedRequest(method, request);
	const identity = capturedRequestValue.identity;
	const capturedResult = assertResult(method, result);
	return Object.freeze({
		protocol: OPERATIONAL_SPOOL_AUTHORITY_PROTOCOL,
		requestId: capturedRequestValue.requestId,
		requestDigest: requestBodyDigest(method, capturedRequestValue, requestBody),
		identity,
		result: capturedResult,
	});
}

export function captureOperationalSpoolAuthorityResponse(
	method,
	request,
	requestBody,
	value,
) {
	const expectedRequest = capturedRequest(method, request);
	const input = ownData(value, responseFields);
	if (
		input.protocol !== OPERATIONAL_SPOOL_AUTHORITY_PROTOCOL ||
		input.requestId !== expectedRequest.requestId ||
		input.requestDigest !==
			requestBodyDigest(method, expectedRequest, requestBody)
	)
		throw unavailable();
	const identity = captureIdentity(input.identity);
	if (!equalIdentity(identity, expectedRequest.identity)) throw unavailable();
	return Object.freeze({
		protocol: input.protocol,
		requestId: input.requestId,
		requestDigest: input.requestDigest,
		identity,
		result: assertResult(method, input.result),
	});
}

export function operationalSpoolAuthorityRequestSigningBytes(apiId, path, body) {
	if (
		typeof apiId !== "string" ||
		!/^[a-z0-9]{5,20}$/.test(apiId) ||
		typeof path !== "string" ||
		!/^\/v2\/spool-authority\/(reserve|confirm|observe|observeHead|discoverPrepared|claimCancellation|finalizeCancellation|installRecoveryBarrier)$/.test(
			path,
		)
	)
		throw unavailable();
	const digest = requestDigest(body);
	return Buffer.from(
		JSON.stringify(["posta/spool-authority-request/v1", apiId, "POST", path, digest]),
		"utf8",
	);
}

export function isOperationalSpoolAuthorityMutation(method) {
	if (!methodSet.has(method)) throw unavailable();
	return mutationMethods.has(method);
}
