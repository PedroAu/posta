import {assertOwnerRevisionJournalEntry} from './owner-revision-rpc-scope.mjs';
import {lstatSync} from 'node:fs';
import {assertOwnerRevisionJournalSelection} from './operational-owner-revision-scope.mjs';
import {captureOwnerRevisionLiveSelection} from './owner-revision-selection.mjs';
import {campaignRevisionReceiptBindings} from '../campaign-revision-authority.mjs';
import {inheritedMainRevisionReceipts} from './operational-main-migration-source.mjs';
import {classifyRevisionIdentityBusinessCatalogueV2} from './stage-revision-identity-schema-v2.mjs';
import {campaignRevisionFixtureKind, campaignRevisionFixtureEnabled} from './operational-campaign-revision-fixture.mjs';
// Single internal verifier for the freshness journal used by both the runtime
// executor and closed recovery. It authenticates one already-open, privately
// owned SQLite connection. It never opens a path, mutates the database, grants
// authority or exposes integrity material.
import { createHmac, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { types as utilTypes } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import { frame } from "./envelope.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";
import { FRESHNESS_JOURNAL_SCHEMA } from "./journal-schema.mjs";
import { computeMainCommitmentAsync } from "./main-checkpoint.mjs";
import { assertMainCheckpointV2Gateway, computeMainCheckpointV2Gateway, verifyMainCheckpointV2GatewayReadSet } from "./main-checkpoint-v2-gateway.mjs";
import {
	computeCandidateOrderedSpoolCommitmentAsync,
	computeOperationalOrderedSpoolCommitmentV2Async,
	computeSpoolCommitment,
	prepareOperationalOrderedSpoolCheckpointV2ContextFixture,
	prepareOperationalOrderedSpoolCheckpointV2ContextRuntime,
} from "./spool-checkpoint.mjs";

const unavailable = () => new Error("external journal unavailable");
const maxUint64 = (1n << 64n) - 1n;
const id = /^[A-Za-z0-9._-]{1,128}$/;
const hash = /^[a-f0-9]{64}$/;
const baseTypes = new Set([
	"schema",
	"open",
	"nonce",
	"binding",
	"intent",
	"conflict",
	"quarantine",
	"replay-main",
	"replay-spool",
	"checkpoint",
	"provider-completion",
	"consent-grant", "auth-session", "schedule-operation", "schedule-stage", "schedule-publish", "queue-operation", "queue-resume",
]);
const journalTypes = new Set([
	...baseTypes,
	...[...baseTypes].map((type) => `cancel-${type}`),
]);
const ownerTestJournalTypes = new Set([
	"owner-test-prepare", "owner-test-finish", "cancel-owner-test-prepare", "cancel-owner-test-finish",
]);
const recognisedJournalType = (state, value) => journalTypes.has(value) ||
  (state.resourceKind === "main" && ownerTestJournalTypes.has(value)) ||
  (state.mainCheckpointV2Format && campaignRevisionFixtureEnabled() &&
    [campaignRevisionFixtureKind,`cancel-${campaignRevisionFixtureKind}`].includes(value));
const configFields = Object.freeze([
	"db",
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
	"integrityKey",
	"genesis",
	"maxRows",
	"maxBytes",
	"maxJournalEntries",
	"resourceKind",
	"orderedSpool",
	"assertFence",
]);
const operationalV2ConfigFields = Object.freeze(
	configFields.filter(
		(field) => field !== "resourceKind" && field !== "orderedSpool",
	),
);
const genesisFields = Object.freeze([
	"position",
	"version",
	"commitment",
	"snapshot",
]);
const entryFields = Object.freeze([
	"previousCommitment",
	"operationId",
	"operationType",
	"position",
	"version",
	"snapshot",
]);
const capabilities = new WeakMap();
const operationalColdIssuers = new WeakMap();
const fillBytes = Uint8Array.prototype.fill;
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

function capture(value, fields) {
	try {
		const result = capturePlainData(value, fields);
		if (Object.keys(result).length !== fields.length) throw unavailable();
		return result;
	} catch {
		throw unavailable();
	}
}

function decimal(value) {
	if (
		typeof value !== "string" ||
		!/^(0|[1-9][0-9]{0,19})$/.test(value) ||
		BigInt(value) > maxUint64
	)
		throw unavailable();
	return BigInt(value);
}

function copyKey(value) {
	let copy;
	try {
		if (!utilTypes.isUint8Array(value) || typedArrayLength.call(value) !== 32)
			throw unavailable();
		copy = Buffer.allocUnsafe(32);
		let offset = 0;
		for (const byte of Uint8Array.prototype.values.call(value)) {
			if (offset >= copy.length) throw unavailable();
			copy[offset] = byte;
			offset += 1;
		}
		if (offset !== copy.length) throw unavailable();
		return copy;
	} catch {
		if (copy) fillBytes.call(copy, 0);
		throw unavailable();
	}
}

function copyExactCandidateKey(value) {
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
			copy[offset] = byte;
			offset += 1;
		}
		if (offset !== copy.length) throw unavailable();
		return copy;
	} catch {
		if (copy) fillBytes.call(copy, 0);
		throw unavailable();
	}
}

