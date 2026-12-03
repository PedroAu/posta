// Signed, closed-only statement for an atomic main/DLQ authority handover.
// Verification authenticates the statement but does not prove host fencing,
// local journal durability, table freshness or permission to activate work.
import { createHash, KeyObject, timingSafeEqual, verify } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";

const unavailable = () =>
	new Error("operational authority handover closed unavailable");
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hash = /^[0-9a-f]{64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const uuid =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const max = (1n << 64n) - 1n;
const verifiedStatements = new WeakSet();
const payloadFields = Object.freeze([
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
	"newGenerationRecordSha256",
	"table",
	"oldHead",
	"newGenesis",
	"oldDlqHead",
	"oldDlqHeadSha256",
]);
const tableFields = Object.freeze([
	"account",
	"region",
	"tableName",
	"tableId",
]);
const headFields = Object.freeze([
	"position",
	"version",
	"commitment",
	"snapshot",
]);
const dlqHeadInitialFields = Object.freeze(["form", "state"]);
const dlqHeadUsedFields = Object.freeze([
	"form",
	"state",
	"reservationId",
	"operationKind",
]);

function capture(value, fields) {
	try {
		const result = capturePlainData(value, fields);
		if (Object.keys(result).length !== fields.length) throw unavailable();
		return result;
	} catch {
		throw unavailable();
	}
}

function number(value) {
	return (
		typeof value === "string" && decimal.test(value) && BigInt(value) <= max
	);
}

function captureTable(value) {
	const table = capture(value, tableFields);
	if (
		!/^[0-9]{12}$/.test(table.account ?? "") ||
		!/^[a-z]{2}(?:-gov)?-[a-z]+-[1-9][0-9]?$/.test(table.region ?? "") ||
		!/^[A-Za-z0-9_.-]{3,255}$/.test(table.tableName ?? "") ||
		!uuid.test(table.tableId ?? "")
	)
		throw unavailable();
	return Object.freeze({ ...table });
}

function captureHead(value) {
	const head = capture(value, headFields);
	if (
		!number(head.position) ||
		!number(head.version) ||
		!hash.test(head.commitment ?? "") ||
		!hash.test(head.snapshot ?? "")
	)
		throw unavailable();
	return Object.freeze({ ...head });
}

function captureDlqHead(value) {
	let head;
	try {
		head = capturePlainData(value, dlqHeadUsedFields);
	} catch {
		throw unavailable();
	}
	const form = head.form;
	const fields = form === "INITIAL" ? dlqHeadInitialFields : dlqHeadUsedFields;
	if (
		Object.keys(head).length !== fields.length ||
		fields.some((field) => !Object.hasOwn(head, field)) ||
		head.state !== "READY" ||
		(form !== "INITIAL" &&
			(form !== "USED" ||
				!uuid.test(head.reservationId ?? "") ||
				!["read", "recovery", "send"].includes(head.operationKind)))
	)
		throw unavailable();
	return Object.freeze({ ...head });
}

function generationRecordBytes(input, next) {
	const head = next ? input.newGenesis : input.oldHead;
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-generation/v2",
			input.installationId,
			input.storeId,
			next ? input.newGenerationId : input.oldGenerationId,
			next ? input.newEpochId : input.oldEpochId,
			next ? input.newSessionId : input.oldSessionId,
			next ? input.newRootVersion : input.oldRootVersion,
			next ? input.newMainBindingDigest : input.oldMainBindingDigest,
			next ? input.newDlqBindingDigest : input.oldDlqBindingDigest,
			next ? input.newMainWitnessDigest : input.oldMainWitnessDigest,
			next ? input.newDlqWitnessDigest : input.oldDlqWitnessDigest,
			next ? input.newMainRootDigest : input.oldMainRootDigest,
			next ? input.newDlqRootDigest : input.oldDlqRootDigest,
			head.position,
			head.version,
			head.commitment,
			head.snapshot,
		]),
		"utf8",
	);
}

function dlqHeadBytes(input) {
	const head = input.oldDlqHead;
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-dlq-head/v2",
			input.installationId,
			head.form,
			head.state,
			...(head.form === "USED" ? [head.reservationId, head.operationKind] : []),
		]),
		"utf8",
	);
}

