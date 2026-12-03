// Test-only cryptographic fixture for exploring a future main/spool genesis
// protocol. Plain inputs cannot prove staging provenance. This module opens no
// path, mutates no database and grants no authority, recovery, ACK or send.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { types as utilTypes } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import { verifyOperationalAuthorityGenerationGenesisV2 } from "./operational-authority-generation-genesis-v2.mjs";
import { assertOperationalAuthorityHandoverClosed } from "./operational-authority-handover-closed-contract.mjs";

const unavailable = () =>
	new Error("operational recovery generation genesis v2 unavailable");
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hash = /^[a-f0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const max = (1n << 64n) - 1n;
const topFields = Object.freeze([
	"verifiedHandover",
	"journalIdentity",
	"stagingProof",
	"oldSpoolHead",
	"stagedMainSnapshot",
	"stagedSpoolSnapshot",
	"newMainIntegrityKey",
	"newSpoolIntegrityKey",
]);
const journalFields = Object.freeze([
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
	"oldMainGenesis",
	"oldSpoolGenesis",
]);
const stagingFields = Object.freeze([
	"protocol",
	"stagingId",
	"archiveId",
	"workspaceId",
	"archiveHandoffSha256",
	"replayFinalizedSha256",
	"linkSha256",
	"manifestSha256",
	"sealedSha256",
	"historicalArtifactBindingVerified",
	"preReplayCopyIdentityVerified",
	"stagedCopyBound",
	"physicalTableBound",
	"authorityCurrent",
	"authorityHeadVerified",
	"recoveryValidated",
	"recoveryPermitted",
	"activationPermitted",
	"clean",
	"admission",
	"ack",
	"deletePermitted",
	"retryPermitted",
	"send",
	"production",
	"productionReady",
]);
const headFields = Object.freeze([
	"position",
	"version",
	"commitment",
	"snapshot",
]);
const falseGates = Object.freeze({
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
	production: false,
	productionReady: false,
});
const capabilities = new WeakMap();
const sessions = new WeakMap();
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayBuffer = Object.getOwnPropertyDescriptor(
	typedArrayPrototype,
	"buffer",
).get;
const typedArrayByteOffset = Object.getOwnPropertyDescriptor(
	typedArrayPrototype,
	"byteOffset",
).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(
	typedArrayPrototype,
	"length",
).get;
const arrayBufferByteLength = Object.getOwnPropertyDescriptor(
	ArrayBuffer.prototype,
	"byteLength",
).get;
const fillBytes = Uint8Array.prototype.fill;

function capture(value, fields) {
	try {
		const result = capturePlainData(value, fields);
		if (Object.keys(result).length !== fields.length) throw unavailable();
		return result;
	} catch {
		throw unavailable();
	}
}

function copyExactKey(value) {
	let copy;
	try {
		if (
			!utilTypes.isUint8Array(value) ||
			Object.getPrototypeOf(value) !== Uint8Array.prototype ||
			typedArrayLength.call(value) !== 32 ||
			typedArrayByteOffset.call(value) !== 0
		)
			throw unavailable();
		const buffer = typedArrayBuffer.call(value);
		if (
			Object.getPrototypeOf(buffer) !== ArrayBuffer.prototype ||
			arrayBufferByteLength.call(buffer) !== 32
		)
			throw unavailable();
		copy = Buffer.allocUnsafe(32);
		let offset = 0;
		for (const byte of Uint8Array.prototype.values.call(value)) {
			if (offset >= copy.length) throw unavailable();
			copy[offset++] = byte;
		}
		if (offset !== copy.length) throw unavailable();
		return copy;
	} catch {
		if (copy) fillBytes.call(copy, 0);
		throw unavailable();
	}
}

function normalizeHead(value) {
	const head = capture(value, headFields);
	if (
		!decimal.test(head.position ?? "") ||
		!decimal.test(head.version ?? "") ||
		BigInt(head.position) > max ||
		BigInt(head.version) > max ||
		!hash.test(head.commitment ?? "") ||
		!hash.test(head.snapshot ?? "")
	)
		throw unavailable();
	return Object.freeze(
		Object.fromEntries(headFields.map((field) => [field, head[field]])),
	);
}

function normalizeJournal(value, handover) {
	const journal = capture(value, journalFields);
	const oldMainGenesis = normalizeHead(journal.oldMainGenesis);
	const oldSpoolGenesis = normalizeHead(journal.oldSpoolGenesis);
	if (
		journal.version !== 2 ||
		journal.protocol !== "OPERATIONAL_RECOVERY_JOURNAL_SEAL_CLOSED_V2" ||
		journal.handoverId !== handover.payload.handoverId ||
		journal.installationId !== handover.payload.installationId ||
		journal.mainStoreId !== handover.payload.storeId ||
		journal.oldGenerationId !== handover.payload.oldGenerationId ||
		journal.newGenerationId !== handover.payload.newGenerationId ||
		journal.oldEpochId !== handover.payload.oldEpochId ||
		journal.newEpochId !== handover.payload.newEpochId ||
		journal.oldRootVersion !== handover.payload.oldRootVersion ||
		journal.newRootVersion !== handover.payload.newRootVersion ||
		journal.handoverDigest !== handover.digest ||
		journal.handoverSignerDigest !== handover.signerDigest ||
		![
			journal.spoolStoreId,
			journal.oldPolicyVersion,
			journal.newPolicyVersion,
		].every((value) => typeof value === "string" && id.test(value)) ||
		journal.spoolStoreId === journal.mainStoreId
	)
		throw unavailable();
	return Object.freeze({ ...journal, oldMainGenesis, oldSpoolGenesis });
}

function normalizeStaging(value) {
	const staging = capture(value, stagingFields);
	if (
		staging.protocol !== "OPERATIONAL_RECOVERY_STAGING_CLOSED_V2" ||
		!/^staging-v2-[A-Za-z0-9_-]{6,64}$/.test(staging.stagingId ?? "") ||
		!/^archive-[A-Za-z0-9_-]{6,64}$/.test(staging.archiveId ?? "") ||
		!/^recovery-v2-[A-Za-z0-9_-]{6,64}$/.test(staging.workspaceId ?? "") ||
		![
			"archiveHandoffSha256",
			"replayFinalizedSha256",
			"linkSha256",
			"manifestSha256",
			"sealedSha256",
		].every((field) => hash.test(staging[field] ?? "")) ||
		staging.historicalArtifactBindingVerified !== true ||
		staging.preReplayCopyIdentityVerified !== true ||
		staging.stagedCopyBound !== true ||
		Object.keys(falseGates).some((field) => staging[field] !== false)
	)
		throw unavailable();
	return Object.freeze({ ...staging });
}

function spoolMessageBytes({ handover, journal, staging, oldHead, genesis }) {
	return Buffer.from(
		JSON.stringify([
			"posta/operational-recovery-generation-genesis/spool/hmac-sha256/v2",
			staging.stagingId,
			staging.archiveId,
			staging.workspaceId,
			staging.archiveHandoffSha256,
			staging.replayFinalizedSha256,
			staging.linkSha256,
			staging.manifestSha256,
			staging.sealedSha256,
			handover.payload.handoverId,
			handover.digest,
			handover.signerDigest,
			journal.installationId,
			journal.spoolStoreId,
			journal.oldGenerationId,
			journal.newGenerationId,
			journal.oldEpochId,
			journal.newEpochId,
			journal.oldPolicyVersion,
			journal.newPolicyVersion,
			journal.oldRootVersion,
			journal.newRootVersion,
			oldHead.position,
			oldHead.version,
			oldHead.commitment,
			oldHead.snapshot,
			genesis.position,
			genesis.version,
			genesis.snapshot,
		]),
		"utf8",
	);
}

function publicResult(state) {
	return Object.freeze({
		protocol: "OPERATIONAL_RECOVERY_GENERATION_GENESIS_FIXTURE_V2",
		bindingSha256: state.bindingSha256,
		mainGenesisVerified: true,
		spoolGenesisDerived: true,
		stagingPackageBound: false,
		...falseGates,
	});
}

function assertFixtureEnvironment() {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
}

export function prepareOperationalRecoveryGenerationGenesisV2Fixture(input) {
	let mainKey;
	let spoolKey;
	try {
		assertFixtureEnvironment();
		const config = capture(input, topFields);
		const handover = assertOperationalAuthorityHandoverClosed(
			config.verifiedHandover,
		);
		const journal = normalizeJournal(config.journalIdentity, handover);
		const staging = normalizeStaging(config.stagingProof);
		const oldSpoolHead = normalizeHead(config.oldSpoolHead);
		if (
			!hash.test(config.stagedMainSnapshot ?? "") ||
			!hash.test(config.stagedSpoolSnapshot ?? "") ||
			config.stagedMainSnapshot !== handover.payload.newGenesis.snapshot
		)
			throw unavailable();
		if (BigInt(oldSpoolHead.version) >= max) throw unavailable();
		mainKey = copyExactKey(config.newMainIntegrityKey);
		spoolKey = copyExactKey(config.newSpoolIntegrityKey);
		if (timingSafeEqual(mainKey, spoolKey)) throw unavailable();
		const main = verifyOperationalAuthorityGenerationGenesisV2(
			handover.payload,
			mainKey,
		);
		const provisionalSpool = Object.freeze({
			position: "0",
			version: (BigInt(oldSpoolHead.version) + 1n).toString(),
			snapshot: config.stagedSpoolSnapshot,
		});
		const commitment = createHmac("sha256", spoolKey)
			.update(
				spoolMessageBytes({
					handover,
					journal,
					staging,
					oldHead: oldSpoolHead,
					genesis: provisionalSpool,
				}),
			)
			.digest("hex");
		const spoolGenesis = Object.freeze({
			position: provisionalSpool.position,
			version: provisionalSpool.version,
			commitment,
			snapshot: provisionalSpool.snapshot,
		});
		const bindingSha256 = createHash("sha256")
			.update(
				Buffer.from(
					JSON.stringify([
						"posta/operational-recovery-generation-genesis/binding/v2",
						staging.sealedSha256,
						handover.digest,
						journal.handoverDigest,
						...headFields.map((field) => main.newGenesis[field]),
						...headFields.map((field) => spoolGenesis[field]),
					]),
				),
			)
			.digest("hex");
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, {
			used: false,
			mainGenesis: main.newGenesis,
			spoolGenesis,
			bindingSha256,
			identity: Object.freeze({
				installationId: journal.installationId,
				mainStoreId: journal.mainStoreId,
				spoolStoreId: journal.spoolStoreId,
				generationId: journal.newGenerationId,
				epochId: journal.newEpochId,
				policyVersion: journal.newPolicyVersion,
				stagingId: staging.stagingId,
				stagingSealedSha256: staging.sealedSha256,
				archiveId: staging.archiveId,
				workspaceId: staging.workspaceId,
			}),
		});
		return capability;
	} catch {
		throw unavailable();
	} finally {
		if (mainKey) fillBytes.call(mainKey, 0);
		if (spoolKey) fillBytes.call(spoolKey, 0);
	}
}

