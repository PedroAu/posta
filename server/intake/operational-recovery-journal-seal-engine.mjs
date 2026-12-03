// Closed, in-memory prerequisite for recovery journal staging. This module
// authenticates a canonical public manifest against a verified authority
// handover and a sealed four-key journal keyring. It grants no filesystem,
// database, network, AWS, activation, acknowledgement or send capability.
import { createHash, timingSafeEqual } from "node:crypto";
import { types as utilTypes } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import { assertOperationalAuthorityHandoverClosed } from "./operational-authority-handover-closed-contract.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	new Error("operational recovery journal seal unavailable");
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hash = /^[a-f0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const max = (1n << 64n) - 1n;
const manifestFields = Object.freeze([
	"version",
	"protocol",
	"handoverId",
	"installationId",
	"storeId",
	"oldGenerationId",
	"newGenerationId",
	"oldEpochId",
	"newEpochId",
	"oldPolicyVersion",
	"newPolicyVersion",
	"oldRootVersion",
	"newRootVersion",
	"handoverDigest",
	"handoverSignerDigest",
	"oldMainGenesis",
	"oldSpoolGenesis",
	"journalKeyringSha256",
]);
const headFields = Object.freeze([
	"position",
	"version",
	"commitment",
	"snapshot",
]);
const keyringFields = Object.freeze([
	"version",
	"protocol",
	"handoverId",
	"entries",
]);
const keyFields = Object.freeze([
	"purpose",
	"keyId",
	"generationId",
	"epochId",
	"material",
]);
const purposes = Object.freeze([
	"old-main-journal",
	"old-spool-journal",
	"new-main-journal",
	"new-spool-journal",
]);
const capabilities = new WeakMap();
const sessions = new WeakMap();
const typedArrayLength = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array.prototype),
	"length",
).get;

function capture(value, fields) {
	try {
		const captured = capturePlainData(value, fields);
		if (Object.keys(captured).length !== fields.length) throw unavailable();
		return captured;
	} catch {
		throw unavailable();
	}
}

function copyBytes(value, limit) {
	let copy;
	try {
		if (!utilTypes.isUint8Array(value)) throw unavailable();
		const length = typedArrayLength.call(value);
		if (!Number.isSafeInteger(length) || length < 1 || length > limit)
			throw unavailable();
		copy = Buffer.allocUnsafe(length);
		let offset = 0;
		for (const byte of Uint8Array.prototype.values.call(value)) {
			if (offset >= copy.length) throw unavailable();
			copy[offset] = byte;
			offset += 1;
		}
		if (offset !== copy.length) throw unavailable();
		return copy;
	} catch {
		copy?.fill(0);
		throw unavailable();
	}
}

function zeroBytes(value) {
	try {
		Uint8Array.prototype.fill.call(value, 0);
	} catch {}
}

function canonical(bytes, fields, maxDepth = 16) {
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes: bytes.length, maxDepth });
	} catch {
		throw unavailable();
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== fields.length ||
		fields.some((field) => !Object.hasOwn(value, field))
	)
		throw unavailable();
	const normalized = Object.fromEntries(
		fields.map((field) => [field, value[field]]),
	);
	if (!Buffer.from(`${JSON.stringify(normalized)}\n`).equals(bytes))
		throw unavailable();
	return normalized;
}

function captureHead(value) {
	const captured = capture(value, headFields);
	const head = Object.fromEntries(
		headFields.map((field) => [field, captured[field]]),
	);
	if (
		head.position !== "0" ||
		typeof head.version !== "string" ||
		!decimal.test(head.version) ||
		BigInt(head.version) > max ||
		!hash.test(head.commitment ?? "") ||
		!hash.test(head.snapshot ?? "")
	)
		throw unavailable();
	return Object.freeze({ ...head });
}

function parseManifest(bytes, verified) {
	const value = canonical(bytes, manifestFields);
	const handover = verified.payload;
	const oldMainGenesis = captureHead(value.oldMainGenesis);
	const oldSpoolGenesis = captureHead(value.oldSpoolGenesis);
	if (
		JSON.stringify(value.oldMainGenesis) !== JSON.stringify(oldMainGenesis) ||
		JSON.stringify(value.oldSpoolGenesis) !== JSON.stringify(oldSpoolGenesis) ||
		value.version !== 1 ||
		value.protocol !== "OPERATIONAL_RECOVERY_JOURNAL_SEAL_CLOSED_V1" ||
		value.handoverId !== handover.handoverId ||
		value.installationId !== handover.installationId ||
		value.storeId !== handover.storeId ||
		value.oldGenerationId !== handover.oldGenerationId ||
		value.newGenerationId !== handover.newGenerationId ||
		value.oldEpochId !== handover.oldEpochId ||
		value.newEpochId !== handover.newEpochId ||
		!id.test(value.oldPolicyVersion ?? "") ||
		!id.test(value.newPolicyVersion ?? "") ||
		value.oldRootVersion !== handover.oldRootVersion ||
		value.newRootVersion !== handover.newRootVersion ||
		value.handoverDigest !== verified.digest ||
		value.handoverSignerDigest !== verified.signerDigest ||
		!hash.test(value.journalKeyringSha256 ?? "")
	)
		throw unavailable();
	return Object.freeze({ ...value, oldMainGenesis, oldSpoolGenesis });
}

function sameBytes(left, right) {
	return left.length === right.length && timingSafeEqual(left, right);
}

