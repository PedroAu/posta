// Closed, dual-MAC recovery link for the operational V2 handover. The link
// binds the preserved pre-replay main/spool journals, their genesis values,
// the replay handoff hashes and both new genesis values. It never opens a
// path, mutates SQLite, contacts AWS or grants activation, ACK or send power.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { types as utilTypes } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import {
	assertFreshnessJournalIntegrityKey,
	closeFreshnessJournalVerifier,
	inspectFreshnessJournal,
} from "./freshness-journal-verifier.mjs";
import { assertOperationalAuthorityHandoverClosed } from "./operational-authority-handover-closed-contract.mjs";
import { inspectOperationalRecoveryReplayHandoff } from "./operational-recovery-handoff-loader-engine.mjs";
import {
	destroyOperationalRecoveryJournalSeal,
	inspectOperationalRecoveryJournalSeal,
} from "./operational-recovery-journal-seal-engine.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	new Error("operational recovery signed link unavailable");
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hash = /^[a-f0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const max = (1n << 64n) - 1n;
const configFields = Object.freeze([
	"verifiedHandover",
	"journalSealSession",
	"replayHandoffSession",
	"historicalMainVerifier",
	"historicalSpoolVerifier",
	"newSpoolGenesis",
]);
const verifyFields = Object.freeze([
	"linkBytes",
	"verifiedHandover",
	"journalSealSession",
	"replayHandoffSession",
]);
const headFields = Object.freeze([
	"position",
	"version",
	"commitment",
	"snapshot",
]);
const identityFields = Object.freeze([
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
	"resourceKind",
	"orderedSpool",
]);
const statementFields = Object.freeze([
	"version",
	"protocol",
	"handoverId",
	"installationId",
	"mainStoreId",
	"spoolStoreId",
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
	"replayHandoffSha256",
	"inventoryManifestSha256",
	"historicalMainSha256",
	"historicalSpoolSha256",
	"dirtySha256",
	"replayReportSha256",
	"replayedMainSha256",
	"replayedSpoolSha256",
	"oldMainGenesis",
	"oldSpoolGenesis",
	"oldMainHead",
	"oldSpoolHead",
	"newMainGenesis",
	"newSpoolGenesis",
]);
const linkFields = Object.freeze([
	...statementFields,
	"mainSignature",
	"spoolSignature",
]);
const gates = Object.freeze({
	physicalTableBound: false,
	authorityCurrent: false,
	authorityHeadVerified: false,
	recoveryValidated: false,
	recoveryPermitted: false,
	activationPermitted: false,
	clean: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	retryPermitted: false,
	send: false,
	productionReady: false,
});
const capabilities = new WeakMap();
const sessions = new WeakMap();
const consumedReplaySessions = new WeakSet();
const typedArrayLength = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array.prototype),
	"length",
).get;

function capture(value, fields) {
	try {
		const result = capturePlainData(value, fields);
		if (Object.keys(result).length !== fields.length) throw unavailable();
		return result;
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
		if (copy) Uint8Array.prototype.fill.call(copy, 0);
		throw unavailable();
	}
}

function zero(value) {
	try {
		Uint8Array.prototype.fill.call(value, 0);
	} catch {}
}

function head(value, exact = true) {
	let result;
	try {
		result = exact ? capture(value, headFields) : capturePlainData(value);
		if (headFields.some((field) => !Object.hasOwn(result, field)))
			throw unavailable();
	} catch {
		throw unavailable();
	}
	const normalized = Object.freeze(
		Object.fromEntries(headFields.map((field) => [field, result[field]])),
	);
	if (
		!decimal.test(normalized.position ?? "") ||
		!decimal.test(normalized.version ?? "") ||
		BigInt(normalized.position) > max ||
		BigInt(normalized.version) > max ||
		!hash.test(normalized.commitment ?? "") ||
		!hash.test(normalized.snapshot ?? "")
	)
		throw unavailable();
	return normalized;
}

function sameHead(left, right) {
	return headFields.every((field) => left[field] === right[field]);
}

function identity(value) {
	const result = capture(value, identityFields);
	const normalized = Object.freeze(
		Object.fromEntries(identityFields.map((field) => [field, result[field]])),
	);
	if (
		![
			"installationId",
			"storeId",
			"generationId",
			"epochId",
			"policyVersion",
		].every((field) => id.test(normalized[field] ?? "")) ||
		!["main", "spool"].includes(normalized.resourceKind) ||
		typeof normalized.orderedSpool !== "boolean" ||
		(normalized.orderedSpool && normalized.resourceKind !== "spool")
	)
		throw unavailable();
	return normalized;
}