function typedText(row, name) {
	const value = row[name];
	if (
		row[`${name}_type`] !== "text" ||
		!utilTypes.isUint8Array(value) ||
		typedArrayLength.call(value) > 128
	)
		throw unavailable();
	const bytes = Buffer.from(value);
	const result = bytes.toString("ascii");
	if (!Buffer.from(result, "ascii").equals(bytes)) throw unavailable();
	return result;
}

function readFields(columns) {
	return columns
		.flatMap((name) => [
			`typeof("${name}") AS "${name}_type"`,
			`CAST("${name}" AS BLOB) AS "${name}"`,
		])
		.join(",");
}

function normalizeSql(value) {
	return value.replace(/\s+/g, " ").trim();
}

function destroyCapability(capability, state) {
	state.closed = true;
	fillBytes.call(state.key, 0);
	capabilities.delete(capability);
}

function stateFor(capability, allowOperationalV2 = false) {
	const state = capabilities.get(capability);
	if (!state || state.closed) throw unavailable();
	if (state.operationalOrderedSpoolJournalV2 && !allowOperationalV2) {
		destroyCapability(capability, state);
		throw unavailable();
	}
	return state;
}

function assertFixtureEnvironment() {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
}

function isIdleDatabase(db) {
	try {
		return Boolean(db) && db.isTransaction === false;
	} catch {
		return false;
	}
}

function fence(state) {
	requireSynchronousGuard(state.assertFence(), "external journal unavailable");
	if (state.closed) throw unavailable();
}

function domain(state) {
	return state.operationalOrderedSpoolJournalV2
		? "posta/freshness-journal/ordered-operational/v2"
		: state.mainCheckpointV2Format
			? "posta/freshness-journal/main/incremental/v2"
		: state.resourceKind === "main"
			? "posta/freshness-journal/main/v1"
			: state.orderedSpool
				? "posta/freshness-journal/ordered-candidate/v1"
				: "posta/freshness-journal/v1";
}

function derive(state, entry) {
	return createHmac("sha256", state.key)
		.update(
			frame([
				domain(state),
				state.installationId,
				state.storeId,
				state.generationId,
				state.epochId,
				state.policyVersion,
				entry.previousCommitment,
				entry.operationId,
				entry.operationType,
				entry.position,
				entry.version,
				entry.snapshot,
			]),
		)
		.digest("hex");
}

function snapshot(state) {
	const options = {
		db: state.db,
		installationId: state.installationId,
		storeId: state.storeId,
		generationId: state.generationId,
		epochId: state.epochId,
		policyVersion: state.policyVersion,
		integrityKey: state.key,
		assertFence: () => fence(state),
		maxRows: state.maxRows,
		maxBytes: state.maxBytes,
	};
	if (state.mainCheckpointV2) {
		assertMainCheckpointV2Gateway(state.mainCheckpointV2, options);
		const result = verifyMainCheckpointV2GatewayReadSet(state.mainCheckpointV2);
		if (result.version !== 2 || result.protocol !== "POSTA_MAIN_CHECKPOINT_V2" || result.clean !== false || !hash.test(result.commitment)) throw unavailable();
		return Promise.resolve(result.commitment);
	}
	const checked = (result) => {
		if (
			result.version !==
				(state.operationalOrderedSpoolJournalV2
					? 4
					: state.resourceKind === "spool"
						? state.orderedSpool
							? 3
							: 2
						: 1) ||
			(state.operationalOrderedSpoolJournalV2 &&
				result.protocol !== "OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2") ||
			result.clean !== false ||
			!hash.test(result.commitment)
		)
			throw unavailable();
		return result.commitment;
	};
	if (state.operationalOrderedSpoolJournalV2)
		return computeOperationalOrderedSpoolCommitmentV2Async(
			state.operationalV2Runtime
				? prepareOperationalOrderedSpoolCheckpointV2ContextRuntime(options)
				: prepareOperationalOrderedSpoolCheckpointV2ContextFixture(options),
		).then(checked);
	if (state.orderedSpool)
		return computeCandidateOrderedSpoolCommitmentAsync(options).then(checked);
	return state.resourceKind === "spool"
		? checked(computeSpoolCommitment(options))
		: computeMainCommitmentAsync(options).then(checked);
}

