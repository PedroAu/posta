// Pure contract for the separately authenticated administrative ceremony in
// ADR-018. It performs no storage, network or Cloudflare operation. A caller
// must persist the returned state and ledger entry atomically and enforce
// nonce/command uniqueness. The internal ledger is not an anti-rollback proof
// for restoration of the Durable Object itself.
import { createHash, KeyObject, verify } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import {
	applyAdministrativeWitnessRequest,
	captureAdministrativeWitnessRequest,
	captureProvisionedAdministrativeWitnessState,
} from "./administrative-witness-state.mjs";
import { serializeAdministrativeWitnessState } from "./experimental-administrative-witness-sqlite.mjs";
import { captureSignedWitnessPlan } from "./experimental-signed-witness.mjs";

const unavailable = () =>
	new Error("administrative witness command unavailable");
const hashPattern = /^[0-9a-f]{64}$/;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const counterPattern = /^(0|[1-9][0-9]{0,19})$/;
const maxCounter = (1n << 64n) - 1n;
const verifiedCommands = new WeakMap();
const commandFields = [
	"format",
	"authorityDomainId",
	"objectId",
	"witnessId",
	"adminKeyId",
	"observerKeyId",
	"action",
	"nonce",
	"issuedAt",
	"expiresAt",
	"expectedHead",
	"plan",
	"request",
	"resolutionEvidence",
];
const headFields = [
	"operationId",
	"witnessVersion",
	"stateSha256",
	"ledgerDigest",
	"authorizationDigest",
];
const evidenceFields = [
	"format",
	"authorityDomainId",
	"objectId",
	"witnessId",
	"observerKeyId",
	"operationId",
	"kind",
	"winner",
	"rootVersion",
	"bindingDigest",
	"observationDigest",
	"observedAt",
];
const ledgerFields = [
	"format",
	"authorityDomainId",
	"objectId",
	"witnessId",
	"adminKeyId",
	"observerKeyId",
	"witnessVersion",
	"operationId",
	"action",
	"nonce",
	"commandDigest",
	"previousLedgerDigest",
	"stateSha256",
	"stateJson",
];
const receiptFields = [
	"format",
	"authorityDomainId",
	"objectId",
	"witnessId",
	"adminKeyId",
	"observerKeyId",
	"action",
	"nonce",
	"commandDigest",
	"head",
	"clean",
	"admission",
	"ack",
	"deletePermitted",
	"send",
];
const observationFields = [
	"format",
	"authorityDomainId",
	"objectId",
	"witnessId",
	"observerKeyId",
	"challenge",
	"request",
	"operationId",
	"state",
	"head",
	"production",
	"clean",
	"admission",
	"ack",
	"deletePermitted",
	"send",
];

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function captureExact(value, fields) {
	let input;
	try {
		input = capturePlainData(value, fields);
	} catch {
		throw unavailable();
	}
	if (Object.keys(input).length !== fields.length) throw unavailable();
	return input;
}

function canonicalTime(value) {
	if (typeof value !== "string") throw unavailable();
	const time = Date.parse(value);
	if (!Number.isFinite(time) || new Date(time).toISOString() !== value)
		throw unavailable();
	return { value, time };
}

function counter(value, allowZero = false) {
	if (
		typeof value !== "string" ||
		!counterPattern.test(value) ||
		BigInt(value) > maxCounter ||
		(!allowZero && value === "0")
	) {
		throw unavailable();
	}
	return value;
}

function canonicalNonce(value) {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value))
		throw unavailable();
	const bytes = Buffer.from(value, "base64url");
	if (bytes.length !== 32 || bytes.toString("base64url") !== value)
		throw unavailable();
	return value;
}

function keyId(key) {
	if (
		!(key instanceof KeyObject) ||
		key.type !== "public" ||
		key.asymmetricKeyType !== "ed25519"
	) {
		throw unavailable();
	}
	return sha256(key.export({ type: "spki", format: "der" }));
}

