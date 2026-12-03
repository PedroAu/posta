import { createHash } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";

export const operationalAttestedClosedPath = "/v2/mediator/attested-closed";
const unavailable = () => new Error("attested closed contract unavailable");
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hash = /^[0-9a-f]{64}$/;
const challenge = /^[A-Za-z0-9_-]{43}$/;
const requestFields = [
	"format",
	"request",
	"sequence",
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
export const operationalAttestedClosedEvidenceFields = Object.freeze([
	"mainWitnessDigest",
	"dlqWitnessDigest",
	"mainRootDigest",
	"dlqRootDigest",
	"mainBindingDigest",
	"dlqBindingDigest",
	"tableDigest",
	"dynamoObservationDigest",
]);
export const operationalAttestedClosedDynamoObservationFields = Object.freeze([
	"status",
	"uncertain",
	"tableDescriptionMatchedBeforeAndAfter",
	"physicalTableBound",
	"administrativeRootsObserved",
	"mainHeadObserved",
	"dlqQueueStateObserved",
	"dlqReservationObserved",
	"recoveryReady",
	"production",
	"clean",
	"admission",
	"ack",
	"deletePermitted",
	"send",
]);
export const operationalAttestedClosedResponseFields = Object.freeze([
	"format",
	"status",
	"requestDigest",
	"sequence",
	"challenge",
	"observedAt",
	"validUntil",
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
	"mainWitnessDigest",
	"dlqWitnessDigest",
	"mainRootDigest",
	"dlqRootDigest",
	"mainBindingDigest",
	"dlqBindingDigest",
	"tableDigest",
	"dynamoObservation",
	"dynamoObservationDigest",
	"authorityObserved",
	"physicalTableBound",
	"authorityCurrent",
	"authorityHeadVerified",
	"recoveryValidated",
	"production",
	"clean",
	"admission",
	"ack",
	"deletePermitted",
	"send",
	"productionReady",
]);

export function captureOperationalAttestedClosedDynamoObservation(value) {
	let input;
	try {
		input = capturePlainData(
			value,
			operationalAttestedClosedDynamoObservationFields,
		);
	} catch {
		throw unavailable();
	}
	if (
		Object.keys(input).length !==
			operationalAttestedClosedDynamoObservationFields.length ||
		input.status !== "DYNAMO_OBSERVED_CLOSED" ||
		input.uncertain !== false ||
		input.tableDescriptionMatchedBeforeAndAfter !== true ||
		input.administrativeRootsObserved !== true ||
		[
			"physicalTableBound",
			"mainHeadObserved",
			"dlqQueueStateObserved",
			"dlqReservationObserved",
			"recoveryReady",
			"production",
			"clean",
			"admission",
			"ack",
			"deletePermitted",
			"send",
		].some((field) => input[field] !== false)
	)
		throw unavailable();
	return Object.freeze({ ...input });
}

export function operationalAttestedClosedDynamoObservationDigest(value) {
	return createHash("sha256")
		.update(
			Buffer.from(
				JSON.stringify(
					captureOperationalAttestedClosedDynamoObservation(value),
				),
			),
		)
		.digest("hex");
}

function time(value) {
	if (typeof value !== "string" || value.length !== 24) throw unavailable();
	const milliseconds = Date.parse(value);
	if (
		!Number.isFinite(milliseconds) ||
		new Date(milliseconds).toISOString() !== value
	)
		throw unavailable();
	return milliseconds;
}

export function captureOperationalAttestedClosedRequest(
	value,
	now = Date.now(),
) {
	let input;
	try {
		input = capturePlainData(value, requestFields);
	} catch {
		throw unavailable();
	}
	const issuedAt = time(input.issuedAt);
	const expiresAt = time(input.expiresAt);
	if (
		Object.keys(input).length !== requestFields.length ||
		input.format !== 1 ||
		input.request !== "attest-closed" ||
		!Number.isSafeInteger(input.sequence) ||
		input.sequence < 1 ||
		input.sequence > Number.MAX_SAFE_INTEGER ||
		!challenge.test(input.challenge ?? "") ||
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
		].every((value) => id.test(value ?? "")) ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
			input.sessionId ?? "",
		) ||
		!/^[a-z0-9]{5,20}$/.test(input.apiId ?? "") ||
		!hash.test(input.certificateSha256 ?? "") ||
		!hash.test(input.bindingDigest ?? "")
	)
		throw unavailable();
	return Object.freeze({ ...input });
}

export function operationalAttestedClosedSigningBytes(value, now = Date.now()) {
	return Buffer.from(
		JSON.stringify([
			"posta/authority-attested-closed/v1",
			captureOperationalAttestedClosedRequest(value, now),
		]),
	);
}

export function operationalAttestedClosedRequestDigest(
	value,
	now = Date.now(),
) {
	return createHash("sha256")
		.update(operationalAttestedClosedSigningBytes(value, now))
		.digest("hex");
}

export function captureOperationalAttestedClosedResponse(
	value,
	request,
	expectedEvidence,
	now = Date.now(),
) {
	let input;
	let evidence;
	try {
		input = capturePlainData(value, operationalAttestedClosedResponseFields);
		evidence = capturePlainData(
			expectedEvidence,
			operationalAttestedClosedEvidenceFields,
		);
	} catch {
		throw unavailable();
	}
	const expected = captureOperationalAttestedClosedRequest(request, now);
	const observation = captureOperationalAttestedClosedDynamoObservation(
		input.dynamoObservation,
	);
	const issuedAt = time(input.issuedAt);
	const expiresAt = time(input.expiresAt);
	const observedAt = time(input.observedAt);
	const validUntil = time(input.validUntil);
	if (
		Object.keys(input).length !==
			operationalAttestedClosedResponseFields.length ||
		input.format !== 1 ||
		input.status !== "ATTESTED_CLOSED" ||
		input.requestDigest !==
			operationalAttestedClosedRequestDigest(expected, now) ||
		input.sequence !== expected.sequence ||
		input.challenge !== expected.challenge ||
		observedAt !== issuedAt ||
		validUntil !== expiresAt ||
		issuedAt > now + 5_000 ||
		now >= expiresAt ||
		expiresAt <= issuedAt ||
		expiresAt - issuedAt > 15_000 ||
		[
			"installationId",
			"generationId",
			"epochId",
			"sessionId",
			"apiId",
			"certificateSha256",
			"rootVersion",
			"bindingDigest",
		].some((field) => input[field] !== expected[field]) ||
		input.dlqBindingDigest !== expected.bindingDigest ||
		operationalAttestedClosedEvidenceFields.some(
			(field) => !hash.test(input[field] ?? ""),
		) ||
		operationalAttestedClosedEvidenceFields.some(
			(field) => input[field] !== evidence[field],
		) ||
		input.dynamoObservationDigest !==
			operationalAttestedClosedDynamoObservationDigest(observation) ||
		input.authorityObserved !== true ||
		[
			"physicalTableBound",
			"authorityCurrent",
			"authorityHeadVerified",
			"recoveryValidated",
			"production",
			"clean",
			"admission",
			"ack",
			"deletePermitted",
			"send",
			"productionReady",
		].some((field) => input[field] !== false)
	)
		throw unavailable();
	return Object.freeze({ ...input, dynamoObservation: observation });
}
