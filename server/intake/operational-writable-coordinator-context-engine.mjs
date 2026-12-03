// Fixed-path issuer for the future writable intake coordinator. It opens and
// authenticates only the ordered spool; it has no main DB, SES, SQS or network
// surface and grants no persistence/ACK capability by itself.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { types } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import {
	prepareOperationalOrderedSpoolJournalV2RuntimeValidation,
	prepareOperationalOrderedSpoolJournalV2ValidationFixture,
	validateOperationalOrderedSpoolJournalV2Fixture,
	validateOperationalOrderedSpoolJournalV2Runtime,
} from "./freshness-journal-verifier.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	new Error("operational writable coordinator context unavailable");
const unit = "posta-intake-coordinator.service";
const credentialDirectory = `/run/credentials/${unit}`;
const spoolPath = "/var/lib/posta-intake-coordinator/spool.sqlite";
const credentialNames = Object.freeze({
	anchor: "posta-intake-spool-anchor",
	integrity: "posta-intake-spool-integrity-key",
	payload: "posta-intake-spool-payload-key",
	reference: "posta-intake-spool-reference-key",
});
const anchorFields = Object.freeze([
	"protocol",
	"installationId",
	"tenantId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
	"createdAt",
	"spoolPath",
	"spoolDev",
	"spoolIno",
	"integrityKeySha256",
	"payloadKeySha256",
	"referenceKeySha256",
	"payloadKeyId",
	"referenceKeyId",
	"genesisPosition",
	"genesisVersion",
	"genesisCommitment",
	"genesisSnapshot",
	"maxRows",
	"maxBytes",
	"maxJournalEntries",
]);
const fixtureFields = Object.freeze([
	"credentialDirectory",
	"spoolFd",
	"spoolPath",
	"expectedUid",
	"expectedGid",
]);
const id = /^[A-Za-z0-9._-]{1,128}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const digest = /^[a-f0-9]{64}$/;
const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const contexts = new WeakMap();
const authorityObservations = new WeakMap();

const authorityAnchorFields = Object.freeze([
	"protocol",
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"headPosition",
	"headCommitment",
	"clientUid",
	"serverUid",
	"databasePath",
	"socketPath",
]);
const authorityResponseFields = Object.freeze([
	"protocol",
	"requestId",
	"operationId",
	"remoteState",
	"reason",
	"headPosition",
	"headCommitment",
	"clean",
	"admission",
	"ack",
	"send",
	"productionReady",
]);

const falseGates = Object.freeze({
	authorityCurrent: false,
	authorityHeadVerified: false,
	recoveryValidated: false,
	recoveryPermitted: false,
	activationPermitted: false,
	clean: false,
	admission: false,
	httpAcknowledgementPermitted: false,
	ack: false,
	deletePermitted: false,
	retryPermitted: false,
	send: false,
	production: false,
	productionReady: false,
});

function assertFixtureEnvironment() {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
}

function assertRuntimeEnvironment() {
	const uid = process.getuid?.();
	const gid = process.getgid?.();
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.POSTA_INTAKE_ROLE !== "coordinator" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.CREDENTIALS_DIRECTORY !== credentialDirectory ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		process.env.POSTA_INTAKE_SPOOL_FD !== "3" ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 1 ||
		!Number.isSafeInteger(uid) ||
		!Number.isSafeInteger(gid) ||
		uid <= 0 ||
		gid <= 0 ||
		uid !== process.geteuid?.() ||
		gid !== process.getegid?.() ||
		Object.entries(process.env).some(
			([name, value]) =>
				Boolean(value) &&
				(name.startsWith("AWS_") ||
					name.startsWith("SES_") ||
					name.startsWith("SQS_") ||
					["SEND_ENABLED", "TEST_SEND_ENABLED", "EMAIL_PROVIDER"].includes(
						name,
					)),
		)
	)
		throw unavailable();
	return Object.freeze({ uid, gid });
}

function statIdentity(stat) {
	return Object.freeze({
		dev: stat.dev,
		ino: stat.ino,
		uid: stat.uid,
		gid: stat.gid,
		mode: stat.mode,
		nlink: stat.nlink,
		size: stat.size,
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
	});
}

function sameStat(left, right) {
	return Object.keys(left).every((field) => left[field] === right[field]);
}