function signatureBytes(value) {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(value))
		throw unavailable();
	const bytes = Buffer.from(value, "base64url");
	if (bytes.length !== 64 || bytes.toString("base64url") !== value)
		throw unavailable();
	return bytes;
}

function captureHead(value) {
	const head = captureExact(value, headFields);
	if (
		!hashPattern.test(head.operationId ?? "") ||
		!hashPattern.test(head.stateSha256 ?? "") ||
		!hashPattern.test(head.ledgerDigest ?? "") ||
		!hashPattern.test(head.authorizationDigest ?? "")
	) {
		throw unavailable();
	}
	counter(head.witnessVersion);
	return Object.freeze(
		Object.fromEntries(headFields.map((field) => [field, head[field]])),
	);
}

export function captureAdministrativeWitnessHead(value) {
	return captureHead(value);
}

function captureEvidence(value) {
	const evidence = captureExact(value, evidenceFields);
	if (
		evidence.format !== 1 ||
		!idPattern.test(evidence.authorityDomainId ?? "") ||
		!idPattern.test(evidence.objectId ?? "") ||
		!idPattern.test(evidence.witnessId ?? "") ||
		!hashPattern.test(evidence.observerKeyId ?? "") ||
		!hashPattern.test(evidence.operationId ?? "") ||
		!["main", "dlq"].includes(evidence.kind) ||
		!["PENDING", "BARRIER"].includes(evidence.winner) ||
		!hashPattern.test(evidence.bindingDigest ?? "") ||
		!hashPattern.test(evidence.observationDigest ?? "")
	) {
		throw unavailable();
	}
	counter(evidence.rootVersion);
	canonicalTime(evidence.observedAt);
	return Object.freeze({ ...evidence });
}

export function administrativeWitnessResolutionEvidenceBytes(value) {
	const evidence = captureEvidence(value);
	return Buffer.from(
		JSON.stringify([
			"posta/administrative-witness-resolution-evidence/ed25519/v1",
			...evidenceFields.map((field) => evidence[field]),
		]),
		"utf8",
	);
}

function captureEvidenceEnvelope(value) {
	const envelope = captureExact(value, ["evidence", "signature"]);
	return Object.freeze({
		evidence: captureEvidence(envelope.evidence),
		signature: signatureBytes(envelope.signature).toString("base64url"),
	});
}

function captureCommand(value) {
	const command = captureExact(value, commandFields);
	if (
		command.format !== 2 ||
		!idPattern.test(command.authorityDomainId ?? "") ||
		!idPattern.test(command.objectId ?? "") ||
		!idPattern.test(command.witnessId ?? "") ||
		!hashPattern.test(command.adminKeyId ?? "") ||
		!hashPattern.test(command.observerKeyId ?? "") ||
		!["genesis", "reserve", "resolve", "rotate"].includes(command.action)
	) {
		throw unavailable();
	}
	canonicalNonce(command.nonce);
	const issued = canonicalTime(command.issuedAt);
	const expires = canonicalTime(command.expiresAt);
	if (expires.time <= issued.time) throw unavailable();
	const expectedHead =
		command.expectedHead === null ? null : captureHead(command.expectedHead);
	let plan = null;
	let request = null;
	let resolutionEvidence = null;
	if (["genesis", "rotate"].includes(command.action)) {
		try {
			plan = captureSignedWitnessPlan(command.plan);
		} catch {
			throw unavailable();
		}
		if (command.request !== null || command.resolutionEvidence !== null)
			throw unavailable();
	} else {
		try {
			request = captureAdministrativeWitnessRequest(command.request);
		} catch {
			throw unavailable();
		}
		if (command.plan !== null || request.request !== command.action)
			throw unavailable();
		if (command.action === "resolve") {
			resolutionEvidence = captureEvidenceEnvelope(command.resolutionEvidence);
		} else if (command.resolutionEvidence !== null) {
			throw unavailable();
		}
	}
	if ((command.action === "genesis") !== (expectedHead === null))
		throw unavailable();
	return Object.freeze({
		format: 2,
		authorityDomainId: command.authorityDomainId,
		objectId: command.objectId,
		witnessId: command.witnessId,
		adminKeyId: command.adminKeyId,
		observerKeyId: command.observerKeyId,
		action: command.action,
		nonce: command.nonce,
		issuedAt: issued.value,
		expiresAt: expires.value,
		expectedHead,
		plan,
		request,
		resolutionEvidence,
	});
}