export function claimOperationalRecoveryGenerationGenesisV2Fixture(capability) {
	assertFixtureEnvironment();
	const state = capabilities.get(capability);
	if (!state || state.used) throw unavailable();
	state.used = true;
	capabilities.delete(capability);
	const session = Object.freeze(Object.create(null));
	sessions.set(session, state);
	return session;
}

export function inspectOperationalRecoveryGenerationGenesisV2Fixture(session) {
	assertFixtureEnvironment();
	const state = sessions.get(session);
	if (!state) throw unavailable();
	sessions.delete(session);
	return publicResult(state);
}

// Test-only inspection of the candidate heads. It is not an operational bridge
// and deliberately reports that the staging package is not capability-bound.
export function openOperationalRecoveryGenerationGenesisV2Fixture(session) {
	assertFixtureEnvironment();
	const state = sessions.get(session);
	if (!state) throw unavailable();
	sessions.delete(session);
	return Object.freeze({
		protocol: "OPERATIONAL_RECOVERY_GENERATION_GENESIS_FIXTURE_INPUT_V2",
		identity: state.identity,
		mainGenesis: state.mainGenesis,
		spoolGenesis: state.spoolGenesis,
		bindingSha256: state.bindingSha256,
		stagingPackageBound: false,
		...falseGates,
	});
}