export function captureOperationalAuthorityHandoverClosed(value) {
	const input = capture(value, payloadFields);
	const oldHead = captureHead(input.oldHead);
	const newGenesis = captureHead(input.newGenesis);
	const oldDlqHead = captureDlqHead(input.oldDlqHead);
	const identityFields = [
		"installationId",
		"storeId",
		"oldGenerationId",
		"newGenerationId",
		"oldEpochId",
		"newEpochId",
	];
	const digestFields = payloadFields.filter((field) =>
		field.endsWith("Digest"),
	);
	if (
		input.format !== 1 ||
		input.protocol !== "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2" ||
		!uuid.test(input.handoverId ?? "") ||
		identityFields.some((field) => !id.test(input[field] ?? "")) ||
		!uuid.test(input.oldSessionId ?? "") ||
		!uuid.test(input.newSessionId ?? "") ||
		!number(input.oldRootVersion) ||
		!number(input.newRootVersion) ||
		BigInt(input.oldRootVersion) >= max ||
		BigInt(input.newRootVersion) !== BigInt(input.oldRootVersion) + 1n ||
		input.oldGenerationId === input.newGenerationId ||
		input.oldEpochId === input.newEpochId ||
		input.oldSessionId === input.newSessionId ||
		digestFields.some((field) => !hash.test(input[field] ?? "")) ||
		BigInt(oldHead.version) >= max ||
		BigInt(newGenesis.version) !== BigInt(oldHead.version) + 1n ||
		newGenesis.position !== "0"
	)
		throw unavailable();
	const result = Object.freeze({
		...input,
		table: captureTable(input.table),
		oldHead,
		newGenesis,
		oldDlqHead,
	});
	if (
		createHash("sha256")
			.update(generationRecordBytes(result, false))
			.digest("hex") !== result.oldGenerationRecordSha256 ||
		createHash("sha256")
			.update(generationRecordBytes(result, true))
			.digest("hex") !== result.newGenerationRecordSha256 ||
		createHash("sha256").update(dlqHeadBytes(result)).digest("hex") !==
			result.oldDlqHeadSha256
	)
		throw unavailable();
	return result;
}

export function operationalAuthorityGenerationRecordBytes(value, next) {
	if (typeof next !== "boolean") throw unavailable();
	return generationRecordBytes(
		captureOperationalAuthorityHandoverClosed(value),
		next,
	);
}

export function operationalAuthorityDlqHeadBytes(value) {
	return dlqHeadBytes(captureOperationalAuthorityHandoverClosed(value));
}

export function operationalAuthorityHandoverClosedSigningBytes(value) {
	const input = captureOperationalAuthorityHandoverClosed(value);
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-handover-closed/v2",
			...payloadFields
				.filter(
					(field) =>
						!["table", "oldHead", "newGenesis", "oldDlqHead"].includes(field),
				)
				.map((field) => input[field]),
			...tableFields.map((field) => input.table[field]),
			...headFields.map((field) => input.oldHead[field]),
			...headFields.map((field) => input.newGenesis[field]),
			...(input.oldDlqHead.form === "INITIAL"
				? dlqHeadInitialFields
				: dlqHeadUsedFields
			).map((field) => input.oldDlqHead[field]),
		]),
		"utf8",
	);
}

export function verifyOperationalAuthorityHandoverClosed({
	envelope,
	publicKey,
	expectedDigest,
}) {
	const captured = capture(envelope, ["payload", "signature"]);
	if (
		!(publicKey instanceof KeyObject) ||
		publicKey.type !== "public" ||
		publicKey.asymmetricKeyType !== "ed25519" ||
		!hash.test(expectedDigest ?? "") ||
		typeof captured.signature !== "string" ||
		!/^[A-Za-z0-9_-]{86}$/.test(captured.signature)
	)
		throw unavailable();
	const payload = captureOperationalAuthorityHandoverClosed(captured.payload);
	const bytes = operationalAuthorityHandoverClosedSigningBytes(payload);
	const digest = createHash("sha256").update(bytes).digest();
	const signature = Buffer.from(captured.signature, "base64url");
	if (
		signature.length !== 64 ||
		signature.toString("base64url") !== captured.signature ||
		!timingSafeEqual(digest, Buffer.from(expectedDigest, "hex")) ||
		!verify(null, bytes, publicKey, signature)
	)
		throw unavailable();
	const result = Object.freeze({
		payload,
		digest: expectedDigest,
		signature: captured.signature,
		signerDigest: createHash("sha256")
			.update(publicKey.export({ type: "spki", format: "der" }))
			.digest("hex"),
		physicalTableBound: false,
		authorityCurrent: false,
		authorityHeadVerified: false,
		recoveryValidated: false,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		retryPermitted: false,
		send: false,
		productionReady: false,
	});
	verifiedStatements.add(result);
	return result;
}

export function assertOperationalAuthorityHandoverClosed(value) {
	if (!verifiedStatements.has(value)) throw unavailable();
	return value;
}
