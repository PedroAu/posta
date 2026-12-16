import {campaignRevisionFixtureKind, campaignRevisionFixtureEnabled} from './operational-campaign-revision-fixture.mjs';
// The transport contract for the V2 operational authority.  This module is
// deliberately only an envelope/canonicalisation boundary: it is not an
// authority, a lock, a signer, an HTTP handler, or a production-readiness
// assertion.  The handler supplies the signed route and the mediator core
// remains the only owner of DynamoDB transitions.
import { createHash, randomUUID } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import {
	assertOperationalAuthorityHandoverClosed,
	operationalAuthorityGenerationRecordBytes,
} from "./operational-authority-handover-closed-contract.mjs";
import { assertOperationalV2Bindings } from "./operational-v2-bindings-capability.mjs";
import { assertOwnerRevisionRpcMethod, assertOwnerRevisionRpcPermit } from "./owner-revision-rpc-scope.mjs";
import { parseStrictJson } from "./strict-json.mjs";

export const OPERATIONAL_V2_AUTHORITY_PROTOCOL = "POSTA_AUTHORITY_RPC_V2";
export const OPERATIONAL_V2_AUTHORITY_METHODS = Object.freeze([
	"reserve",
	"confirm",
	"observe",
	"observeHead",
	"observeFinalization",
	"observeFinalizationPrepared",
	"discoverPrepared",
	"claimCancellation",
	"finalizeCancellation",
	"installRecoveryBarrier",
]);

const methodSet = new Set(OPERATIONAL_V2_AUTHORITY_METHODS);
const ownerRevisionMethods = new Set([
	"reserve", "observe", "confirm", "discoverPrepared", "observeFinalizationPrepared",
]);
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
	"replay-main",
	"replay-spool",
	"checkpoint",
	"provider-completion",
	"consent-grant", "auth-session", "schedule-operation", "schedule-stage", "schedule-publish", "queue-operation", "queue-resume", "owner-test-prepare", "owner-test-finish",
]);
const states = new Set([
	"UNCERTAIN",
	"PREPARED",
	"CANCELLING",
	"REJECTED",
	"CONFIRMED",
	"CANCELLED",
]);
const identityCapabilities = new WeakMap();