export function createFreshnessJournalVerifier(input) {
	const config = capture(input, configFields);
	const genesisInput = capture(config.genesis, genesisFields);
	if (genesisFields.some((field) => typeof genesisInput[field] !== "string"))
		throw unavailable();
	const genesis = Object.freeze(
		Object.fromEntries(
			genesisFields.map((field) => [field, genesisInput[field]]),
		),
	);
	decimal(genesis.position);
	decimal(genesis.version);
	if (
		!isIdleDatabase(config.db) ||
		![
			config.installationId,
			config.storeId,
			config.generationId,
			config.epochId,
			config.policyVersion,
		].every((value) => typeof value === "string" && id.test(value)) ||
		!hash.test(genesis.commitment) ||
		!hash.test(genesis.snapshot) ||
		!Number.isSafeInteger(config.maxRows) ||
		config.maxRows < 0 ||
		!Number.isSafeInteger(config.maxBytes) ||
		config.maxBytes < 1 ||
		!Number.isSafeInteger(config.maxJournalEntries) ||
		config.maxJournalEntries < 1 ||
		!["main", "spool"].includes(config.resourceKind) ||
		typeof config.orderedSpool !== "boolean" ||
		(config.orderedSpool && config.resourceKind !== "spool") ||
		typeof config.assertFence !== "function"
	)
		throw unavailable();
	const key = copyKey(config.integrityKey);
	const identity = Object.freeze({
		installationId: config.installationId,
		storeId: config.storeId,
		generationId: config.generationId,
		epochId: config.epochId,
		policyVersion: config.policyVersion,
		resourceKind: config.resourceKind,
		orderedSpool: config.orderedSpool,
	});
	const capability = Object.freeze(Object.create(null));
	capabilities.set(capability, {
		db: config.db,
		installationId: config.installationId,
		storeId: config.storeId,
		generationId: config.generationId,
		epochId: config.epochId,
		policyVersion: config.policyVersion,
		maxRows: config.maxRows,
		maxBytes: config.maxBytes,
		maxJournalEntries: config.maxJournalEntries,
		resourceKind: config.resourceKind,
		orderedSpool: config.orderedSpool,
		assertFence: config.assertFence,
		identity,
		genesis,
		key,
		closed: false,
	});
	return capability;
}

// Separate internal issuer: legacy plain configs cannot reinterpret V1 as V2.
// The gateway has audited its installed tree against an explicitly supplied
// anchor root and remains bound to this exact private connection and identity.
export function createMainCheckpointV2JournalVerifier(input, gateway) {
	const config = capture(input, configFields);
	if (config.resourceKind !== "main" || config.orderedSpool !== false) throw unavailable();
	assertMainCheckpointV2Gateway(gateway, config);
	const capability = createMainCheckpointV2JournalHeadVerifier(config);
	capabilities.get(capability).mainCheckpointV2 = gateway;
	return capability;
}

export function createMainCheckpointV2JournalHeadVerifier(input) {
	const config = capture(input, configFields);
	if (config.resourceKind !== "main" || config.orderedSpool !== false) throw unavailable();
	const capability = createFreshnessJournalVerifier(config);
	capabilities.get(capability).mainCheckpointV2Format = true;
	return capability;
}

// Plain-input fixture issuer for local tests only. It does not establish key,
// database, filesystem, installer or lineage provenance. A future operational
// issuer must bind those facts without accepting this plain-input interface.
// The candidate verifier cannot opt into this mode: the internal brand is
// consumed once and is bound only to checkpoint V2.
function assertOperationalColdIssuerEnvironment() {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.CREDENTIALS_DIRECTORY !==
			"/run/credentials/posta-coordinator-recovery-generation-genesis-cold-v2.service" ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 2
	)
		throw unavailable();
}

function assertOperationalRuntimeIssuerEnvironment() {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.POSTA_INTAKE_ROLE !== "coordinator" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.CREDENTIALS_DIRECTORY !==
			"/run/credentials/posta-intake-coordinator.service" ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 1
	)
		throw unavailable();
}