function commandSerializable(command) {
	return {
		...command,
		resolutionEvidence: command.resolutionEvidence
			? {
					evidence: command.resolutionEvidence.evidence,
					signature: command.resolutionEvidence.signature,
				}
			: null,
	};
}

export function administrativeWitnessAdminCommandBytes(value) {
	const command = captureCommand(value);
	const serializable = commandSerializable(command);
	return Buffer.from(
		JSON.stringify([
			"posta/administrative-witness-admin-command/ed25519/v2",
			...commandFields.map((field) => serializable[field]),
		]),
		"utf8",
	);
}

const authenticationFields = [
	"envelope",
	"adminPublicKey",
	"observerPublicKey",
	"expectedAuthorityDomainId",
	"expectedObjectId",
	"expectedWitnessId",
	"expectedAdminKeyId",
	"expectedObserverKeyId",
];

function authenticateCommand(input) {
	const envelope = captureExact(input.envelope, ["command", "signature"]);
	const command = captureCommand(envelope.command);
	const adminId = keyId(input.adminPublicKey);
	const observerId = keyId(input.observerPublicKey);
	if (
		input.adminPublicKey === input.observerPublicKey ||
		adminId === observerId ||
		command.authorityDomainId !== input.expectedAuthorityDomainId ||
		command.objectId !== input.expectedObjectId ||
		command.witnessId !== input.expectedWitnessId ||
		command.adminKeyId !== input.expectedAdminKeyId ||
		command.observerKeyId !== input.expectedObserverKeyId ||
		adminId !== input.expectedAdminKeyId ||
		observerId !== input.expectedObserverKeyId
	) {
		throw unavailable();
	}
	const bytes = administrativeWitnessAdminCommandBytes(
		commandSerializable(command),
	);
	if (
		!verify(
			null,
			bytes,
			input.adminPublicKey,
			signatureBytes(envelope.signature),
		)
	) {
		throw unavailable();
	}
	return Object.freeze({ command, bytes, commandDigest: sha256(bytes) });
}

export function authenticateAdministrativeWitnessAdminReplay(options) {
	const input = captureExact(options, authenticationFields);
	const authenticated = authenticateCommand(input);
	return Object.freeze({
		commandDigest: authenticated.commandDigest,
		nonce: authenticated.command.nonce,
		action: authenticated.command.action,
	});
}

export function verifyAdministrativeWitnessAdminCommand(options) {
	const input = captureExact(options, [
		...authenticationFields,
		"now",
		"maxValidityMs",
	]);
	const authenticated = authenticateCommand(input);
	const { command, bytes, commandDigest } = authenticated;
	if (
		!Number.isSafeInteger(input.maxValidityMs) ||
		input.maxValidityMs < 1 ||
		input.maxValidityMs > 900_000
	) {
		throw unavailable();
	}
	const now = input.now instanceof Date ? input.now.getTime() : input.now;
	const issuedAt = Date.parse(command.issuedAt);
	const expiresAt = Date.parse(command.expiresAt);
	if (
		!Number.isFinite(now) ||
		new Date(now).getTime() !== now ||
		now < issuedAt ||
		now >= expiresAt ||
		expiresAt - issuedAt > input.maxValidityMs
	) {
		throw unavailable();
	}
	if (command.resolutionEvidence) {
		const evidence = command.resolutionEvidence.evidence;
		if (
			evidence.authorityDomainId !== command.authorityDomainId ||
			evidence.objectId !== command.objectId ||
			evidence.witnessId !== command.witnessId ||
			evidence.observerKeyId !== input.expectedObserverKeyId ||
			evidence.operationId !== command.request.operationId ||
			evidence.kind !== command.request.kind ||
			evidence.winner !== command.request.winner ||
			Date.parse(evidence.observedAt) > issuedAt ||
			now - Date.parse(evidence.observedAt) > input.maxValidityMs ||
			!verify(
				null,
				administrativeWitnessResolutionEvidenceBytes(evidence),
				input.observerPublicKey,
				signatureBytes(command.resolutionEvidence.signature),
			)
		) {
			throw unavailable();
		}
	}
	const capability = Object.freeze(Object.create(null));
	verifiedCommands.set(
		capability,
		Object.freeze({
			command,
			commandBytes: bytes,
			commandDigest,
		}),
	);
	return capability;
}

