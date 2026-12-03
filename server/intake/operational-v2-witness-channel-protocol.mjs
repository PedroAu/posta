// Wire contract only. Peer authentication and witness signature verification
// are separate requirements; a captured frame grants no authority.
import { capturePlainData } from "../plain-data.mjs";
import { captureAdministrativeWitnessRequest } from "./administrative-witness-state.mjs";
import { captureAdministrativeWitnessObservation } from "./administrative-witness-admin-command.mjs";

export const WITNESS_CHANNEL_PROTOCOL = "POSTA_WITNESS_OBSERVE_CHANNEL_V1";
export const WITNESS_CHANNEL_MAX_FRAME = 32_768;
const unavailable = () => new Error("witness observation channel unavailable");
const requestFields = [
	"protocol",
	"id",
	"op",
	"kind",
	"challenge",
	"operationId",
	"minimumWitnessVersion",
	"expectedRootVersion",
	"expectedBindingDigest",
];
const responseFields = ["protocol", "id", "op", "kind", "signedObservation"];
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

function exact(raw, fields) {
	const value = capturePlainData(raw, fields);
	if (Object.keys(value).length !== fields.length) throw unavailable();
	return value;
}

function sequence(value) {
	if (
		typeof value !== "string" ||
		!/^[1-9][0-9]{0,19}$/.test(value) ||
		BigInt(value) > (1n << 64n) - 1n
	)
		throw unavailable();
	return value;
}

function bounded(value) {
	if (Buffer.byteLength(JSON.stringify(value)) + 1 > WITNESS_CHANNEL_MAX_FRAME)
		throw unavailable();
	return Object.freeze(value);
}

export function witnessRequestForObservation(raw) {
	const request = captureWitnessChannelRequest(raw);
	return captureAdministrativeWitnessRequest({
		format: 1,
		request: "observe",
		challenge: request.challenge,
		operationId: request.operationId,
		kind: request.kind,
		winner: null,
		minimumWitnessVersion: request.minimumWitnessVersion,
		expectedRootVersion: request.expectedRootVersion,
		expectedBindingDigest: request.expectedBindingDigest,
	});
}

export function captureWitnessChannelRequest(raw) {
	const value = exact(raw, requestFields);
	if (value.protocol !== WITNESS_CHANNEL_PROTOCOL || value.op !== "observe")
		throw unavailable();
	sequence(value.id);
	captureAdministrativeWitnessRequest({
		format: 1,
		request: "observe",
		challenge: value.challenge,
		operationId: value.operationId,
		kind: value.kind,
		winner: null,
		minimumWitnessVersion: value.minimumWitnessVersion,
		expectedRootVersion: value.expectedRootVersion,
		expectedBindingDigest: value.expectedBindingDigest,
	});
	return bounded({ ...value });
}

export function captureWitnessChannelResponse(raw, rawRequest) {
	const request = captureWitnessChannelRequest(rawRequest);
	const response = exact(raw, responseFields);
	if (
		response.protocol !== WITNESS_CHANNEL_PROTOCOL ||
		response.id !== request.id ||
		response.op !== "observe" ||
		response.kind !== request.kind
	)
		throw unavailable();
	const signed = exact(response.signedObservation, envelopeFields);
	if (
		envelopeFields.slice(2).some((field) => signed[field] !== false) ||
		typeof signed.signature !== "string" ||
		!/^[A-Za-z0-9_-]{86}$/.test(signed.signature)
	)
		throw unavailable();
	const signature = Buffer.from(signed.signature, "base64url");
	if (
		signature.length !== 64 ||
		signature.toString("base64url") !== signed.signature
	)
		throw unavailable();
	const observation = captureAdministrativeWitnessObservation(
		signed.observation,
	);
	if (
		observation.request !== "observe" ||
		observation.challenge !== request.challenge ||
		observation.operationId !== request.operationId ||
		observation.state.kind !== request.kind ||
		BigInt(observation.head.witnessVersion) <
			BigInt(request.minimumWitnessVersion)
	)
		throw unavailable();
	return bounded({
		...response,
		signedObservation: Object.freeze({ ...signed, observation }),
	});
}
