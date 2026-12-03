// Pure cryptographic prerequisite for the operational V2 generation genesis.
// A matching HMAC does not establish authority, containment, durability,
// recovery readiness, admission, acknowledgement or permission to send.
import { createHmac, timingSafeEqual } from "node:crypto";
import { types as utilTypes } from "node:util";
import { captureOperationalAuthorityHandoverClosed } from "./operational-authority-handover-closed-contract.mjs";

const unavailable = () =>
	new Error("operational authority generation genesis v2 unavailable");
const typedArrayLength = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array.prototype),
	"length",
).get;
const canonicalTopLevelFields = Object.freeze([
	"format",
	"protocol",
	"handoverId",
	"installationId",
	"storeId",
	"oldGenerationId",
	"newGenerationId",
	"oldEpochId",
	"newEpochId",
	"oldSessionId",
	"newSessionId",
	"oldRootVersion",
	"newRootVersion",
	"oldMainBindingDigest",
	"newMainBindingDigest",
	"oldDlqBindingDigest",
	"newDlqBindingDigest",
	"oldMainWitnessDigest",
	"newMainWitnessDigest",
	"oldDlqWitnessDigest",
	"newDlqWitnessDigest",
	"oldMainRootDigest",
	"newMainRootDigest",
	"oldDlqRootDigest",
	"newDlqRootDigest",
	"oldGenerationRecordSha256",
	"oldDlqHeadSha256",
]);
const tableFields = Object.freeze([
	"account",
	"region",
	"tableName",
	"tableId",
]);
const oldHeadFields = Object.freeze([
	"position",
	"version",
	"commitment",
	"snapshot",
]);
const newGenesisFieldsWithoutCommitment = Object.freeze([
	"position",
	"version",
	"snapshot",
]);

function capture(value) {
	try {
		return captureOperationalAuthorityHandoverClosed(value);
	} catch {
		throw unavailable();
	}
}

function keyCopy(integrityKey) {
	let copy;
	try {
		if (
			!utilTypes.isUint8Array(integrityKey) ||
			typedArrayLength.call(integrityKey) !== 32
		)
			throw unavailable();
		copy = Buffer.allocUnsafe(32);
		let offset = 0;
		for (const value of Uint8Array.prototype.values.call(integrityKey)) {
			if (offset >= copy.length) throw unavailable();
			copy[offset] = value;
			offset += 1;
		}
		if (offset !== copy.length) throw unavailable();
		return copy;
	} catch {
		copy?.fill(0);
		throw unavailable();
	}
}

export function operationalAuthorityGenerationGenesisV2MessageBytes(value) {
	const input = capture(value);
	const dlq = input.oldDlqHead;
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-generation-genesis/hmac-sha256/v2",
			...canonicalTopLevelFields.map((field) => input[field]),
			...tableFields.map((field) => input.table[field]),
			...oldHeadFields.map((field) => input.oldHead[field]),
			...newGenesisFieldsWithoutCommitment.map(
				(field) => input.newGenesis[field],
			),
			dlq.form,
			dlq.state,
			dlq.form === "USED" ? dlq.reservationId : null,
			dlq.form === "USED" ? dlq.operationKind : null,
		]),
		"utf8",
	);
}

export function deriveOperationalAuthorityGenerationGenesisV2(
	value,
	integrityKey,
) {
	const input = capture(value);
	const key = keyCopy(integrityKey);
	try {
		const commitment = createHmac("sha256", key)
			.update(operationalAuthorityGenerationGenesisV2MessageBytes(input))
			.digest("hex");
		return Object.freeze({
			position: input.newGenesis.position,
			version: input.newGenesis.version,
			commitment,
			snapshot: input.newGenesis.snapshot,
		});
	} catch {
		throw unavailable();
	} finally {
		key.fill(0);
	}
}

export function verifyOperationalAuthorityGenerationGenesisV2(
	value,
	integrityKey,
) {
	const input = capture(value);
	const derived = deriveOperationalAuthorityGenerationGenesisV2(
		input,
		integrityKey,
	);
	if (
		!timingSafeEqual(
			Buffer.from(derived.commitment, "hex"),
			Buffer.from(input.newGenesis.commitment, "hex"),
		)
	)
		throw unavailable();
	return Object.freeze({
		newGenesis: derived,
		newGenesisVerified: true,
		physicalTableBound: false,
		authorityCurrent: false,
		authorityHeadVerified: false,
		recoveryValidated: false,
		recoveryPermitted: false,
		activationPermitted: false,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		retryPermitted: false,
		send: false,
		productionReady: false,
	});
}
