// Pure cryptographic verification shared by isolated runtimes. This returns
// authenticated data only: it never creates a witness or authority capability,
// performs I/O, changes a monotonic floor, or opens a production gate.
import { timingSafeEqual, verify } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import {
	administrativeWitnessObservationBytes,
	captureAdministrativeWitnessObservation,
} from "./administrative-witness-admin-command.mjs";

const unavailable = () =>
	new Error("operational v2 signed witness unavailable");
const headFields = [
	"operationId",
	"witnessVersion",
	"stateSha256",
	"ledgerDigest",
	"authorizationDigest",
];

function signatureBytes(value) {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(value))
		throw unavailable();
	const bytes = Buffer.from(value, "base64url");
	if (bytes.length !== 64 || bytes.toString("base64url") !== value)
		throw unavailable();
	return bytes;
}

function sameHead(left, right) {
	return headFields.every((field) => left[field] === right[field]);
}

function sameBytes(left, right) {
	return (
		left.length === right.length &&
		timingSafeEqual(Buffer.from(left), Buffer.from(right))
	);
}

export function verifyOperationalV2WitnessObservation({
	raw,
	publicKey,
	pins,
	plan,
	canonicalPlan,
	challenge,
	previousObservation,
	previousStateBytes,
}) {
	let envelope;
	try {
		envelope = capturePlainData(raw, [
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
		throw unavailable();
	}
	if (
		Object.keys(envelope).length !== 8 ||
		envelope.production !== false ||
		envelope.clean !== false ||
		envelope.admission !== false ||
		envelope.ack !== false ||
		envelope.deletePermitted !== false ||
		envelope.send !== false
	)
		throw unavailable();
	const observation = captureAdministrativeWitnessObservation(
		envelope.observation,
	);
	if (
		!verify(
			null,
			administrativeWitnessObservationBytes(observation),
			publicKey,
			signatureBytes(envelope.signature),
		) ||
		observation.authorityDomainId !== pins.authorityDomainId ||
		observation.objectId !== pins.objectId ||
		observation.witnessId !== pins.witnessId ||
		observation.observerKeyId !== pins.observerKeyId ||
		observation.challenge !== challenge ||
		observation.request !== "observe" ||
		observation.operationId !== plan.operationId ||
		observation.state.operationId !== plan.operationId ||
		observation.state.kind !== plan.kind ||
		!["PREPARED", "RESOLVED"].includes(observation.state.state) ||
		!sameBytes(
			Buffer.from(JSON.stringify(observation.state.plan)),
			canonicalPlan,
		)
	)
		throw unavailable();
	const version = BigInt(observation.head.witnessVersion);
	const stateBytes = Buffer.from(JSON.stringify(observation.state));
	if (previousObservation) {
		const previousVersion = BigInt(previousObservation.head.witnessVersion);
		if (
			version < previousVersion ||
			(version === previousVersion &&
				(!sameHead(observation.head, previousObservation.head) ||
					!previousStateBytes ||
					!sameBytes(stateBytes, previousStateBytes))) ||
			(previousObservation.state.state === "RESOLVED" &&
				(observation.state.state !== "RESOLVED" ||
					observation.state.winner !== previousObservation.state.winner))
		)
			throw unavailable();
	}
	return Object.freeze({ observation, stateBytes });
}