function unavailable() {
	return new Error("operational v2 authority protocol unavailable");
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

function captureIdentity(value, brand = false) {
	const captured = ownData(value, identityFields);
	string(captured.installationId);
	if (captured.storeId !== "main") throw unavailable();
	string(captured.generationId);
	string(captured.epochId);
	uint64(captured.rootVersion);
	string(captured.generationRecordSha256, hash);
	const result = Object.freeze({ ...captured });
	if (brand) identityCapabilities.set(result, brand);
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

function capturedPayload(method, value, permit) {
	if (!methodSet.has(method) ||
		(permit !== undefined && !ownerRevisionMethods.has(method))) throw unavailable();
	const noInput = method === "discoverPrepared";
	if (noInput) {
		const empty = ownData(value, []);
		return Object.freeze({ ...empty });
	}
	if (method === "observeHead" || method === "observeFinalization") {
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
	const confirmation =
		method === "confirm" || method === "observeFinalizationPrepared" ||
		method === "finalizeCancellation" ||
		(method === "observe" && value && Object.hasOwn(value, "position"));
	const fields = confirmation ? confirmationFields : baseFields;
	const result = ownData(value, fields);
	string(result.operationId, coreId);
	uint64(result.expectedVersion);
	string(result.previousCommitment, commitment);
	uint64(result.previousPosition);
	if (confirmation) {
		uint64(result.position);
		string(result.nextCommitment, commitment);
	}
	const payload = Object.freeze({ ...result });
	if (permit !== undefined) {
		if (payload.operationType !== campaignRevisionFixtureKind) throw unavailable();
	} else if (!operationTypes.has(payload.operationType) &&
		!(campaignRevisionFixtureEnabled() && payload.operationType === campaignRevisionFixtureKind)) {
		throw unavailable();
	}
	return payload;
}

function capturedRequest(method, value, permit) {
	const input = ownData(value, requestFields);
	if (
		input.protocol !== OPERATIONAL_V2_AUTHORITY_PROTOCOL ||
		!uuid.test(input.requestId ?? "")
	)
		throw unavailable();
	const identity = captureIdentity(input.identity);
	const payload = capturedPayload(method, input.payload, permit);
	if (permit !== undefined &&
		assertOwnerRevisionRpcMethod(permit, identity, method, payload) !== true) throw unavailable();
	return Object.freeze({
		protocol: input.protocol,
		requestId: input.requestId,
		identity,
		payload,
	});
}

function assertResult(method, value, identity, permit) {
	const fields = ["transport", "remoteState", "clean", "admission", "ack"];
	const input = ownData(
		value,
		fields.concat(Object.hasOwn(value ?? {}, "operation") ? ["operation"] : []),
	);
	const allowedStates =
        method === "observeFinalizationPrepared" ? new Set(["UNCERTAIN", "PREPARED"]) :
		method === "observe"
			? states
			: method === "observeHead" || method === "observeFinalization"
				? new Set(["UNCERTAIN", "CONFIRMED"])
				: method === "discoverPrepared"
					? new Set(["UNCERTAIN", "PREPARED", "CANCELLING"])
					: new Set(["UNCERTAIN"]);
	if (
		!["UNKNOWN", "RESPONSE_RECEIVED"].includes(input.transport) ||
		!allowedStates.has(input.remoteState) ||
		(permit !== undefined && method === "discoverPrepared" && input.remoteState === "CANCELLING") ||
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
		// Discovery has an empty request. Bind the returned operation to
		// the scoped predecessor before it can guide recovery.
		const operation = capturedPayload("reserve", input.operation, permit);
		if (Object.keys(operation).length !== baseFields.length ||
			(permit !== undefined &&
				assertOwnerRevisionRpcPermit(permit, identity, operation) !== true))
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

function sameTable(left, right) {
	return ["account", "region", "tableName", "tableId"].every(
		(field) => left?.[field] === right?.[field],
	);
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

function requestBodyDigest(method, expected, body, permit) {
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
	const actual = capturedRequest(method, parsed, permit);
	if (!sameRequest(expected, actual)) throw unavailable();
	return digest;
}

/** Derive the only identity accepted by the V2 request envelope. */
export function deriveOperationalV2AuthorityIdentity({
	bindings,
	verifiedHandover,
}) {
	let bound;
	try {
		bound = assertOperationalV2Bindings(bindings);
		assertOperationalAuthorityHandoverClosed(verifiedHandover);
	} catch {
		throw unavailable();
	}
	const main = bound.main;
	const dlq = bound.dlq;
	const payload = verifiedHandover.payload;
	const identity = bound.identity;
	let recordDigest;
	try {
		recordDigest = createHash("sha256")
			.update(operationalAuthorityGenerationRecordBytes(payload, true))
			.digest("hex");
	} catch {
		throw unavailable();
	}
	if (
		identity.table.account !== "620444453976" ||
		identity.table.region !== "us-east-2" ||
		Reflect.get(main, "binding").storeId !== "main" ||
		dlq.envelope.payload.storeId !== "dlq" ||
		payload.storeId !== "main" ||
		payload.installationId !== identity.installationId ||
		payload.newGenerationId !== identity.generationId ||
		payload.newEpochId !== identity.epochId ||
		payload.newRootVersion !== identity.rootVersion ||
		payload.newSessionId !== Reflect.get(dlq, "binding").sessionId ||
		payload.newMainBindingDigest !== main.expectedBindingDigest ||
		payload.newDlqBindingDigest !== dlq.expectedBindingDigest ||
		payload.newMainWitnessDigest !== bound.witnessPinsDigests.main ||
		payload.newDlqWitnessDigest !== bound.witnessPinsDigests.dlq ||
		payload.newMainRootDigest !== main.expectedAnchorDigest ||
		payload.newDlqRootDigest !== dlq.expectedAnchorDigest ||
		payload.newGenerationRecordSha256 !== recordDigest ||
		!sameTable(payload.table, identity.table) ||
		!sameTable(main.envelope.payload.table, identity.table) ||
		!sameTable(dlq.envelope.payload.table, identity.table) ||
		verifiedHandover.signerDigest !==
			createHash("sha256")
				.update(main.publicKey.export({ type: "spki", format: "der" }))
				.digest("hex") ||
		Reflect.get(main, "binding").installationId !==
			Reflect.get(dlq, "binding").installationId ||
		Reflect.get(main, "binding").generationId !==
			Reflect.get(dlq, "binding").generationId ||
		Reflect.get(main, "binding").epochId !==
			Reflect.get(dlq, "binding").epochId ||
		Reflect.get(main, "binding").rootVersion !==
			Reflect.get(dlq, "binding").rootVersion ||
		Reflect.get(main, "binding").apiId !== Reflect.get(dlq, "binding").apiId ||
		Reflect.get(main, "binding").certificateSha256 !==
			Reflect.get(dlq, "binding").certificateSha256
	)
		throw unavailable();
	return captureIdentity(
		{
			installationId: identity.installationId,
			storeId: "main",
			generationId: identity.generationId,
			epochId: identity.epochId,
			rootVersion: identity.rootVersion,
			generationRecordSha256: payload.newGenerationRecordSha256,
		},
		bound,
	);
}

export function buildOperationalV2AuthorityRequest({
	method,
	identity,
	payload,
	requestId = randomUUID(),
}, permit) {
	assertOperationalV2Bindings(identityCapabilities.get(identity));
	if (typeof requestId !== "string" || !uuid.test(requestId))
		throw unavailable();
	return capturedRequest(method, {
		protocol: OPERATIONAL_V2_AUTHORITY_PROTOCOL,
		requestId,
		identity,
		payload,
	}, permit);
}

export function captureOperationalV2AuthorityRequest(method, value, permit) {
	return capturedRequest(method, value, permit);
}

export function buildOperationalV2AuthorityResponse(
	method,
	request,
	requestBody,
	result,
	permit,
) {
	const capturedRequestValue = capturedRequest(method, request, permit);
	const identity = capturedRequestValue.identity;
	const capturedResult = assertResult(method, result, identity, permit);
	return Object.freeze({
		protocol: OPERATIONAL_V2_AUTHORITY_PROTOCOL,
		requestId: capturedRequestValue.requestId,
		requestDigest: requestBodyDigest(method, capturedRequestValue, requestBody, permit),
		identity,
		result: capturedResult,
	});
}

export function captureOperationalV2AuthorityResponse(
	method,
	request,
	requestBody,
	value,
	permit,
) {
	const expectedRequest = capturedRequest(method, request, permit);
	const input = ownData(value, responseFields);
	if (
		input.protocol !== OPERATIONAL_V2_AUTHORITY_PROTOCOL ||
		input.requestId !== expectedRequest.requestId ||
		input.requestDigest !==
			requestBodyDigest(method, expectedRequest, requestBody, permit)
	)
		throw unavailable();
	const identity = captureIdentity(input.identity);
	if (!equalIdentity(identity, expectedRequest.identity)) throw unavailable();
	return Object.freeze({
		protocol: input.protocol,
		requestId: input.requestId,
		requestDigest: input.requestDigest,
		identity,
		result: assertResult(method, input.result, identity, permit),
	});
}

export function operationalV2AuthorityRequestSigningBytes(apiId, path, body) {
	if (
		typeof apiId !== "string" ||
		!/^[a-z0-9]{5,20}$/.test(apiId) ||
		typeof path !== "string" ||
		!/^\/v2\/authority\/(reserve|confirm|observe|observeHead|observeFinalization|observeFinalizationPrepared|discoverPrepared|claimCancellation|finalizeCancellation|installRecoveryBarrier)$/.test(
			path,
		)
	)
		throw unavailable();
	const digest = requestDigest(body);
	return Buffer.from(
		JSON.stringify(["posta/authority-request/v2", apiId, "POST", path, digest]),
		"utf8",
	);
}

export function isOperationalV2AuthorityMutation(method) {
	if (!methodSet.has(method)) throw unavailable();
	return mutationMethods.has(method);
}