function sameHead(left, right) {
	return headFields.every((field) => left[field] === right[field]);
}

function sameIdentity(left, right) {
	return (
		left.installationId === right.installationId &&
		left.generationId === right.generationId &&
		left.epochId === right.epochId &&
		left.subjectId === right.subjectId &&
		left.rootVersion === right.rootVersion &&
		left.bindingDigest === right.bindingDigest &&
		["account", "region", "tableName", "tableId"].every(
			(field) => left.table[field] === right.table[field],
		)
	);
}

function stateHead(state, ledgerDigest) {
	const bytes = serializeAdministrativeWitnessState(state);
	return Object.freeze({
		operationId: state.operationId,
		witnessVersion: state.witnessVersion,
		stateSha256: sha256(Buffer.from(bytes, "utf8")),
		ledgerDigest,
		authorizationDigest: state.authorizationDigest,
	});
}

function captureLedgerEntry(value) {
	const entry = captureExact(value, ledgerFields);
	if (
		entry.format !== 2 ||
		!idPattern.test(entry.authorityDomainId ?? "") ||
		!idPattern.test(entry.objectId ?? "") ||
		!idPattern.test(entry.witnessId ?? "") ||
		!hashPattern.test(entry.adminKeyId ?? "") ||
		!hashPattern.test(entry.observerKeyId ?? "") ||
		!hashPattern.test(entry.operationId ?? "") ||
		!["genesis", "reserve", "resolve", "rotate"].includes(entry.action) ||
		!hashPattern.test(entry.commandDigest ?? "") ||
		!hashPattern.test(entry.stateSha256 ?? "") ||
		typeof entry.stateJson !== "string" ||
		entry.stateJson.length < 1 ||
		entry.stateJson.length > 65_536
	) {
		throw unavailable();
	}
	canonicalNonce(entry.nonce);
	counter(entry.witnessVersion);
	if (
		(entry.witnessVersion === "1") !== (entry.previousLedgerDigest === null) ||
		(entry.previousLedgerDigest !== null &&
			!hashPattern.test(entry.previousLedgerDigest ?? ""))
	) {
		throw unavailable();
	}
	let state;
	try {
		state = captureProvisionedAdministrativeWitnessState(
			JSON.parse(entry.stateJson),
		);
	} catch {
		throw unavailable();
	}
	if (
		serializeAdministrativeWitnessState(state) !== entry.stateJson ||
		state.witnessId !== entry.witnessId ||
		state.witnessVersion !== entry.witnessVersion ||
		state.operationId !== entry.operationId ||
		state.authorizationDigest !== entry.commandDigest ||
		sha256(Buffer.from(entry.stateJson, "utf8")) !== entry.stateSha256
	) {
		throw unavailable();
	}
	if (
		(entry.action === "genesis") !== (entry.witnessVersion === "1") ||
		(["genesis", "rotate"].includes(entry.action) &&
			state.state !== "PROVISIONED") ||
		(entry.action === "reserve" && state.state !== "PREPARED") ||
		(entry.action === "resolve" && state.state !== "RESOLVED")
	) {
		throw unavailable();
	}
	return Object.freeze({ ...entry });
}