function statementBytes(statement, purpose) {
	if (!["main", "spool"].includes(purpose)) throw unavailable();
	return Buffer.from(
		JSON.stringify([
			`posta/operational-recovery-signed-link/${purpose}/hmac-sha256/v1`,
			...statementFields.flatMap((field) => {
				const value = statement[field];
				return headFields.every((headField) =>
					Object.hasOwn(value ?? {}, headField),
				)
					? headFields.map((headField) => value[headField])
					: [value];
			}),
		]),
		"utf8",
	);
}

function canonicalLink(bytes) {
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes: bytes.length, maxDepth: 16 });
	} catch {
		throw unavailable();
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== linkFields.length ||
		linkFields.some((field) => !Object.hasOwn(value, field))
	)
		throw unavailable();
	const normalized = Object.fromEntries(
		linkFields.map((field) => [field, value[field]]),
	);
	for (const field of [
		"oldMainGenesis",
		"oldSpoolGenesis",
		"oldMainHead",
		"oldSpoolHead",
		"newMainGenesis",
		"newSpoolGenesis",
	]) {
		const normalizedHead = head(normalized[field]);
		if (JSON.stringify(normalizedHead) !== JSON.stringify(normalized[field]))
			throw unavailable();
		normalized[field] = normalizedHead;
	}
	if (!Buffer.from(`${JSON.stringify(normalized)}\n`).equals(bytes))
		throw unavailable();
	if (
		normalized.version !== 1 ||
		normalized.protocol !== "OPERATIONAL_RECOVERY_SIGNED_LINK_CLOSED_V1" ||
		![
			"handoverId",
			"installationId",
			"mainStoreId",
			"spoolStoreId",
			"oldGenerationId",
			"newGenerationId",
			"oldEpochId",
			"newEpochId",
			"oldPolicyVersion",
			"newPolicyVersion",
			"oldRootVersion",
			"newRootVersion",
		].every((field) => id.test(normalized[field] ?? "")) ||
		statementFields
			.filter((field) => field.endsWith("Sha256") || field.endsWith("Digest"))
			.some((field) => !hash.test(normalized[field] ?? "")) ||
		!hash.test(normalized.mainSignature ?? "") ||
		!hash.test(normalized.spoolSignature ?? "") ||
		normalized.newMainGenesis.position !== "0" ||
		normalized.newSpoolGenesis.position !== "0"
	)
		throw unavailable();
	return Object.freeze(normalized);
}

function validateExternalBindings(link, verified, sealed, replay) {
	const handover = verified.payload;
	const expected = {
		handoverId: handover.handoverId,
		installationId: handover.installationId,
		mainStoreId: handover.storeId,
		oldGenerationId: handover.oldGenerationId,
		newGenerationId: handover.newGenerationId,
		oldEpochId: handover.oldEpochId,
		newEpochId: handover.newEpochId,
		oldPolicyVersion: sealed.identity.oldPolicyVersion,
		newPolicyVersion: sealed.identity.newPolicyVersion,
		oldRootVersion: handover.oldRootVersion,
		newRootVersion: handover.newRootVersion,
		handoverDigest: verified.digest,
		handoverSignerDigest: verified.signerDigest,
		replayHandoffSha256: replay.handoffSha256,
		inventoryManifestSha256: replay.inventoryManifestSha256,
		historicalMainSha256: replay.sourceMainSha256,
		historicalSpoolSha256: replay.sourceSpoolSha256,
		dirtySha256: replay.dirtySha256,
		replayReportSha256: replay.replayReportSha256,
		replayedMainSha256: replay.replayedMainSha256,
		replayedSpoolSha256: replay.replayedSpoolSha256,
	};
	if (
		Object.entries(expected).some(([field, value]) => link[field] !== value) ||
		!sameHead(link.oldMainGenesis, sealed.oldGenesis.main) ||
		!sameHead(link.oldSpoolGenesis, sealed.oldGenesis.spool) ||
		!sameHead(link.oldMainHead, handover.oldHead) ||
		!sameHead(link.newMainGenesis, handover.newGenesis) ||
		BigInt(link.oldSpoolHead.version) >= max ||
		BigInt(link.newSpoolGenesis.version) !==
			BigInt(link.oldSpoolHead.version) + 1n ||
		replay.installationId !== handover.installationId ||
		replay.storeId !== handover.storeId ||
		replay.generationId !== handover.oldGenerationId ||
		replay.epochId !== handover.oldEpochId ||
		replay.policyVersion !== sealed.identity.oldPolicyVersion
	)
		throw unavailable();
}