function prepareOperationalOrderedSpoolJournalV2ValidationInternal(
	input,
	extra,
	mode,
) {
	let key;
	try {
		if (mode === "fixture") assertFixtureEnvironment();
		else if (mode === "cold") assertOperationalColdIssuerEnvironment();
		else assertOperationalRuntimeIssuerEnvironment();
		if (extra.length !== 0) throw unavailable();
		const config = capture(input, operationalV2ConfigFields);
		const genesisInput = capture(config.genesis, genesisFields);
		if (genesisFields.some((field) => typeof genesisInput[field] !== "string"))
			throw unavailable();
		const genesis = Object.freeze(
			Object.fromEntries(
				genesisFields.map((field) => [field, genesisInput[field]]),
			),
		);
		decimal(genesis.position);
		decimal(genesis.version);
		if (
			genesis.position !== "0" ||
			!isIdleDatabase(config.db) ||
			!(config.db instanceof DatabaseSync) ||
			utilTypes.isProxy(config.db) ||
			![
				config.installationId,
				config.storeId,
				config.generationId,
				config.epochId,
				config.policyVersion,
			].every((value) => typeof value === "string" && id.test(value)) ||
			!hash.test(genesis.commitment) ||
			!hash.test(genesis.snapshot) ||
			!Number.isSafeInteger(config.maxRows) ||
			config.maxRows < 0 ||
			!Number.isSafeInteger(config.maxBytes) ||
			config.maxBytes < 1 ||
			!Number.isSafeInteger(config.maxJournalEntries) ||
			config.maxJournalEntries < 1 ||
			typeof config.assertFence !== "function" ||
			utilTypes.isProxy(config.assertFence)
		)
			throw unavailable();
		key = copyKey(config.integrityKey);
		const identity = Object.freeze({
			installationId: config.installationId,
			storeId: config.storeId,
			generationId: config.generationId,
			epochId: config.epochId,
			policyVersion: config.policyVersion,
			resourceKind: "spool",
			orderedSpool: true,
			journalProtocol: "OPERATIONAL_ORDERED_SPOOL_JOURNAL_V2",
		});
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, {
			db: config.db,
			installationId: config.installationId,
			storeId: config.storeId,
			generationId: config.generationId,
			epochId: config.epochId,
			policyVersion: config.policyVersion,
			maxRows: config.maxRows,
			maxBytes: config.maxBytes,
			maxJournalEntries: config.maxJournalEntries,
			resourceKind: "spool",
			orderedSpool: true,
			operationalOrderedSpoolJournalV2: true,
			operationalV2Fixture: mode === "fixture",
			operationalV2Runtime: mode === "runtime",
			assertFence: config.assertFence,
			identity,
			genesis,
			key,
			used: false,
			closed: false,
		});
		key = undefined;
		return capability;
	} catch {
		if (key) fillBytes.call(key, 0);
		throw unavailable();
	}
}

export function prepareOperationalOrderedSpoolJournalV2ValidationFixture(
	input,
	...extra
) {
	return prepareOperationalOrderedSpoolJournalV2ValidationInternal(
		input,
		extra,
		"fixture",
	);
}

// Zero-argument, process-bound issuer used only by the manual generation-
// genesis cold-reopen unit. It grants no authority and is consumed before a
// caller can present the operational journal configuration.
export function issueOperationalOrderedSpoolJournalV2ColdValidation(
	...unexpected
) {
	try {
		assertOperationalColdIssuerEnvironment();
		if (unexpected.length !== 0) throw unavailable();
		const issuer = Object.freeze(Object.create(null));
		operationalColdIssuers.set(issuer, true);
		return issuer;
	} catch {
		throw unavailable();
	}
}

export function prepareOperationalOrderedSpoolJournalV2ColdValidation(
	issuer,
	input,
	...extra
) {
	if (!operationalColdIssuers.get(issuer)) throw unavailable();
	operationalColdIssuers.delete(issuer);
	return prepareOperationalOrderedSpoolJournalV2ValidationInternal(
		input,
		extra,
		"cold",
	);
}

// Internal runtime issuer for the fixed coordinator unit. Callers cannot
// choose its unit, credential directory or database path; checkpoint issuance
// repeats those bindings before reading the journal.
export function prepareOperationalOrderedSpoolJournalV2RuntimeValidation(
	input,
	...extra
) {
	return prepareOperationalOrderedSpoolJournalV2ValidationInternal(
		input,
		extra,
		"runtime",
	);
}