export function administrativeWitnessLedgerEntryBytes(value) {
	const entry = captureLedgerEntry(value);
	return Buffer.from(
		JSON.stringify([
			"posta/administrative-witness-ledger-entry/v2",
			...ledgerFields.map((field) => entry[field]),
		]),
		"utf8",
	);
}

function captureReceipt(value) {
	const receipt = captureExact(value, receiptFields);
	if (
		receipt.format !== 2 ||
		!idPattern.test(receipt.authorityDomainId ?? "") ||
		!idPattern.test(receipt.objectId ?? "") ||
		!idPattern.test(receipt.witnessId ?? "") ||
		!hashPattern.test(receipt.adminKeyId ?? "") ||
		!hashPattern.test(receipt.observerKeyId ?? "") ||
		!["genesis", "reserve", "resolve", "rotate"].includes(receipt.action) ||
		!hashPattern.test(receipt.commandDigest ?? "") ||
		receipt.clean !== false ||
		receipt.admission !== false ||
		receipt.ack !== false ||
		receipt.deletePermitted !== false ||
		receipt.send !== false
	) {
		throw unavailable();
	}
	canonicalNonce(receipt.nonce);
	const head = captureHead(receipt.head);
	if (head.authorizationDigest !== receipt.commandDigest) throw unavailable();
	return Object.freeze({ ...receipt, head });
}

export function administrativeWitnessAdminReceiptBytes(value) {
	const receipt = captureReceipt(value);
	return Buffer.from(
		JSON.stringify([
			"posta/administrative-witness-admin-receipt/ed25519/v2",
			...receiptFields.map((field) => receipt[field]),
		]),
		"utf8",
	);
}

export function captureAdministrativeWitnessObservation(value) {
	const observation = captureExact(value, observationFields);
	if (
		observation.format !== 2 ||
		!idPattern.test(observation.authorityDomainId ?? "") ||
		!idPattern.test(observation.objectId ?? "") ||
		!idPattern.test(observation.witnessId ?? "") ||
		!hashPattern.test(observation.observerKeyId ?? "") ||
		observation.request !== "observe" ||
		!hashPattern.test(observation.operationId ?? "") ||
		observation.production !== false ||
		observation.clean !== false ||
		observation.admission !== false ||
		observation.ack !== false ||
		observation.deletePermitted !== false ||
		observation.send !== false
	) {
		throw unavailable();
	}
	canonicalNonce(observation.challenge);
	const state = captureProvisionedAdministrativeWitnessState(observation.state);
	const head = captureHead(observation.head);
	const stateJson = serializeAdministrativeWitnessState(state);
	if (
		state.witnessId !== observation.witnessId ||
		state.operationId !== observation.operationId ||
		head.operationId !== observation.operationId ||
		head.witnessVersion !== state.witnessVersion ||
		head.authorizationDigest !== state.authorizationDigest ||
		head.stateSha256 !== sha256(Buffer.from(stateJson, "utf8"))
	) {
		throw unavailable();
	}
	return Object.freeze({ ...observation, state, head });
}

export function administrativeWitnessObservationBytes(value) {
	const observation = captureAdministrativeWitnessObservation(value);
	return Buffer.from(
		JSON.stringify([
			"posta/administrative-witness-observation/ed25519/v2",
			...observationFields.map((field) => observation[field]),
		]),
		"utf8",
	);
}