function parseKeyring(bytes, manifest) {
	const value = canonical(bytes, keyringFields, 12);
	if (
		value.version !== 1 ||
		value.protocol !== "OPERATIONAL_RECOVERY_JOURNAL_KEYRING_CLOSED_V1" ||
		value.handoverId !== manifest.handoverId ||
		!Array.isArray(value.entries) ||
		value.entries.length !== purposes.length
	)
		throw unavailable();
	const materials = [];
	const entries = [];
	const keyIds = new Set();
	let complete = false;
	try {
		for (let index = 0; index < purposes.length; index += 1) {
			const candidate = value.entries[index];
			if (
				!candidate ||
				typeof candidate !== "object" ||
				Array.isArray(candidate) ||
				Object.keys(candidate).length !== keyFields.length ||
				keyFields.some((field) => !Object.hasOwn(candidate, field)) ||
				candidate.purpose !== purposes[index] ||
				!id.test(candidate.keyId ?? "") ||
				typeof candidate.material !== "string" ||
				!/^[A-Za-z0-9_-]{43}$/.test(candidate.material)
			)
				throw unavailable();
			if (keyIds.has(candidate.keyId)) throw unavailable();
			keyIds.add(candidate.keyId);
			const old = candidate.purpose.startsWith("old-");
			if (
				candidate.generationId !==
					(old ? manifest.oldGenerationId : manifest.newGenerationId) ||
				candidate.epochId !== (old ? manifest.oldEpochId : manifest.newEpochId)
			)
				throw unavailable();
			const normalized = Object.fromEntries(
				keyFields.map((field) => [field, candidate[field]]),
			);
			if (JSON.stringify(normalized) !== JSON.stringify(candidate))
				throw unavailable();
			const material = Buffer.from(candidate.material, "base64url");
			materials.push(material);
			candidate.material = "";
			if (
				material.length !== 32 ||
				material.toString("base64url") !== normalized.material ||
				materials.slice(0, -1).some((existing) => sameBytes(existing, material))
			)
				throw unavailable();
			entries.push(
				Object.freeze({
					purpose: normalized.purpose,
					keyId: normalized.keyId,
					generationId: normalized.generationId,
					epochId: normalized.epochId,
					material,
				}),
			);
		}
		complete = true;
		return Object.freeze(entries);
	} finally {
		if (!complete) for (const material of materials) zeroBytes(material);
	}
}

function buildSeal({ manifestBytes, keyringBytes, verifiedHandover }) {
	let manifestCopy;
	let keyringCopy;
	let keyring;
	let committed = false;
	try {
		const verified = assertOperationalAuthorityHandoverClosed(verifiedHandover);
		manifestCopy = copyBytes(manifestBytes, 65_536);
		keyringCopy = copyBytes(keyringBytes, 65_536);
		const manifest = parseManifest(manifestCopy, verified);
		if (
			createHash("sha256").update(keyringCopy).digest("hex") !==
			manifest.journalKeyringSha256
		)
			throw unavailable();
		keyring = parseKeyring(keyringCopy, manifest);
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, {
			used: false,
			manifest,
			keyring,
		});
		committed = true;
		return capability;
	} catch {
		throw unavailable();
	} finally {
		if (manifestCopy) zeroBytes(manifestCopy);
		if (keyringCopy) zeroBytes(keyringCopy);
		if (!committed && keyring)
			for (const entry of keyring) zeroBytes(entry.material);
	}
}

export function prepareOperationalRecoveryJournalSealFixture(config) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
	const captured = capture(config, [
		"manifestBytes",
		"keyringBytes",
		"verifiedHandover",
	]);
	return buildSeal(captured);
}

export function consumeOperationalRecoveryJournalSeal(capability) {
	const state = capabilities.get(capability);
	if (!state || state.used) throw unavailable();
	state.used = true;
	const session = Object.freeze(Object.create(null));
	sessions.set(session, {
		manifest: state.manifest,
		keyring: state.keyring,
		issued: new Set(),
		destroyed: false,
	});
	return session;
}

export function inspectOperationalRecoveryJournalSeal(session) {
	const state = sessions.get(session);
	if (!state || state.destroyed) throw unavailable();
	const read = (purpose) => {
		if (state.destroyed || sessions.get(session) !== state) throw unavailable();
		if (!purposes.includes(purpose)) throw unavailable();
		const matches = state.keyring.filter((entry) => entry.purpose === purpose);
		if (matches.length !== 1) throw unavailable();
		const issued = Buffer.from(matches[0].material);
		state.issued.add(issued);
		return issued;
	};
	return Object.freeze({
		identity: Object.freeze(
			Object.fromEntries(
				manifestFields
					.filter((field) => field !== "journalKeyringSha256")
					.map((field) => [field, state.manifest[field]]),
			),
		),
		oldGenesis: Object.freeze({
			main: state.manifest.oldMainGenesis,
			spool: state.manifest.oldSpoolGenesis,
		}),
		keyProvider: Object.freeze({ read }),
		physicalTableBound: false,
		authorityCurrent: false,
		authorityHeadVerified: false,
		recoveryValidated: false,
		recoveryPermitted: false,
		activationPermitted: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		retryPermitted: false,
		send: false,
		productionReady: false,
	});
}

export function destroyOperationalRecoveryJournalSeal(session) {
	const state = sessions.get(session);
	if (!state || state.destroyed) throw unavailable();
	state.destroyed = true;
	try {
		for (const entry of state.keyring) zeroBytes(entry.material);
		for (const issued of state.issued) zeroBytes(issued);
	} finally {
		state.issued.clear();
		sessions.delete(session);
	}
}