// Dedicated V3 issuer. It accepts only the next entry on the selected MAIN
// and never broadens the verifier used by other writers.
export function deriveOwnerRevisionJournalEntry(capability,permit,input) {
  const state = stateFor(capability);
  const entry = capture(input,entryFields);
  fence(state);
  const {db} = state;
  const selection = assertOwnerRevisionJournalEntry(permit,state.identity,entry);
  if (!state.mainCheckpointV2Format || state.resourceKind !== 'main' || state.orderedSpool ||
      !(db instanceof DatabaseSync) || !db.isTransaction || db.prepare('PRAGMA query_only').get().query_only !== 1 ||
      typeof entry.snapshot !== 'string' || !hash.test(entry.snapshot) ||
      classifyRevisionIdentityBusinessCatalogueV2(db) !== '0019' ||
      state.identity.policyVersion !== selection.archive.policyVersion) throw unavailable();
  const file = lstatSync(db.prepare('PRAGMA database_list').get().file,{bigint:true});
  if (!file.isFile() || file.nlink !== 1n || String(file.dev) !== selection.activeMainDev ||
      String(file.ino) !== selection.activeMainIno) throw unavailable();
  const head = db.prepare('SELECT * FROM main.posta_freshness_head WHERE singleton=1').get();
  if (head.commitment !== entry.previousCommitment || BigInt(head.version)+2n !== BigInt(entry.version) ||
      BigInt(head.position)+1n !== BigInt(entry.position)) throw unavailable();
  const result = derive(state,entry);
  fence(state);
  return result;
}

export function deriveFreshnessJournalEntryCommitment(capability, input) {
	const state = stateFor(capability);
	const captured = capture(input, entryFields);
	const entry = Object.fromEntries(
		entryFields.map((field) => [field, captured[field]]),
	);
	if (
		!hash.test(entry.previousCommitment ?? "") ||
		!id.test(entry.operationId ?? "") ||
		!recognisedJournalType(state, entry.operationType) ||
		!hash.test(entry.snapshot ?? "")
	)
		throw unavailable();
	decimal(entry.position);
	decimal(entry.version);
	return derive(state, entry);
}

export function deriveFreshnessJournalSnapshot(capability) {
	try {
		const result = snapshot(stateFor(capability));
		return utilTypes.isPromise(result)
			? Promise.prototype.then.call(result, undefined, () => {
					throw unavailable();
				})
			: result;
	} catch {
		throw unavailable();
	}
}

export function assertFreshnessJournalIntegrityKey(capability, candidateKey) {
	const state = stateFor(capability);
	let candidateCopy;
	try {
		candidateCopy = copyExactCandidateKey(candidateKey);
		if (!timingSafeEqual(state.key, candidateCopy)) throw unavailable();
		return true;
	} finally {
		if (candidateCopy) fillBytes.call(candidateCopy, 0);
	}
}

// Only the full V2 check reads physical receipts. The bootstrap and indexed
// head checks authenticate the chain without projecting business rows.
function verifyRevisionReceipts(state, revisions, inherited) {
	const table = state.db.prepare("SELECT type FROM main.sqlite_schema WHERE name='campaign_revision_receipts'").get();
	if (!table && revisions.size === 0 && inherited.size === 0) return;
	if (table?.type !== "table" || classifyRevisionIdentityBusinessCatalogueV2(state.db) !== "0019")
		throw unavailable();
	for (const [authority, hash] of campaignRevisionReceiptBindings(state.db, state.installationId, state.storeId)) {
		fence(state);
		if (inherited.has(authority)) {
			if (inherited.get(authority) !== hash) throw unavailable();
			inherited.delete(authority);
		} else {
			if (revisions.get(authority) !== campaignRevisionFixtureKind) throw unavailable();
			revisions.delete(authority);
		}
	}
	if (inherited.size !== 0) throw unavailable();
	// A cancellation is terminal precisely when it has no persisted receipt.
	for (const kind of revisions.values()) if (kind === campaignRevisionFixtureKind) throw unavailable();
	fence(state);
}