function nextStateFor(current, command, commandDigest) {
	if (command.action === "genesis") {
		if (current !== null) throw unavailable();
		return captureProvisionedAdministrativeWitnessState({
			format: 1,
			witnessId: command.witnessId,
			witnessVersion: "1",
			authorizationDigest: commandDigest,
			operationId: command.plan.operationId,
			kind: command.plan.kind,
			plan: command.plan,
			state: "PROVISIONED",
			winner: null,
		});
	}
	if (current === null || current.witnessId !== command.witnessId)
		throw unavailable();
	if (command.action === "rotate") {
		if (
			current.state !== "RESOLVED" ||
			current.operationId === command.plan.operationId ||
			current.kind !== command.plan.kind ||
			BigInt(current.witnessVersion) === maxCounter
		) {
			throw unavailable();
		}
		const winner =
			current.winner === "PENDING"
				? current.plan.pending
				: current.plan.barrier;
		if (!sameIdentity(winner, command.plan.previous)) throw unavailable();
		return captureProvisionedAdministrativeWitnessState({
			format: 1,
			witnessId: current.witnessId,
			witnessVersion: (BigInt(current.witnessVersion) + 1n).toString(),
			authorizationDigest: commandDigest,
			operationId: command.plan.operationId,
			kind: command.plan.kind,
			plan: command.plan,
			state: "PROVISIONED",
			winner: null,
		});
	}
	if (
		command.request.operationId !== current.operationId ||
		command.request.kind !== current.kind ||
		command.request.minimumWitnessVersion !== current.witnessVersion
	) {
		throw unavailable();
	}
	if (command.action === "resolve") {
		const evidence = command.resolutionEvidence.evidence;
		const selected =
			command.request.winner === "PENDING"
				? current.plan.pending
				: current.plan.barrier;
		if (
			evidence.rootVersion !== selected.rootVersion ||
			evidence.bindingDigest !== selected.bindingDigest
		) {
			throw unavailable();
		}
	}
	const applied = applyAdministrativeWitnessRequest({
		current,
		request: command.request,
	});
	if (!applied.changed) throw unavailable();
	return captureProvisionedAdministrativeWitnessState({
		...applied.nextState,
		authorizationDigest: commandDigest,
	});
}

export function applyVerifiedAdministrativeWitnessAdminCommand(options) {
	const input = captureExact(options, [
		"currentState",
		"currentHead",
		"capability",
	]);
	const verified = verifiedCommands.get(input.capability);
	if (!verified) throw unavailable();
	const { command, commandDigest } = verified;
	let current = null;
	let head = null;
	if (input.currentState !== null || input.currentHead !== null) {
		if (input.currentState === null || input.currentHead === null)
			throw unavailable();
		try {
			current = captureProvisionedAdministrativeWitnessState(
				input.currentState,
			);
			head = captureHead(input.currentHead);
		} catch {
			throw unavailable();
		}
		const derived = stateHead(current, head.ledgerDigest);
		if (!sameHead(derived, head) || !sameHead(head, command.expectedHead))
			throw unavailable();
	} else if (command.expectedHead !== null) {
		throw unavailable();
	}
	const state = nextStateFor(current, command, commandDigest);
	const stateJson = serializeAdministrativeWitnessState(state);
	const stateSha256 = sha256(Buffer.from(stateJson, "utf8"));
	const entry = Object.freeze({
		format: 2,
		authorityDomainId: command.authorityDomainId,
		objectId: command.objectId,
		witnessId: command.witnessId,
		adminKeyId: command.adminKeyId,
		observerKeyId: command.observerKeyId,
		witnessVersion: state.witnessVersion,
		operationId: state.operationId,
		action: command.action,
		nonce: command.nonce,
		commandDigest,
		previousLedgerDigest: head?.ledgerDigest ?? null,
		stateSha256,
		stateJson,
	});
	const ledgerDigest = sha256(administrativeWitnessLedgerEntryBytes(entry));
	const nextHead = stateHead(state, ledgerDigest);
	const receipt = Object.freeze({
		format: 2,
		authorityDomainId: command.authorityDomainId,
		objectId: command.objectId,
		witnessId: command.witnessId,
		adminKeyId: command.adminKeyId,
		observerKeyId: command.observerKeyId,
		action: command.action,
		nonce: command.nonce,
		commandDigest,
		head: nextHead,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	});
	return Object.freeze({
		state,
		head: nextHead,
		entry,
		receipt,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	});
}