function readSigningKeys(sealed, includeHistorical = false) {
	const keys = Object.create(null);
	try {
		for (const [name, purpose] of [
			...(includeHistorical
				? [
						["oldMain", "old-main-journal"],
						["oldSpool", "old-spool-journal"],
					]
				: []),
			["main", "new-main-journal"],
			["spool", "new-spool-journal"],
		]) {
			keys[name] = copyBytes(sealed.keyProvider.read(purpose), 32);
			if (keys[name].length !== 32) throw unavailable();
		}
		return Object.freeze(keys);
	} catch {
		for (const key of Object.values(keys)) zero(key);
		throw unavailable();
	}
}

function assertVerifierKey(capability, key) {
	const candidate = new Uint8Array(key);
	try {
		if (assertFreshnessJournalIntegrityKey(capability, candidate) !== true)
			throw unavailable();
	} catch {
		throw unavailable();
	} finally {
		zero(candidate);
	}
}

function signature(statement, purpose, key) {
	return createHmac("sha256", key)
		.update(statementBytes(statement, purpose))
		.digest("hex");
}

function emitCapability(linkBytes, journalChainsVerifiedLocallyAtSigning) {
	const parsed = canonicalLink(linkBytes);
	const capability = Object.freeze(Object.create(null));
	capabilities.set(capability, {
		used: false,
		linkBytes: Buffer.from(linkBytes),
		parsed,
		journalChainsVerifiedLocallyAtSigning,
	});
	return capability;
}

function markReplaySession(session) {
	if (
		!session ||
		(typeof session !== "object" && typeof session !== "function") ||
		consumedReplaySessions.has(session)
	)
		throw unavailable();
	consumedReplaySessions.add(session);
}

function closeVerifier(value) {
	try {
		closeFreshnessJournalVerifier(value);
	} catch {}
}

export async function prepareOperationalRecoverySignedLink(input) {
	const config = capture(input, configFields);
	markReplaySession(config.replayHandoffSession);
	let sealed;
	let keys;
	try {
		const verified = assertOperationalAuthorityHandoverClosed(
			config.verifiedHandover,
		);
		sealed = inspectOperationalRecoveryJournalSeal(config.journalSealSession);
		const replay = inspectOperationalRecoveryReplayHandoff(
			config.replayHandoffSession,
		);
		const [mainObservation, spoolObservation] = await Promise.all([
			Promise.resolve(inspectFreshnessJournal(config.historicalMainVerifier)),
			Promise.resolve(inspectFreshnessJournal(config.historicalSpoolVerifier)),
		]);
		const mainIdentity = identity(mainObservation.identity);
		const spoolIdentity = identity(spoolObservation.identity);
		keys = readSigningKeys(sealed, true);
		assertVerifierKey(config.historicalMainVerifier, keys.oldMain);
		assertVerifierKey(config.historicalSpoolVerifier, keys.oldSpool);
		const handover = verified.payload;
		if (
			mainIdentity.installationId !== handover.installationId ||
			mainIdentity.storeId !== handover.storeId ||
			mainIdentity.generationId !== handover.oldGenerationId ||
			mainIdentity.epochId !== handover.oldEpochId ||
			mainIdentity.policyVersion !== sealed.identity.oldPolicyVersion ||
			mainIdentity.resourceKind !== "main" ||
			mainIdentity.orderedSpool !== false ||
			spoolIdentity.installationId !== handover.installationId ||
			spoolIdentity.generationId !== handover.oldGenerationId ||
			spoolIdentity.epochId !== handover.oldEpochId ||
			spoolIdentity.policyVersion !== sealed.identity.oldPolicyVersion ||
			spoolIdentity.resourceKind !== "spool" ||
			spoolIdentity.orderedSpool !== true
		)
			throw unavailable();
		const oldMainHead = head(mainObservation, false);
		const oldSpoolHead = head(spoolObservation, false);
		if (!sameHead(oldMainHead, handover.oldHead)) throw unavailable();
		const newSpoolGenesis = head(config.newSpoolGenesis);
		const statement = Object.freeze({
			version: 1,
			protocol: "OPERATIONAL_RECOVERY_SIGNED_LINK_CLOSED_V1",
			handoverId: handover.handoverId,
			installationId: handover.installationId,
			mainStoreId: handover.storeId,
			spoolStoreId: spoolIdentity.storeId,
			oldGenerationId: handover.oldGenerationId,
			newGenerationId: handover.newGenerationId,
			oldEpochId: handover.oldEpochId,
			newEpochId: handover.newEpochId,
			oldPolicyVersion: sealed.identity.oldPolicyVersion,
			newPolicyVersion: sealed.identity.newPolicyVersion,
			oldRootVersion: handover.oldRootVersion,
			newRootVersion: handover.newRootVersion,
			handoverDigest: verified.digest,
			handoverSignerDigest: verified.signerDigest,
			replayHandoffSha256: replay.handoffSha256,
			inventoryManifestSha256: replay.inventoryManifestSha256,
			historicalMainSha256: replay.sourceMainSha256,
			historicalSpoolSha256: replay.sourceSpoolSha256,
			dirtySha256: replay.dirtySha256,
			replayReportSha256: replay.replayReportSha256,
			replayedMainSha256: replay.replayedMainSha256,
			replayedSpoolSha256: replay.replayedSpoolSha256,
			oldMainGenesis: sealed.oldGenesis.main,
			oldSpoolGenesis: sealed.oldGenesis.spool,
			oldMainHead,
			oldSpoolHead,
			newMainGenesis: handover.newGenesis,
			newSpoolGenesis,
		});
		validateExternalBindings(statement, verified, sealed, replay);
		const link = Object.freeze({
			...statement,
			mainSignature: signature(statement, "main", keys.main),
			spoolSignature: signature(statement, "spool", keys.spool),
		});
		return emitCapability(
			Buffer.from(`${JSON.stringify(link)}\n`, "utf8"),
			true,
		);
	} catch {
		throw unavailable();
	} finally {
		closeVerifier(config.historicalMainVerifier);
		closeVerifier(config.historicalSpoolVerifier);
		if (keys) for (const key of Object.values(keys)) zero(key);
		try {
			destroyOperationalRecoveryJournalSeal(config.journalSealSession);
		} catch {}
	}
}

