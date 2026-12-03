// Incompatible, closed V2 journal seal for archive/staging recovery. It binds
// main and spool stores independently to four purpose-specific keys. It never
// opens a path or database and grants no authority, recovery or send power.
import { createHash, timingSafeEqual } from "node:crypto";
import { types as utilTypes } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import { assertOperationalAuthorityHandoverClosed } from "./operational-authority-handover-closed-contract.mjs";
import {
	assertOperationalRecoveryJournalSealV2CredentialsCurrent,
	claimOperationalRecoveryJournalSealV2PinnedCredentials,
	closeOperationalRecoveryJournalSealV2Credentials,
} from "./operational-recovery-journal-seal-v2-loader-engine.mjs";
import {
	deriveOperationalRecoveryStagingSigningIdentity,
	operationalRecoveryStagingVerificationBindingDigest,
} from "./operational-recovery-staging-signing.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	new Error("operational recovery journal seal v2 unavailable");
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hash = /^[a-f0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const max = (1n << 64n) - 1n;
const manifestFields = Object.freeze([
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
	"storeId",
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
const fillBytes = Uint8Array.prototype.fill;

function capture(value, fields) {
	try {
		const captured = capturePlainData(value, fields);
		if (Object.keys(captured).length !== fields.length) throw unavailable();
		return captured;
	} catch {
		throw unavailable();
	}
}

function zeroBytes(value) {
	try {
		fillBytes.call(value, 0);
	} catch {}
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
		if (copy) zeroBytes(copy);
		throw unavailable();
	}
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

function captureGenesis(value) {
	const captured = capture(value, headFields);
	const genesis = Object.fromEntries(
		headFields.map((field) => [field, captured[field]]),
	);
	if (
		genesis.position !== "0" ||
		typeof genesis.version !== "string" ||
		!decimal.test(genesis.version) ||
		BigInt(genesis.version) > max ||
		!hash.test(genesis.commitment ?? "") ||
		!hash.test(genesis.snapshot ?? "")
	)
		throw unavailable();
	return Object.freeze(genesis);
}

function parseManifest(bytes, verified) {
	const value = canonical(bytes, manifestFields);
	const handover = verified.payload;
	const oldMainGenesis = captureGenesis(value.oldMainGenesis);
	const oldSpoolGenesis = captureGenesis(value.oldSpoolGenesis);
	if (
		JSON.stringify(value.oldMainGenesis) !== JSON.stringify(oldMainGenesis) ||
		JSON.stringify(value.oldSpoolGenesis) !== JSON.stringify(oldSpoolGenesis) ||
		value.version !== 2 ||
		value.protocol !== "OPERATIONAL_RECOVERY_JOURNAL_SEAL_CLOSED_V2" ||
		value.handoverId !== handover.handoverId ||
		value.installationId !== handover.installationId ||
		value.mainStoreId !== handover.storeId ||
		typeof value.spoolStoreId !== "string" ||
		!id.test(value.spoolStoreId) ||
		value.spoolStoreId === value.mainStoreId ||
		value.oldGenerationId !== handover.oldGenerationId ||
		value.newGenerationId !== handover.newGenerationId ||
		value.oldEpochId !== handover.oldEpochId ||
		value.newEpochId !== handover.newEpochId ||
		typeof value.oldPolicyVersion !== "string" ||
		!id.test(value.oldPolicyVersion) ||
		typeof value.newPolicyVersion !== "string" ||
		!id.test(value.newPolicyVersion) ||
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

function expectedEntry(manifest, purpose) {
	const old = purpose.startsWith("old-");
	const main = purpose.includes("-main-");
	return Object.freeze({
		storeId: main ? manifest.mainStoreId : manifest.spoolStoreId,
		generationId: old ? manifest.oldGenerationId : manifest.newGenerationId,
		epochId: old ? manifest.oldEpochId : manifest.newEpochId,
	});
}

function parseKeyring(bytes, manifest) {
	const value = canonical(bytes, keyringFields, 12);
	if (
		value.version !== 2 ||
		value.protocol !== "OPERATIONAL_RECOVERY_JOURNAL_KEYRING_CLOSED_V2" ||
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
				typeof candidate.keyId !== "string" ||
				!id.test(candidate.keyId) ||
				typeof candidate.material !== "string" ||
				!/^[A-Za-z0-9_-]{43}$/.test(candidate.material)
			)
				throw unavailable();
			const expected = expectedEntry(manifest, candidate.purpose);
			if (
				candidate.storeId !== expected.storeId ||
				candidate.generationId !== expected.generationId ||
				candidate.epochId !== expected.epochId ||
				keyIds.has(candidate.keyId)
			)
				throw unavailable();
			keyIds.add(candidate.keyId);
			const normalized = Object.fromEntries(
				keyFields.map((field) => [field, candidate[field]]),
			);
			if (JSON.stringify(normalized) !== JSON.stringify(candidate))
				throw unavailable();
			const material = Buffer.from(normalized.material, "base64url");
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
					storeId: normalized.storeId,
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

function buildSeal({
	manifestBytes,
	keyringBytes,
	verifiedHandover,
	credentialsGuard,
}) {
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
		const newMain = keyring.find(
			(entry) => entry.purpose === "new-main-journal",
		);
		const newSpool = keyring.find(
			(entry) => entry.purpose === "new-spool-journal",
		);
		if (!newMain || !newSpool) throw unavailable();
		const mainSigning = deriveOperationalRecoveryStagingSigningIdentity(
			newMain.material,
			"main",
		);
		const spoolSigning = deriveOperationalRecoveryStagingSigningIdentity(
			newSpool.material,
			"spool",
		);
		const bindingBytes = Buffer.from(
			JSON.stringify([
				"posta/operational-recovery-journal-seal/binding/v2",
				createHash("sha256").update(manifestCopy).digest("hex"),
				createHash("sha256").update(keyringCopy).digest("hex"),
				...keyring.flatMap((entry) => [
					entry.purpose,
					entry.keyId,
					entry.storeId,
					entry.generationId,
					entry.epochId,
					createHash("sha256").update(entry.material).digest("hex"),
				]),
			]),
		);
		const bindingDigest = createHash("sha256")
			.update(bindingBytes)
			.digest("hex");
		bindingBytes.fill(0);
		const verificationKeys = Object.freeze({
			main: mainSigning.publicKey,
			spool: spoolSigning.publicKey,
		});
		const verificationBindingDigest =
			operationalRecoveryStagingVerificationBindingDigest({
				journalSealBindingSha256: bindingDigest,
				mainVerificationKey: verificationKeys.main,
				spoolVerificationKey: verificationKeys.spool,
			});
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, {
			used: false,
			manifest,
			keyring,
			credentialsGuard,
			bindingDigest,
			verificationKeys,
			verificationBindingDigest,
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

export function prepareOperationalRecoveryJournalSealV2Fixture(config) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
	return buildSeal(
		capture(config, ["manifestBytes", "keyringBytes", "verifiedHandover"]),
	);
}

// Internal production bridge. The credentials capability is created only by
// the fixed systemd loader and the handover must retain the verifier's real
// WeakSet brand. Shape-compatible objects fail before key material is kept.
export function prepareOperationalRecoveryJournalSealV2FromPinnedCredentials(
	config,
) {
	const input = capture(config, ["pinnedCredentials", "verifiedHandover"]);
	let claimed;
	let capability;
	try {
		claimed = claimOperationalRecoveryJournalSealV2PinnedCredentials(
			input.pinnedCredentials,
		);
		capability = buildSeal({
			manifestBytes: claimed.manifestBytes,
			keyringBytes: claimed.keyringBytes,
			verifiedHandover: input.verifiedHandover,
			credentialsGuard: claimed.guard,
		});
		return capability;
	} catch {
		if (claimed?.guard && !capability)
			try {
				closeOperationalRecoveryJournalSealV2Credentials(claimed.guard);
			} catch {}
		throw unavailable();
	} finally {
		if (claimed?.manifestBytes) zeroBytes(claimed.manifestBytes);
		if (claimed?.keyringBytes) zeroBytes(claimed.keyringBytes);
	}
}

export function consumeOperationalRecoveryJournalSealV2(capability) {
	const state = capabilities.get(capability);
	if (!state || state.used) throw unavailable();
	capabilities.delete(capability);
	try {
		if (state.credentialsGuard) {
			assertOperationalRecoveryJournalSealV2CredentialsCurrent(
				state.credentialsGuard,
			);
			closeOperationalRecoveryJournalSealV2Credentials(state.credentialsGuard);
		}
	} catch {
		for (const entry of state.keyring) zeroBytes(entry.material);
		throw unavailable();
	}
	state.used = true;
	const session = Object.freeze(Object.create(null));
	sessions.set(session, {
		manifest: state.manifest,
		keyring: state.keyring,
		bindingDigest: state.bindingDigest,
		verificationKeys: state.verificationKeys,
		verificationBindingDigest: state.verificationBindingDigest,
		issued: new Set(),
		readPurposes: new Set(),
		inspected: false,
		destroyed: false,
	});
	return session;
}

export function inspectOperationalRecoveryJournalSealV2(session) {
	const state = sessions.get(session);
	if (!state || state.destroyed || state.inspected) throw unavailable();
	state.inspected = true;
	const read = (purpose) => {
		if (state.destroyed || sessions.get(session) !== state) throw unavailable();
		if (!purposes.includes(purpose) || state.readPurposes.has(purpose))
			throw unavailable();
		const matches = state.keyring.filter((entry) => entry.purpose === purpose);
		if (matches.length !== 1) throw unavailable();
		const issued = Buffer.from(matches[0].material);
		state.readPurposes.add(purpose);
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
		bindingDigest: state.bindingDigest,
		verificationKeys: state.verificationKeys,
		verificationBindingDigest: state.verificationBindingDigest,
		keyProvider: Object.freeze({ read }),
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
}

export function destroyOperationalRecoveryJournalSealV2(session) {
	const state = sessions.get(session);
	if (!state || state.destroyed) throw unavailable();
	state.destroyed = true;
	try {
		for (const entry of state.keyring) zeroBytes(entry.material);
		for (const issued of state.issued) zeroBytes(issued);
	} finally {
		state.issued.clear();
		state.readPurposes.clear();
		sessions.delete(session);
	}
}