function inspectJournalState(state, revisions, inherited, ownerRead) {
	const rows = state.db
		.prepare(
			"SELECT name,type,typeof(sql) sql_type,CAST(sql AS BLOB) sql_bytes,tbl_name FROM main.sqlite_schema WHERE name IN ('posta_freshness_head','posta_freshness_log') OR (tbl_name IN ('posta_freshness_head','posta_freshness_log') AND type IN ('trigger','index') AND sql IS NOT NULL)",
		)
		.all();
	const schemaMatches = (row, name, expected) => {
		if (
			row.name !== name ||
			row.tbl_name !== name ||
			row.type !== "table" ||
			row.sql_type !== "text" ||
			!utilTypes.isUint8Array(row.sql_bytes) ||
			typedArrayLength.call(row.sql_bytes) > 4096
		)
			return false;
		try {
			const source = new TextDecoder("utf-8", { fatal: true }).decode(
				row.sql_bytes,
			);
			return (
				!source.includes("\0") &&
				Buffer.from(source).equals(Buffer.from(row.sql_bytes)) &&
				normalizeSql(source) === normalizeSql(expected)
			);
		} catch {
			return false;
		}
	};
	if (
		rows.length !== 2 ||
		!rows.some((row) =>
			schemaMatches(row, "posta_freshness_head", FRESHNESS_JOURNAL_SCHEMA.head),
		) ||
		!rows.some((row) =>
			schemaMatches(row, "posta_freshness_log", FRESHNESS_JOURNAL_SCHEMA.log),
		)
	)
		throw unavailable();
	const headRows = state.db
		.prepare(
			`SELECT singleton,typeof(singleton) AS singleton_type,${readFields(["position", "version", "commitment", "snapshot"])} FROM main.posta_freshness_head`,
		)
		.all();
	if (
		headRows.length !== 1 ||
		headRows[0].singleton_type !== "integer" ||
		headRows[0].singleton !== 1
	)
		throw unavailable();
	const head = Object.fromEntries(
		["position", "version", "commitment", "snapshot"].map((field) => [
			field,
			typedText(headRows[0], field),
		]),
	);
	let current = state.genesis;
	let count = 0;
	let last;
	const fields = [
		"position",
		"version",
		"operation_id",
		"operation_type",
		"prior_commitment",
		"snapshot",
		"commitment",
	];
	const query = `SELECT ${readFields(fields)} FROM main.posta_freshness_log ORDER BY length(CAST(position AS BLOB)),CAST(position AS BLOB)`;
	for (const raw of state.db.prepare(query).iterate()) {
		if (++count > state.maxJournalEntries) throw unavailable();
		fence(state);
		const row = Object.fromEntries(
			fields.map((field) => [field, typedText(raw, field)]),
		);
		if (
			!id.test(row.operation_id) ||
			!(ownerRead ? ownerRead(row.operation_type) : recognisedJournalType(state, row.operation_type)) ||
			!hash.test(row.snapshot) ||
			!hash.test(row.commitment) ||
			row.prior_commitment !== current.commitment ||
			decimal(current.position) >= maxUint64 ||
			decimal(current.version) > maxUint64 - 2n ||
			decimal(row.position) !== decimal(current.position) + 1n ||
			decimal(row.version) !== decimal(current.version) + 2n ||
			(row.operation_type.startsWith("cancel-") &&
				row.snapshot !== current.snapshot)
		)
			throw unavailable();
		const expected = derive(state, {
			previousCommitment: current.commitment,
			operationId: row.operation_id,
			operationType: row.operation_type,
			position: row.position,
			version: row.version,
			snapshot: row.snapshot,
		});
		if (
			!timingSafeEqual(
				Buffer.from(expected, "hex"),
				Buffer.from(row.commitment, "hex"),
			)
		)
			throw unavailable();
		current = {
			position: row.position,
			version: row.version,
			commitment: row.commitment,
			snapshot: row.snapshot,
		};
		// Check every authenticated journal kind, independently of SQLite's ID index.
		if (inherited?.has(row.operation_id)) throw unavailable();
		if (revisions && (row.operation_type === campaignRevisionFixtureKind ||
			row.operation_type === `cancel-${campaignRevisionFixtureKind}`)) {
			if (!hash.test(row.operation_id) || revisions.has(row.operation_id)) throw unavailable();
			revisions.set(row.operation_id, row.operation_type);
		}
		last = row;
	}
	if (Object.keys(current).some((field) => head[field] !== current[field]))
		throw unavailable();
	return Object.freeze({
		head: Object.freeze({ ...head }),
		count,
		last: last ? Object.freeze({ ...last }) : undefined,
	});
}

function sameJournalState(left, right) {
	if (left.count !== right.count) return false;
	for (const field of ["position", "version", "commitment", "snapshot"])
		if (left.head[field] !== right.head[field]) return false;
	if (!left.last || !right.last) return left.last === right.last;
	for (const field of [
		"position",
		"version",
		"operation_id",
		"operation_type",
		"prior_commitment",
		"snapshot",
		"commitment",
	])
		if (left.last[field] !== right.last[field]) return false;
	return true;
}