function assertDirectory(path, identity, credential = false) {
	const stat = lstatSync(path, { bigint: true });
	const allowedUid = credential
		? [0n, BigInt(identity.uid)]
		: [BigInt(identity.uid)];
	const allowedGid = credential
		? [0n, BigInt(identity.gid)]
		: [BigInt(identity.gid)];
	const modes = credential ? [0o500n, 0o700n] : [0o700n];
	if (
		!stat.isDirectory() ||
		!allowedUid.includes(stat.uid) ||
		!allowedGid.includes(stat.gid) ||
		!modes.includes(stat.mode & 0o777n) ||
		realpathSync(path) !== path
	)
		throw unavailable();
	return statIdentity(stat);
}

function assertPinnedFile(fd, path, identity, mode, size) {
	if (!Number.isSafeInteger(fd) || fd < 3) throw unavailable();
	const stat = fstatSync(fd, { bigint: true });
	const edge = lstatSync(path, { bigint: true });
	if (
		!stat.isFile() ||
		stat.nlink !== 1n ||
		stat.uid !== BigInt(identity.uid) ||
		stat.gid !== BigInt(identity.gid) ||
		(stat.mode & 0o777n) !== BigInt(mode) ||
		(size !== undefined && stat.size !== BigInt(size)) ||
		realpathSync(path) !== path ||
		!sameStat(statIdentity(stat), statIdentity(edge))
	)
		throw unavailable();
	return statIdentity(stat);
}

function readCredential(directory, name, identity, limit, exactSize) {
	const path = join(directory, name);
	if (realpathSync(path) !== path) throw unavailable();
	let bytes;
	const fd = openSync(
		path,
		constants.O_RDONLY |
			constants.O_NOFOLLOW |
			constants.O_CLOEXEC |
			constants.O_NONBLOCK,
	);
	try {
		const before = fstatSync(fd, { bigint: true });
		if (
			!before.isFile() ||
			before.nlink !== 1n ||
			![0n, BigInt(identity.uid)].includes(before.uid) ||
			![0n, BigInt(identity.gid)].includes(before.gid) ||
			(before.mode & 0o222n) !== 0n ||
			before.size < 1n ||
			before.size > BigInt(limit) ||
			(exactSize !== undefined && before.size !== BigInt(exactSize))
		)
			throw unavailable();
		bytes = Buffer.allocUnsafe(Number(before.size));
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, null);
			if (!count) throw unavailable();
			offset += count;
		}
		const after = fstatSync(fd, { bigint: true });
		const current = lstatSync(path, { bigint: true });
		const pinned = statIdentity(before);
		if (
			!sameStat(pinned, statIdentity(after)) ||
			!sameStat(pinned, statIdentity(current))
		)
			throw unavailable();
		return Object.freeze({ bytes, stat: pinned, path });
	} catch {
		bytes?.fill(0);
		throw unavailable();
	} finally {
		closeSync(fd);
	}
}

function canonicalAnchor(bytes, expectedPath, spoolStat, keys) {
	const value = parseStrictJson(bytes, { maxBytes: 16_384 });
	const captured = capturePlainData(value, anchorFields);
	if (
		Object.keys(captured).length !== anchorFields.length ||
		!Buffer.from(
			`${JSON.stringify(
				Object.fromEntries(
					anchorFields.map((field) => [field, captured[field]]),
				),
			)}\n`,
		).equals(bytes) ||
		captured.protocol !== "POSTA_OPERATIONAL_WRITABLE_COORDINATOR_CONTEXT_V1" ||
		captured.spoolPath !== expectedPath ||
		captured.spoolDev !== String(spoolStat.dev) ||
		captured.spoolIno !== String(spoolStat.ino) ||
		![
			captured.installationId,
			captured.tenantId,
			captured.storeId,
			captured.generationId,
			captured.epochId,
			captured.policyVersion,
			captured.payloadKeyId,
			captured.referenceKeyId,
		].every((part) => typeof part === "string" && id.test(part)) ||
		!Number.isFinite(Date.parse(captured.createdAt)) ||
		![captured.genesisPosition, captured.genesisVersion].every(
			(part) => typeof part === "string" && decimal.test(part),
		) ||
		captured.genesisPosition !== "0" ||
		![
			captured.genesisCommitment,
			captured.genesisSnapshot,
			captured.integrityKeySha256,
			captured.payloadKeySha256,
			captured.referenceKeySha256,
		].every((part) => typeof part === "string" && digest.test(part)) ||
		!Number.isSafeInteger(captured.maxRows) ||
		captured.maxRows < 0 ||
		!Number.isSafeInteger(captured.maxBytes) ||
		captured.maxBytes < 1 ||
		!Number.isSafeInteger(captured.maxJournalEntries) ||
		captured.maxJournalEntries < 1
	)
		throw unavailable();
	for (const [field, key] of [
		["integrityKeySha256", keys.integrity],
		["payloadKeySha256", keys.payload],
		["referenceKeySha256", keys.reference],
	]) {
		if (createHash("sha256").update(key).digest("hex") !== captured[field])
			throw unavailable();
	}
	return Object.freeze({ ...captured });
}