export function verifyOperationalRecoverySignedLink(input) {
	const config = capture(input, verifyFields);
	markReplaySession(config.replayHandoffSession);
	let bytes;
	let keys;
	try {
		const verified = assertOperationalAuthorityHandoverClosed(
			config.verifiedHandover,
		);
		const sealed = inspectOperationalRecoveryJournalSeal(
			config.journalSealSession,
		);
		const replay = inspectOperationalRecoveryReplayHandoff(
			config.replayHandoffSession,
		);
		bytes = copyBytes(config.linkBytes, 65_536);
		const link = canonicalLink(bytes);
		validateExternalBindings(link, verified, sealed, replay);
		keys = readSigningKeys(sealed);
		const statement = Object.freeze(
			Object.fromEntries(statementFields.map((field) => [field, link[field]])),
		);
		for (const [purpose, expected, key] of [
			["main", link.mainSignature, keys.main],
			["spool", link.spoolSignature, keys.spool],
		]) {
			const actual = Buffer.from(signature(statement, purpose, key), "hex");
			const wanted = Buffer.from(expected, "hex");
			if (wanted.length !== actual.length || !timingSafeEqual(wanted, actual))
				throw unavailable();
		}
		return emitCapability(bytes, false);
	} catch {
		throw unavailable();
	} finally {
		if (bytes) zero(bytes);
		if (keys) for (const key of Object.values(keys)) zero(key);
		try {
			destroyOperationalRecoveryJournalSeal(config.journalSealSession);
		} catch {}
	}
}

export function claimOperationalRecoverySignedLink(capability) {
	const state = capabilities.get(capability);
	if (!state || state.used) throw unavailable();
	state.used = true;
	const session = Object.freeze(Object.create(null));
	sessions.set(session, state);
	return session;
}

export function inspectOperationalRecoverySignedLink(session) {
	const state = sessions.get(session);
	if (!state) throw unavailable();
	return Object.freeze({
		protocol: state.parsed.protocol,
		linkSha256: createHash("sha256").update(state.linkBytes).digest("hex"),
		linkBytes: Buffer.from(state.linkBytes),
		statement: Object.freeze(
			Object.fromEntries(
				statementFields.map((field) => [field, state.parsed[field]]),
			),
		),
		signaturesVerified: true,
		journalChainsVerifiedLocallyAtSigning:
			state.journalChainsVerifiedLocallyAtSigning,
		signedArtifactHashesBound: true,
		historicalArtifactBindingVerified: false,
		preReplayCopyIdentityVerified: false,
		...gates,
	});
}