function inspectFreshnessJournalInternal(
	capability,
	allowOperationalV2 = false,
	ownerRead,
) {
	const state = stateFor(capability, allowOperationalV2);
	if (state.mainCheckpointV2Format && !state.mainCheckpointV2) throw unavailable();
	if (state.db.isTransaction !== true) throw unavailable();
	if (state.operationalOrderedSpoolJournalV2) fence(state);
	// Bounded by maxJournalEntries. Only verified MAIN V2 entries participate.
	const revisions = state.mainCheckpointV2 ? new Map() : undefined;
	const inherited = revisions && inheritedMainRevisionReceipts(state.db, state.genesis.snapshot);
	const initialJournal = inspectJournalState(state, revisions, inherited, ownerRead);
	const checked = (actualSnapshot) => {
		if (state.resourceKind === "main" || state.orderedSpool) {
			fence(state);
			if (state.db.isTransaction !== true) throw unavailable();
		}
		const finalJournal = state.operationalOrderedSpoolJournalV2
			? inspectJournalState(state)
			: initialJournal;
		if (
			(state.operationalOrderedSpoolJournalV2 &&
				!sameJournalState(initialJournal, finalJournal)) ||
			actualSnapshot !== finalJournal.head.snapshot
		)
			throw unavailable();
		if (revisions) verifyRevisionReceipts(state, revisions, inherited);
		return Object.freeze({
			...finalJournal.head,
			count: finalJournal.count,
			last: finalJournal.last,
			identity: state.identity,
			journalVerified: true,
			snapshotVerified: true,
			clean: false,
			authorityCurrent: false,
			authorityHeadVerified: false,
			recoveryValidated: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			send: false,
			productionReady: false,
		});
	};
	const actualSnapshot = snapshot(state);
	return state.resourceKind === "spool" && !state.orderedSpool
		? checked(actualSnapshot)
		: actualSnapshot.then(checked);
}

export function inspectFreshnessJournal(capability) {
	try {
		const result = inspectFreshnessJournalInternal(capability);
		return utilTypes.isPromise(result)
			? Promise.prototype.then.call(result, undefined, () => {
					throw unavailable();
				})
			: result;
	} catch {
		throw unavailable();
	}
}

// Bootstrap-only evidence: authenticate the head/chain before opening the V2
// tree against that root. This deliberately does not verify physical rows,
// grant freshness, select a checkpoint format or authorize any operation. The
// host must subsequently audit the gateway, inspect the complete journal with
// its V2 verifier and compare the remote authority before issuing its context.
export function authenticateMainCheckpointV2JournalHead(capability) {
	return authenticateMainHead(capability);
}

// Read-only, call-local recognition. Neither the verifier state nor the
// commitment issuer acquires a new operation type, even during the audit.
function ownerJournalReader(capability, session, input) {
	const selection = captureOwnerRevisionLiveSelection(input);
	const state = stateFor(capability);
	const {db} = state;
	const guard = () => {
		fence(state);
		assertOwnerRevisionJournalSelection(session, selection);
		if (!state.mainCheckpointV2Format || state.resourceKind !== 'main' || state.orderedSpool ||
			!(db instanceof DatabaseSync) || !db.isTransaction || db.prepare('PRAGMA query_only').get().query_only !== 1 ||
			Object.keys(state.identity).some(field => !['resourceKind','orderedSpool'].includes(field) &&
				state.identity[field] !== selection.archive[field])) throw unavailable();
		const file = lstatSync(db.prepare('PRAGMA database_list').get().file, {bigint:true});
		if (!file.isFile() || file.nlink !== 1n || String(file.dev) !== selection.activeMainDev ||
			String(file.ino) !== selection.activeMainIno || classifyRevisionIdentityBusinessCatalogueV2(db) !== '0019')
			throw unavailable();
	};
	guard();
	return {guard, accepts(value) {
		assertOwnerRevisionJournalSelection(session, selection);
		return ['auth-session','cancel-auth-session',campaignRevisionFixtureKind,
			`cancel-${campaignRevisionFixtureKind}`].includes(value);
	}};
}

export function authenticateOwnerRevisionJournalHead(capability, session, selection) {
	try {
		const read = ownerJournalReader(capability, session, selection);
		const head = authenticateMainHead(capability, read.accepts);
		read.guard();
		return head;
	} catch { throw unavailable(); }
}

export async function inspectOwnerRevisionJournal(capability, session, selection) {
	try {
		const read = ownerJournalReader(capability, session, selection);
		const head = await inspectFreshnessJournalInternal(capability, false, read.accepts);
		read.guard();
		return head;
	} catch { throw unavailable(); }
}