async function load(config, fixture) {
	let db;
	let spoolFd = config.spoolFd;
	let integrity;
	let payload;
	let reference;
	const credentialBuffers = [];
	try {
		const identity = fixture
			? Object.freeze({ uid: config.expectedUid, gid: config.expectedGid })
			: assertRuntimeEnvironment();
		assertDirectory(dirname(config.spoolPath), identity);
		const credentialDirectoryStat = assertDirectory(
			config.credentialDirectory,
			identity,
			true,
		);
		const spoolStat = assertPinnedFile(
			spoolFd,
			config.spoolPath,
			identity,
			0o600,
		);
		const anchorEntry = readCredential(
			config.credentialDirectory,
			credentialNames.anchor,
			identity,
			16_384,
		);
		credentialBuffers.push(anchorEntry.bytes);
		const integrityEntry = readCredential(
			config.credentialDirectory,
			credentialNames.integrity,
			identity,
			32,
			32,
		);
		credentialBuffers.push(integrityEntry.bytes);
		const payloadEntry = readCredential(
			config.credentialDirectory,
			credentialNames.payload,
			identity,
			32,
			32,
		);
		credentialBuffers.push(payloadEntry.bytes);
		const referenceEntry = readCredential(
			config.credentialDirectory,
			credentialNames.reference,
			identity,
			32,
			32,
		);
		credentialBuffers.push(referenceEntry.bytes);
		integrity = Buffer.from(integrityEntry.bytes);
		payload = Buffer.from(payloadEntry.bytes);
		reference = Buffer.from(referenceEntry.bytes);
		if (
			timingSafeEqual(integrity, payload) ||
			timingSafeEqual(integrity, reference) ||
			timingSafeEqual(payload, reference)
		)
			throw unavailable();
		const anchor = canonicalAnchor(
			anchorEntry.bytes,
			config.spoolPath,
			spoolStat,
			{ integrity, payload, reference },
		);
		for (const bytes of credentialBuffers) bytes.fill(0);
		// Production is Linux-only and opens the already pinned inode through
		// procfs. The Darwin branch is an isolated descriptor-backed fixture; it
		// uses SQLite's rollback journal because /dev/fd cannot host WAL sidecars.
		const descriptorPath =
			process.platform === "linux"
				? `/proc/self/fd/${spoolFd}`
				: `/dev/fd/${spoolFd}`;
		db = new DatabaseSync(descriptorPath, { readOnly: false });
		db.exec(
			"PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0",
		);
		const files = db.prepare("PRAGMA database_list").all();
		if (
			files.length !== 1 ||
			files[0].name !== "main" ||
			![descriptorPath, config.spoolPath].includes(files[0].file) ||
			(fixture
				? !["delete", "wal"].includes(
						db.prepare("PRAGMA journal_mode").get()?.journal_mode,
					)
				: db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") ||
			db.prepare("PRAGMA query_only").get()?.query_only !== 0
		)
			throw unavailable();
		if (
			!sameStat(
				spoolStat,
				statIdentity(lstatSync(config.spoolPath, { bigint: true })),
			)
		)
			throw unavailable();
		const fence = () => {
			if (
				!sameStat(
					spoolStat,
					statIdentity(fstatSync(spoolFd, { bigint: true })),
				) ||
				!sameStat(
					spoolStat,
					statIdentity(lstatSync(config.spoolPath, { bigint: true })),
				)
			)
				throw unavailable();
			return true;
		};
		const options = {
			db,
			installationId: anchor.installationId,
			storeId: anchor.storeId,
			generationId: anchor.generationId,
			epochId: anchor.epochId,
			policyVersion: anchor.policyVersion,
			integrityKey: integrity,
			genesis: Object.freeze({
				position: anchor.genesisPosition,
				version: anchor.genesisVersion,
				commitment: anchor.genesisCommitment,
				snapshot: anchor.genesisSnapshot,
			}),
			maxRows: anchor.maxRows,
			maxBytes: anchor.maxBytes,
			maxJournalEntries: anchor.maxJournalEntries,
			assertFence: fence,
		};
		const journal = fixture
			? prepareOperationalOrderedSpoolJournalV2ValidationFixture(options)
			: prepareOperationalOrderedSpoolJournalV2RuntimeValidation(options);
		// The ordered journal is checked under a short, private write barrier.
		// It is a validation boundary only: the capability returned below must
		// never keep this transaction (or claim that it does).
		let validationTransactionOwned = false;
		let validated;
		try {
			db.exec("BEGIN IMMEDIATE");
			validationTransactionOwned = true;
			validated = fixture
				? await validateOperationalOrderedSpoolJournalV2Fixture(journal)
				: await validateOperationalOrderedSpoolJournalV2Runtime(journal);
			if (db.isTransaction) db.exec("ROLLBACK");
			validationTransactionOwned = false;
		} catch (error) {
			if (validationTransactionOwned && db.isTransaction) db.exec("ROLLBACK");
			throw error;
		}
		if (
			validated.journalVerified !== true ||
			validated.snapshotVerified !== true ||
			validated.clean !== false ||
			validated.productionReady !== false
		)
			throw unavailable();
		const capability = Object.freeze(Object.create(null));
		const directoryStat = assertDirectory(dirname(config.spoolPath), identity);
		contexts.set(capability, {
			anchor,
			config,
			identity,
			db,
			spoolFd,
			keys: { integrity, payload, reference },
			stats: {
				directoryStat,
				credentialDirectoryStat,
				spoolStat,
				anchor: anchorEntry.stat,
				integrity: integrityEntry.stat,
				payload: payloadEntry.stat,
				reference: referenceEntry.stat,
			},
			closed: false,
			uncertain: false,
			// This is deliberately historical.  It records what was verified at
			// load time and is not a claim about a journal currently held under a
			// transaction or write barrier.
			journalValidationObserved:
				validated.journalVerified === true &&
				validated.snapshotVerified === true,
			recordsObserved: validated.count,
			validatedHead: Object.freeze({
				position: validated.position,
				commitment: validated.commitment,
			}),
			consumed: false,
		});
		db = undefined;
		spoolFd = undefined;
		integrity = undefined;
		payload = undefined;
		reference = undefined;
		return capability;
	} catch (error) {
		try {
			db?.close();
		} catch {}
		try {
			if (spoolFd !== undefined) closeSync(spoolFd);
		} catch {}
		integrity?.fill(0);
		payload?.fill(0);
		reference?.fill(0);
		for (const bytes of credentialBuffers) bytes.fill(0);
		if (fixture) throw error;
		throw unavailable();
	}
}

export function loadOperationalWritableCoordinatorContextFixture(
	input,
	...extra
) {
	assertFixtureEnvironment();
	if (extra.length !== 0) throw unavailable();
	let config;
	try {
		config = capturePlainData(input, fixtureFields);
	} catch {
		throw unavailable();
	}
	if (
		Object.keys(config).length !== fixtureFields.length ||
		![config.expectedUid, config.expectedGid].every(Number.isSafeInteger)
	)
		throw unavailable();
	return load(config, true);
}

export function loadOperationalWritableCoordinatorContext(...unexpected) {
	if (unexpected.length !== 0) return Promise.reject(unavailable());
	return load(
		{
			credentialDirectory,
			spoolFd: Number(process.env.POSTA_INTAKE_SPOOL_FD),
			spoolPath,
		},
		false,
	);
}

function canonicalAuthorityValue(value) {
	return Buffer.from(
		`${JSON.stringify(
			Object.fromEntries(
				Object.keys(value)
					.sort()
					.map((field) => [field, value[field]]),
			),
		)}\n`,
		"ascii",
	);
}

function authorityObservationOperationId(anchor) {
	return `observe-${createHash("sha256")
		.update(
			canonicalAuthorityValue({
				epochId: anchor.epochId,
				generationId: anchor.generationId,
				headCommitment: anchor.headCommitment,
				headPosition: anchor.headPosition,
				installationId: anchor.installationId,
				storeId: anchor.storeId,
			}),
		)
		.digest("hex")}`;
}

// Laboratory-only bridge. It validates an authenticated read-only observation
// produced by the Python authority fixture and turns it into a one-shot opaque
// capability. Production never imports or re-exports these two functions.
export function issueOperationalWritableAuthorityObservationFixture(
	input,
	...extra
) {
	assertFixtureEnvironment();
	if (extra.length !== 0) throw unavailable();
	let captured;
	try {
		captured = capturePlainData(input, ["anchor", "key", "envelope"]);
	} catch {
		throw unavailable();
	}
	if (Object.keys(captured).length !== 3) throw unavailable();
	const anchor = capturePlainData(captured.anchor, authorityAnchorFields);
	const envelope = capturePlainData(captured.envelope, ["body", "mac"]);
	const body = capturePlainData(envelope.body, authorityResponseFields);
	const key = captured.key;
	if (
		Object.keys(anchor).length !== authorityAnchorFields.length ||
		Object.keys(envelope).length !== 2 ||
		Object.keys(body).length !== authorityResponseFields.length ||
		!types.isUint8Array(key) ||
		Object.getPrototypeOf(key) !== Uint8Array.prototype ||
		key.byteLength !== 32 ||
		anchor.protocol !== "POSTA_INTAKE_AUTHORITY_UNIX_CLOSED_V1" ||
		![
			anchor.installationId,
			anchor.storeId,
			anchor.generationId,
			anchor.epochId,
		].every((value) => typeof value === "string" && id.test(value)) ||
		typeof anchor.headPosition !== "string" ||
		!decimal.test(anchor.headPosition) ||
		typeof anchor.headCommitment !== "string" ||
		!digest.test(anchor.headCommitment) ||
		![anchor.clientUid, anchor.serverUid].every(
			(value) => Number.isSafeInteger(value) && value > 0,
		) ||
		anchor.databasePath !== "/var/lib/posta-intake-authority/authority.sqlite" ||
		anchor.socketPath !== "/run/posta-intake-authority/fence.sock" ||
		body.protocol !== anchor.protocol ||
		typeof body.requestId !== "string" ||
		!requestId.test(body.requestId) ||
		body.operationId !== authorityObservationOperationId(anchor) ||
		body.remoteState !== "OBSERVED" ||
		body.reason !== null ||
		body.headPosition !== anchor.headPosition ||
		body.headCommitment !== anchor.headCommitment ||
		["clean", "admission", "ack", "send", "productionReady"].some(
			(field) => body[field] !== false,
		) ||
		typeof envelope.mac !== "string" ||
		!digest.test(envelope.mac)
	)
		throw unavailable();
	const expected = createHmac("sha256", Buffer.from(key))
		.update(canonicalAuthorityValue(body))
		.digest();
	const actual = Buffer.from(envelope.mac, "hex");
	if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
		throw unavailable();
	const capability = Object.freeze(Object.create(null));
	authorityObservations.set(capability, {
		anchor: Object.freeze({ ...anchor }),
		consumed: false,
	});
	return capability;
}

export function bindOperationalWritableCoordinatorAuthorityFixture(
	contextCapability,
	authorityCapability,
	...extra
) {
	assertFixtureEnvironment();
	const state = contexts.get(contextCapability);
	const observation = authorityObservations.get(authorityCapability);
	const invalid =
		extra.length !== 0 ||
		!state ||
		state.consumed ||
		state.closed ||
		state.uncertain ||
		!observation ||
		observation.consumed ||
		state.authorityObservation ||
		observation.anchor.installationId !== state.anchor.installationId ||
		observation.anchor.storeId !== state.anchor.storeId ||
		observation.anchor.generationId !== state.anchor.generationId ||
		observation.anchor.epochId !== state.anchor.epochId ||
		observation.anchor.headPosition !== state.validatedHead.position ||
		observation.anchor.headCommitment !== state.validatedHead.commitment;
	if (invalid) {
		if (observation) {
			observation.consumed = true;
			authorityObservations.delete(authorityCapability);
		}
		if (state) {
			state.uncertain = true;
			closeCoordinatorState(state);
			contexts.delete(contextCapability);
		}
		throw unavailable();
	}
	try {
		revalidate(state);
	} catch {
		state.uncertain = true;
		closeCoordinatorState(state);
		contexts.delete(contextCapability);
		observation.consumed = true;
		authorityObservations.delete(authorityCapability);
		throw unavailable();
	}
	observation.consumed = true;
	authorityObservations.delete(authorityCapability);
	state.authorityObservation = Object.freeze({ ...observation.anchor });
	return contextCapability;
}

function revalidate(state) {
	const entries = [
		[
			join(state.config.credentialDirectory, credentialNames.anchor),
			state.stats.anchor,
		],
		[
			join(state.config.credentialDirectory, credentialNames.integrity),
			state.stats.integrity,
		],
		[
			join(state.config.credentialDirectory, credentialNames.payload),
			state.stats.payload,
		],
		[
			join(state.config.credentialDirectory, credentialNames.reference),
			state.stats.reference,
		],
	];
	if (
		!sameStat(
			state.stats.spoolStat,
			statIdentity(fstatSync(state.spoolFd, { bigint: true })),
		) ||
		!sameStat(
			state.stats.spoolStat,
			statIdentity(lstatSync(state.config.spoolPath, { bigint: true })),
		) ||
		!sameStat(
			state.stats.directoryStat,
			statIdentity(
				lstatSync(dirname(state.config.spoolPath), { bigint: true }),
			),
		) ||
		!sameStat(
			state.stats.credentialDirectoryStat,
			statIdentity(
				lstatSync(state.config.credentialDirectory, { bigint: true }),
			),
		) ||
		entries.some(
			([path, expected]) =>
				!sameStat(expected, statIdentity(lstatSync(path, { bigint: true }))),
		)
	)
		throw unavailable();
}

function closeCoordinatorState(state) {
	if (state.closed) return;
	state.closed = true;
	try {
		// The loader closes its own validation transaction before publishing a
		// capability.  Do not issue a rollback against an unexpected/foreign
		// transaction during cleanup.
		if (state.db.isTransaction) state.uncertain = true;
	} catch {
		state.uncertain = true;
	}
	try {
		state.db.close();
	} catch {
		state.uncertain = true;
	}
	try {
		closeSync(state.spoolFd);
	} catch {
		state.uncertain = true;
	}
	for (const key of Object.values(state.keys)) key.fill(0);
}

export function consumeOperationalWritableCoordinatorContext(capability) {
	const state = contexts.get(capability);
	if (!state || state.consumed) throw unavailable();
	state.consumed = true;
	contexts.delete(capability);
	const status = () =>
		Object.freeze({
			phase: state.closed
				? "OPERATIONAL_WRITABLE_CONTEXT_CLOSED"
				: "OPERATIONAL_WRITABLE_CONTEXT_PINNED",
			closed: state.closed,
			uncertain: state.uncertain,
			writableSpoolPinned: !state.closed && !state.uncertain,
			// `journalValidationObserved` is the historical result of the short
			// load-time check.  No current journal/write-barrier assertion is
			// exposed after that transaction has been released.
			journalValidationObserved: state.journalValidationObserved,
			journalVerified: false,
			journalAuthenticatedUnderCurrentWriteBarrier: false,
			sqliteWriteBarrierHeld: false,
			temporalClaimOnly: true,
			journalEntriesObserved: state.recordsObserved,
			authorityObservationAuthenticated: Boolean(
				state.authorityObservation && !state.closed && !state.uncertain,
			),
			authorityObservationReadOnly: Boolean(state.authorityObservation),
			identitySeparated: false,
			mainDatabaseAvailable: false,
			sesCredentialsAvailable: false,
			sqsCredentialsAvailable: false,
			reconciliationRequired: true,
			sourceCoverageVerified: false,
			replayCoverageVerified: false,
			...falseGates,
		});
	return Object.freeze({
		status() {
			if (!state.closed) {
				try {
					revalidate(state);
				} catch {
					state.uncertain = true;
				}
			}
			return status();
		},
		close() {
			if (state.closed) return status();
			try {
				revalidate(state);
			} catch {
				state.uncertain = true;
			}
			closeCoordinatorState(state);
			return status();
		},
	});
}

export function operationalWritableCoordinatorContextIdentity() {
	return Object.freeze({
		unit,
		credentialDirectory,
		spoolPath,
		credentialNames,
	});
}