function authenticateMainHead(capability, ownerRead) {
	try {
		const state = stateFor(capability);
		if (!state.mainCheckpointV2Format || state.resourceKind !== "main" || state.orderedSpool || state.db.isTransaction !== true)
			throw unavailable();
		fence(state);
		const result = inspectJournalState(state, undefined, undefined, ownerRead);
		fence(state);
		if (state.db.isTransaction !== true) throw unavailable();
		return Object.freeze({
			...result.head,
			count: result.count,
			last: result.last ? Object.freeze({ ...result.last }) : undefined,
			identity: state.identity,
			journalVerified: true,
			snapshotVerified: false,
			clean: false,
			authorityCurrent: false,
			authorityHeadVerified: false,
			recoveryValidated: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			send: false,
			productionReady: false,
		});
	} catch { throw unavailable(); }
}

// Selection-only evidence. The journal authenticates the global root and the
// gateway checks its persisted root catalogue against it. Physical business
// rows are NOT vouched for here: each selected range/row still needs its own
// proof. Unported domain mutations continue through inspectFreshnessJournal.
export function inspectMainCheckpointV2IndexedHead(capability,expectedGateway) {
	try {
		const state = stateFor(capability);
		if(expectedGateway!==undefined && state.mainCheckpointV2!==expectedGateway)throw unavailable();
		if (!state.mainCheckpointV2 || !state.mainCheckpointV2Format || state.resourceKind !== "main" || state.db.isTransaction !== true)
			throw unavailable();
		const first = inspectJournalState(state);
		const root = computeMainCheckpointV2Gateway(state.mainCheckpointV2);
		fence(state);
		const last = inspectJournalState(state);
		if (state.db.isTransaction !== true || !sameJournalState(first, last) || root.commitment !== last.head.snapshot)
			throw unavailable();
		return Object.freeze({
			...last.head, count: last.count, last: last.last ? Object.freeze({ ...last.last }) : undefined,
			identity: state.identity, journalVerified: true, checkpointRootVerified: true,
			snapshotVerified: false, readSetVerified: false, clean: false,
			authorityCurrent: false, authorityHeadVerified: false, recoveryValidated: false,
			admission: false, ack: false, deletePermitted: false, send: false, productionReady: false,
		});
	} catch { throw unavailable(); }
}

function validateOperationalOrderedSpoolJournalV2Internal(
	capability,
	extra,
	mode,
) {
	const state = capabilities.get(capability);
	if (
		!state ||
		state.closed ||
		state.used ||
		!state.operationalOrderedSpoolJournalV2 ||
		state.operationalV2Fixture !== (mode === "fixture") ||
		state.operationalV2Runtime !== (mode === "runtime")
	)
		return Promise.reject(unavailable());
	state.used = true;
	const close = () => {
		if (!state.closed) {
			state.closed = true;
			fillBytes.call(state.key, 0);
			capabilities.delete(capability);
		}
	};
	try {
		if (mode === "fixture") assertFixtureEnvironment();
		else if (mode === "cold") assertOperationalColdIssuerEnvironment();
		else assertOperationalRuntimeIssuerEnvironment();
		if (extra.length !== 0) throw unavailable();
		const inspected = inspectFreshnessJournalInternal(capability, true);
		return Promise.resolve(inspected).then(
			(result) => {
				close();
				return Object.freeze({
					...result,
					protocol: "OPERATIONAL_ORDERED_SPOOL_JOURNAL_V2",
					checkpointProtocol: "OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2",
					journalDomain: "posta/freshness-journal/ordered-operational/v2",
					genesisShapeValidated: true,
					fixtureOnly: mode === "fixture",
					integrityKeyProvenanceVerified: false,
					lineageVerified: false,
					physicalInstallationVerified: false,
					coldReopenVerified: false,
					clean: false,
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
					production: false,
					productionReady: false,
				});
			},
			() => {
				close();
				throw unavailable();
			},
		);
	} catch {
		close();
		return Promise.reject(unavailable());
	}
}

export function validateOperationalOrderedSpoolJournalV2Fixture(
	capability,
	...extra
) {
	return validateOperationalOrderedSpoolJournalV2Internal(
		capability,
		extra,
		"fixture",
	);
}

export function validateOperationalOrderedSpoolJournalV2ColdValidation(
	capability,
	...extra
) {
	return validateOperationalOrderedSpoolJournalV2Internal(
		capability,
		extra,
		"cold",
	);
}

export function validateOperationalOrderedSpoolJournalV2Runtime(
	capability,
	...extra
) {
	return validateOperationalOrderedSpoolJournalV2Internal(
		capability,
		extra,
		"runtime",
	);
}

export function closeFreshnessJournalVerifier(capability) {
	const state = stateFor(capability, true);
	destroyCapability(capability, state);
}
