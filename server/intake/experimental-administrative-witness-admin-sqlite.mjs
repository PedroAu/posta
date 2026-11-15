// Laboratory-only SQLite persistence for the v2 administrative witness
// ceremony. It deliberately uses new object names and never migrates or
// reinterprets the v1 singleton schema. The caller still needs an independent
// anti-rollback anchor: this local ledger can be restored with its Durable
// Object and is not, by itself, proof of continuity.
import { createHash, KeyObject, verify } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import {
	administrativeWitnessAdminReceiptBytes,
	administrativeWitnessLedgerEntryBytes,
	administrativeWitnessObservationBytes,
	applyVerifiedAdministrativeWitnessAdminCommand,
	authenticateAdministrativeWitnessAdminReplay,
	captureAdministrativeWitnessHead,
	verifyAdministrativeWitnessAdminCommand,
} from "./administrative-witness-admin-command.mjs";
import {
	applyAdministrativeWitnessRequest,
	captureAdministrativeWitnessRequest,
	captureProvisionedAdministrativeWitnessState,
} from "./administrative-witness-state.mjs";
import { serializeAdministrativeWitnessState } from "./experimental-administrative-witness-sqlite.mjs";
import { isOperationalAdministrativeWitnessV2Mode } from "./operational-administrative-witness-v2-mode.mjs";

const unavailable = () =>
	new Error("administrative witness admin sqlite unavailable");
const hashPattern = /^[0-9a-f]{64}$/;
const noncePattern = /^[A-Za-z0-9_-]{43}$/;
const branded = new WeakSet();
const operationalV2Branded = new WeakMap();

export const administrativeWitnessAdminStateTable =
	"posta_administrative_witness_state_v2";
export const administrativeWitnessAdminLedgerTable =
	"posta_administrative_witness_ledger_v2";
export const administrativeWitnessAdminLedgerUpdateTriggerName =
	"posta_administrative_witness_ledger_v2_no_update";
export const administrativeWitnessAdminLedgerDeleteTriggerName =
	"posta_administrative_witness_ledger_v2_no_delete";
export const administrativeWitnessAdminStateSchema = `CREATE TABLE ${administrativeWitnessAdminStateTable}(
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  state_json TEXT NOT NULL,
  head_json TEXT NOT NULL,
  pending_command_digest TEXT,
  pending_nonce TEXT,
  CHECK(
    (pending_command_digest IS NULL AND pending_nonce IS NULL) OR
    (
      typeof(pending_command_digest) = 'text' AND
      length(pending_command_digest) = 64 AND
      pending_command_digest NOT GLOB '*[^0-9a-f]*' AND
      typeof(pending_nonce) = 'text' AND
      length(pending_nonce) = 43 AND
      pending_nonce NOT GLOB '*[^A-Za-z0-9_-]*'
    )
  )
) STRICT`;
export const administrativeWitnessAdminLedgerSchema = `CREATE TABLE ${administrativeWitnessAdminLedgerTable}(
  witness_version TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL,
  nonce TEXT NOT NULL UNIQUE,
  command_digest TEXT NOT NULL UNIQUE,
  entry_json TEXT NOT NULL,
  receipt_json TEXT NOT NULL
) STRICT`;
export const administrativeWitnessAdminLedgerUpdateTrigger = `CREATE TRIGGER ${administrativeWitnessAdminLedgerUpdateTriggerName}
BEFORE UPDATE ON ${administrativeWitnessAdminLedgerTable}
BEGIN
  SELECT RAISE(ABORT, 'immutable witness ledger');
END`;
export const administrativeWitnessAdminLedgerDeleteTrigger = `CREATE TRIGGER ${administrativeWitnessAdminLedgerDeleteTriggerName}
BEFORE DELETE ON ${administrativeWitnessAdminLedgerTable}
BEGIN
  SELECT RAISE(ABORT, 'immutable witness ledger');
END`;

const expectedCatalog = Object.freeze([
	Object.freeze({
		type: "table",
		name: administrativeWitnessAdminLedgerTable,
		tbl_name: administrativeWitnessAdminLedgerTable,
		sql: administrativeWitnessAdminLedgerSchema,
	}),
	Object.freeze({
		type: "table",
		name: administrativeWitnessAdminStateTable,
		tbl_name: administrativeWitnessAdminStateTable,
		sql: administrativeWitnessAdminStateSchema,
	}),
	Object.freeze({
		type: "trigger",
		name: administrativeWitnessAdminLedgerDeleteTriggerName,
		tbl_name: administrativeWitnessAdminLedgerTable,
		sql: administrativeWitnessAdminLedgerDeleteTrigger,
	}),
	Object.freeze({
		type: "trigger",
		name: administrativeWitnessAdminLedgerUpdateTriggerName,
		tbl_name: administrativeWitnessAdminLedgerTable,
		sql: administrativeWitnessAdminLedgerUpdateTrigger,
	}),
]);

const inspectCatalog =
	"SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name";
const selectCurrent = `SELECT state_json, head_json, pending_command_digest, pending_nonce FROM ${administrativeWitnessAdminStateTable} WHERE singleton = 1`;
const selectLedger = `SELECT witness_version, operation_id, nonce, command_digest, entry_json, receipt_json FROM ${administrativeWitnessAdminLedgerTable} ORDER BY length(witness_version), witness_version`;
const insertCurrent = `INSERT INTO ${administrativeWitnessAdminStateTable}(singleton, state_json, head_json, pending_command_digest, pending_nonce) VALUES (1, ?, ?, ?, ?) RETURNING singleton, state_json, head_json, pending_command_digest, pending_nonce`;
const updateCurrent = `UPDATE ${administrativeWitnessAdminStateTable} SET state_json = ?, head_json = ?, pending_command_digest = ?, pending_nonce = ? WHERE singleton = 1 AND state_json = ? AND head_json = ? AND pending_command_digest IS NULL AND pending_nonce IS NULL RETURNING singleton, state_json, head_json, pending_command_digest, pending_nonce`;
const acknowledgeCurrent = `UPDATE ${administrativeWitnessAdminStateTable} SET pending_command_digest = NULL, pending_nonce = NULL WHERE singleton = 1 AND state_json = ? AND head_json = ? AND pending_command_digest = ? AND pending_nonce = ? RETURNING singleton, state_json, head_json, pending_command_digest, pending_nonce`;
const insertLedger = `INSERT INTO ${administrativeWitnessAdminLedgerTable}(witness_version, operation_id, nonce, command_digest, entry_json, receipt_json) VALUES (?, ?, ?, ?, ?, ?) RETURNING witness_version, nonce, command_digest`;

function activeLaboratory() {
	return (
		process.env.NODE_ENV === "test" &&
		!process.env.AWS_LAMBDA_FUNCTION_NAME &&
		!process.env.AWS_LAMBDA_RUNTIME_API &&
		!process.env.LAMBDA_TASK_ROOT
	);
}

function activeMode(mode) {
	return mode === undefined
		? activeLaboratory()
		: isOperationalAdministrativeWitnessV2Mode(mode);
}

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

function rows(cursor) {
	if (!cursor || typeof cursor.toArray !== "function") throw unavailable();
	const value = cursor.toArray();
	if (!Array.isArray(value)) throw unavailable();
	return value;
}

function exactRow(row, fields) {
	return (
		row &&
		Object.getPrototypeOf(row) === Object.prototype &&
		Reflect.ownKeys(row).length === fields.length &&
		fields.every((field) => Object.hasOwn(row, field))
	);
}

// Workerd rowsWritten includes physical index effects and can be cumulative.
// RETURNING identifies the logical row: require exactly one canonical result
// containing every expected value before the transaction may pass.
function writeExactlyOne(storage, query, expected, ...bindings) {
	const fields = Object.keys(expected);
	const returned = rows(storage.sql.exec(query, ...bindings));
	if (
		returned.length !== 1 ||
		!exactRow(returned[0], fields) ||
		fields.some((field) => returned[0][field] !== expected[field])
	)
		throw unavailable();
}

function catalog(storage) {
	return rows(storage.sql.exec(inspectCatalog));
}

export function verifyAdministrativeWitnessAdminSqliteSchema(storage) {
	if (!storage?.sql || typeof storage.sql.exec !== "function")
		throw unavailable();
	const actual = catalog(storage);
	if (actual.length !== expectedCatalog.length) throw unavailable();
	for (let index = 0; index < expectedCatalog.length; index += 1) {
		const row = actual[index];
		const expected = expectedCatalog[index];
		if (
			!exactRow(row, ["type", "name", "tbl_name", "sql"]) ||
			["type", "name", "tbl_name", "sql"].some(
				(field) => row[field] !== expected[field],
			)
		) {
			throw unavailable();
		}
	}
	return true;
}

function createSchema(storage) {
	storage.sql.exec(administrativeWitnessAdminStateSchema);
	storage.sql.exec(administrativeWitnessAdminLedgerSchema);
	storage.sql.exec(administrativeWitnessAdminLedgerUpdateTrigger);
	storage.sql.exec(administrativeWitnessAdminLedgerDeleteTrigger);
	verifyAdministrativeWitnessAdminSqliteSchema(storage);
}

function canonicalCurrent(storage) {
	const currentRows = rows(storage.sql.exec(selectCurrent));
	if (
		currentRows.length !== 1 ||
		!exactRow(currentRows[0], [
			"state_json",
			"head_json",
			"pending_command_digest",
			"pending_nonce",
		]) ||
		typeof currentRows[0].state_json !== "string" ||
		typeof currentRows[0].head_json !== "string" ||
		!(
			(currentRows[0].pending_command_digest === null &&
				currentRows[0].pending_nonce === null) ||
			(hashPattern.test(currentRows[0].pending_command_digest ?? "") &&
				noncePattern.test(currentRows[0].pending_nonce ?? ""))
		)
	) {
		throw unavailable();
	}
	let state;
	let head;
	try {
		state = captureProvisionedAdministrativeWitnessState(
			JSON.parse(currentRows[0].state_json),
		);
		head = captureAdministrativeWitnessHead(
			JSON.parse(currentRows[0].head_json),
		);
	} catch {
		throw unavailable();
	}
	const stateJson = serializeAdministrativeWitnessState(state);
	const headJson = JSON.stringify(head);
	if (
		stateJson !== currentRows[0].state_json ||
		headJson !== currentRows[0].head_json ||
		state.operationId !== head.operationId ||
		state.witnessVersion !== head.witnessVersion ||
		state.authorizationDigest !== head.authorizationDigest ||
		sha256(Buffer.from(stateJson, "utf8")) !== head.stateSha256
	) {
		throw unavailable();
	}
	return Object.freeze({
		state,
		head,
		stateJson,
		headJson,
		pendingCommandDigest: currentRows[0].pending_command_digest,
		pendingNonce: currentRows[0].pending_nonce,
	});
}

function canonicalLedgerRow(row, version, previousLedgerDigest, expected) {
	const fields = [
		"witness_version",
		"operation_id",
		"nonce",
		"command_digest",
		"entry_json",
		"receipt_json",
	];
	if (
		!exactRow(row, fields) ||
		row.witness_version !== version ||
		!hashPattern.test(row.command_digest ?? "") ||
		!noncePattern.test(row.nonce ?? "") ||
		typeof row.entry_json !== "string" ||
		typeof row.receipt_json !== "string"
	) {
		throw unavailable();
	}
	let entry;
	let receipt;
	let entryBytes;
	try {
		entry = JSON.parse(row.entry_json);
		receipt = JSON.parse(row.receipt_json);
		entryBytes = administrativeWitnessLedgerEntryBytes(entry);
		administrativeWitnessAdminReceiptBytes(receipt);
	} catch {
		throw unavailable();
	}
	if (
		JSON.stringify(entry) !== row.entry_json ||
		JSON.stringify(receipt) !== row.receipt_json ||
		entry.witnessVersion !== row.witness_version ||
		entry.operationId !== row.operation_id ||
		entry.nonce !== row.nonce ||
		entry.commandDigest !== row.command_digest ||
		receipt.nonce !== row.nonce ||
		receipt.commandDigest !== row.command_digest ||
		entry.authorityDomainId !== receipt.authorityDomainId ||
		entry.objectId !== receipt.objectId ||
		entry.witnessId !== receipt.witnessId ||
		entry.adminKeyId !== receipt.adminKeyId ||
		entry.observerKeyId !== receipt.observerKeyId ||
		entry.action !== receipt.action ||
		entry.authorityDomainId !== expected.expectedAuthorityDomainId ||
		entry.objectId !== expected.expectedObjectId ||
		entry.witnessId !== expected.expectedWitnessId ||
		entry.adminKeyId !== expected.expectedAdminKeyId ||
		entry.observerKeyId !== expected.expectedObserverKeyId ||
		entry.previousLedgerDigest !== previousLedgerDigest ||
		receipt.head.witnessVersion !== entry.witnessVersion ||
		receipt.head.operationId !== entry.operationId ||
		receipt.head.stateSha256 !== entry.stateSha256 ||
		receipt.head.authorizationDigest !== entry.commandDigest ||
		receipt.head.ledgerDigest !== sha256(entryBytes)
	) {
		throw unavailable();
	}
	return Object.freeze({
		entry: Object.freeze(entry),
		receipt: Object.freeze({
			...receipt,
			head: captureAdministrativeWitnessHead(receipt.head),
		}),
		ledgerDigest: receipt.head.ledgerDigest,
	});
}

function canonicalLedger(storage, current, expected) {
	const ledgerRows = rows(storage.sql.exec(selectLedger));
	if (!current) {
		if (ledgerRows.length !== 0) throw unavailable();
		return { byDigest: new Map(), byNonce: new Map() };
	}
	if (BigInt(ledgerRows.length) !== BigInt(current.head.witnessVersion))
		throw unavailable();
	const byDigest = new Map();
	const byNonce = new Map();
	let previousLedgerDigest = null;
	let last = null;
	for (let index = 0; index < ledgerRows.length; index += 1) {
		const record = canonicalLedgerRow(
			ledgerRows[index],
			(index + 1).toString(),
			previousLedgerDigest,
			expected,
		);
		if (
			byDigest.has(record.entry.commandDigest) ||
			byNonce.has(record.entry.nonce)
		) {
			throw unavailable();
		}
		byDigest.set(record.entry.commandDigest, record);
		byNonce.set(record.entry.nonce, record);
		previousLedgerDigest = record.ledgerDigest;
		last = record;
	}
	if (
		!last ||
		last.entry.stateJson !== current.stateJson ||
		JSON.stringify(last.receipt.head) !== current.headJson
	) {
		throw unavailable();
	}
	return { byDigest, byNonce };
}

function replayRecord(ledger, candidate) {
	const byDigest = ledger.byDigest.get(candidate.commandDigest) ?? null;
	const byNonce = ledger.byNonce.get(candidate.nonce) ?? null;
	if (!byDigest && !byNonce) return null;
	if (
		!byDigest ||
		!byNonce ||
		byDigest !== byNonce ||
		byDigest.entry.commandDigest !== candidate.commandDigest ||
		byDigest.entry.nonce !== candidate.nonce
	) {
		throw unavailable();
	}
	return byDigest;
}

function signature(value) {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(value))
		throw unavailable();
	const bytes = Buffer.from(value, "base64url");
	if (bytes.length !== 64 || bytes.toString("base64url") !== value)
		throw unavailable();
	return bytes;
}

function createAdministrativeWitnessAdminSqlite(options, mode) {
	const input = captureExact(options, [
		"storage",
		"adminPublicKey",
		"observerPublicKey",
		"witnessPublicKey",
		"expectedAuthorityDomainId",
		"expectedObjectId",
		"expectedWitnessId",
		"expectedAdminKeyId",
		"expectedObserverKeyId",
		"maxValidityMs",
		"now",
		"signReceipt",
		"signObservation",
	]);
	if (
		!activeMode(mode) ||
		!input.storage ||
		typeof input.storage !== "object" ||
		typeof input.storage.transactionSync !== "function" ||
		!input.storage.sql ||
		typeof input.storage.sql.exec !== "function" ||
		!(input.witnessPublicKey instanceof KeyObject) ||
		input.witnessPublicKey.type !== "public" ||
		input.witnessPublicKey.asymmetricKeyType !== "ed25519" ||
		typeof input.now !== "function" ||
		typeof input.signReceipt !== "function" ||
		typeof input.signObservation !== "function"
	) {
		throw unavailable();
	}
	let closed = false;
	let busy = false;
	// A fresh instance has not inspected durable state yet. It must not report a
	// clean observation until a transaction has validated the schema, complete
	// ledger and pending-reconciliation marker.
	let uncertain = true;
	const authenticationOptions = (envelope) => ({
		envelope,
		adminPublicKey: input.adminPublicKey,
		observerPublicKey: input.observerPublicKey,
		expectedAuthorityDomainId: input.expectedAuthorityDomainId,
		expectedObjectId: input.expectedObjectId,
		expectedWitnessId: input.expectedWitnessId,
		expectedAdminKeyId: input.expectedAdminKeyId,
		expectedObserverKeyId: input.expectedObserverKeyId,
	});
	const status = () => {
		uncertain = uncertain || !activeMode(mode);
		return Object.freeze({
			closed,
			busy,
			uncertain,
			schemaVersion: 2,
			production: false,
			clean: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			send: false,
		});
	};

	const adapter = Object.freeze({
		async observe(rawRequest) {
			if (!activeMode(mode) || closed || busy) throw unavailable();
			busy = true;
			try {
				const request = captureAdministrativeWitnessRequest(rawRequest);
				if (request.request !== "observe") throw unavailable();
				const committed = input.storage.transactionSync(() => {
					if (!activeMode(mode) || closed) throw unavailable();
					verifyAdministrativeWitnessAdminSqliteSchema(input.storage);
					const current = canonicalCurrent(input.storage);
					// A signed observation while an administrative acknowledgement is
					// pending could be mistaken for reconciliation. Refuse it and leave
					// both the durable marker and the administrative uncertainty intact.
					if (current.pendingCommandDigest !== null) throw unavailable();
					canonicalLedger(input.storage, current, input);
					const applied = applyAdministrativeWitnessRequest({
						current: current.state,
						request,
					});
					if (applied.changed) throw unavailable();
					return Object.freeze({
						observation: Object.freeze({
							format: 2,
							authorityDomainId: input.expectedAuthorityDomainId,
							objectId: input.expectedObjectId,
							witnessId: input.expectedWitnessId,
							observerKeyId: input.expectedObserverKeyId,
							challenge: request.challenge,
							request: "observe",
							operationId: current.state.operationId,
							state: current.state,
							head: current.head,
							production: false,
							clean: false,
							admission: false,
							ack: false,
							deletePermitted: false,
							send: false,
						}),
					});
				});
				if (
					!committed ||
					typeof committed !== "object" ||
					typeof committed.then === "function" ||
					Reflect.ownKeys(committed).length !== 1
				)
					throw unavailable();
				const responseBytes = administrativeWitnessObservationBytes(
					committed.observation,
				);
				const responseSignature = signature(
					await input.signObservation(responseBytes, committed.observation),
				);
				if (
					!responseBytes.equals(
						administrativeWitnessObservationBytes(committed.observation),
					) ||
					!verify(
						null,
						responseBytes,
						input.witnessPublicKey,
						responseSignature,
					) ||
					!activeMode(mode) ||
					closed
				)
					throw unavailable();
				return Object.freeze({
					observation: committed.observation,
					signature: responseSignature.toString("base64url"),
					production: false,
					clean: false,
					admission: false,
					ack: false,
					deletePermitted: false,
					send: false,
				});
			} catch {
				throw unavailable();
			} finally {
				busy = false;
			}
		},
		async execute(rawEnvelope) {
			if (!activeMode(mode) || closed || busy) throw unavailable();
			busy = true;
			let candidate = null;
			let mutationAttempted = false;
			let acknowledgmentAttempted = false;
			try {
				const envelope = captureExact(rawEnvelope, ["command", "signature"]);
				const authentication = authenticationOptions(envelope);
				candidate =
					authenticateAdministrativeWitnessAdminReplay(authentication);
				if (!activeMode(mode) || closed) throw unavailable();
				const now = input.now();
				if (!Number.isSafeInteger(now) || !activeMode(mode) || closed)
					throw unavailable();
				if (!activeMode(mode) || closed) throw unavailable();
				const committed = input.storage.transactionSync(() => {
					if (!activeMode(mode) || closed) throw unavailable();
					let objects = catalog(input.storage);
					let created = false;
					if (candidate.action === "genesis" && objects.length === 0) {
						createSchema(input.storage);
						objects = catalog(input.storage);
						created = true;
					}
					if (objects.length !== expectedCatalog.length) throw unavailable();
					verifyAdministrativeWitnessAdminSqliteSchema(input.storage);
					let current = null;
					const stateRows = rows(input.storage.sql.exec(selectCurrent));
					if (stateRows.length > 0) current = canonicalCurrent(input.storage);
					else if (candidate.action !== "genesis" || !created)
						throw unavailable();
					const ledger = canonicalLedger(input.storage, current, input);
					const replay = replayRecord(ledger, candidate);
					if (current && current.pendingCommandDigest !== null) {
						uncertain = true;
						if (
							!replay ||
							candidate.commandDigest !== current.pendingCommandDigest ||
							candidate.nonce !== current.pendingNonce
						) {
							throw unavailable();
						}
						if (!activeMode(mode) || closed) throw unavailable();
						acknowledgmentAttempted = true;
						writeExactlyOne(
							input.storage,
							acknowledgeCurrent,
							{
								singleton: 1,
								state_json: current.stateJson,
								head_json: current.headJson,
								pending_command_digest: null,
								pending_nonce: null,
							},
							current.stateJson,
							current.headJson,
							current.pendingCommandDigest,
							current.pendingNonce,
						);
						const cleared = canonicalCurrent(input.storage);
						if (
							cleared.stateJson !== current.stateJson ||
							cleared.headJson !== current.headJson ||
							cleared.pendingCommandDigest !== null ||
							cleared.pendingNonce !== null
						) {
							throw unavailable();
						}
						canonicalLedger(input.storage, cleared, input);
						if (!activeMode(mode) || closed) throw unavailable();
						return Object.freeze({
							receipt: replay.receipt,
							replay: true,
							pending: false,
						});
					}
					if (replay) {
						if (!activeMode(mode) || closed) throw unavailable();
						return Object.freeze({
							receipt: replay.receipt,
							replay: true,
							pending: false,
						});
					}
					const capability = verifyAdministrativeWitnessAdminCommand({
						...authentication,
						now,
						maxValidityMs: input.maxValidityMs,
					});
					if (!activeMode(mode) || closed) throw unavailable();
					const applied = applyVerifiedAdministrativeWitnessAdminCommand({
						currentState: current?.state ?? null,
						currentHead: current?.head ?? null,
						capability,
					});
					const stateJson = serializeAdministrativeWitnessState(applied.state);
					const headJson = JSON.stringify(applied.head);
					const entryJson = JSON.stringify(applied.entry);
					const receiptJson = JSON.stringify(applied.receipt);
					administrativeWitnessLedgerEntryBytes(applied.entry);
					administrativeWitnessAdminReceiptBytes(applied.receipt);
					if (!activeMode(mode) || closed) throw unavailable();
					mutationAttempted = true;
					writeExactlyOne(
						input.storage,
						insertLedger,
						{
							witness_version: applied.entry.witnessVersion,
							nonce: applied.entry.nonce,
							command_digest: applied.entry.commandDigest,
						},
						applied.entry.witnessVersion,
						applied.entry.operationId,
						applied.entry.nonce,
						applied.entry.commandDigest,
						entryJson,
						receiptJson,
					);
					if (current) {
						writeExactlyOne(
							input.storage,
							updateCurrent,
							{
								singleton: 1,
								state_json: stateJson,
								head_json: headJson,
								pending_command_digest: candidate.commandDigest,
								pending_nonce: candidate.nonce,
							},
							stateJson,
							headJson,
							candidate.commandDigest,
							candidate.nonce,
							current.stateJson,
							current.headJson,
						);
					} else {
						writeExactlyOne(
							input.storage,
							insertCurrent,
							{
								singleton: 1,
								state_json: stateJson,
								head_json: headJson,
								pending_command_digest: candidate.commandDigest,
								pending_nonce: candidate.nonce,
							},
							stateJson,
							headJson,
							candidate.commandDigest,
							candidate.nonce,
						);
					}
					const persisted = canonicalCurrent(input.storage);
					if (
						persisted.stateJson !== stateJson ||
						persisted.headJson !== headJson ||
						persisted.pendingCommandDigest !== candidate.commandDigest ||
						persisted.pendingNonce !== candidate.nonce
					) {
						throw unavailable();
					}
					const persistedLedger = canonicalLedger(
						input.storage,
						persisted,
						input,
					);
					const persistedRecord = replayRecord(persistedLedger, candidate);
					if (
						!persistedRecord ||
						JSON.stringify(persistedRecord.receipt) !== receiptJson ||
						!activeMode(mode) ||
						closed
					) {
						throw unavailable();
					}
					return Object.freeze({
						receipt: applied.receipt,
						replay: false,
						pending: true,
					});
				});
				if (
					!activeMode(mode) ||
					closed ||
					!committed ||
					typeof committed !== "object" ||
					typeof committed.then === "function" ||
					!Object.hasOwn(committed, "receipt") ||
					typeof committed.replay !== "boolean" ||
					typeof committed.pending !== "boolean"
				) {
					throw unavailable();
				}
				const receiptBytes = administrativeWitnessAdminReceiptBytes(
					committed.receipt,
				);
				const receiptSignature = signature(
					await input.signReceipt(receiptBytes, committed.receipt),
				);
				if (
					!receiptBytes.equals(
						administrativeWitnessAdminReceiptBytes(committed.receipt),
					) ||
					!verify(
						null,
						receiptBytes,
						input.witnessPublicKey,
						receiptSignature,
					) ||
					!activeMode(mode) ||
					closed
				) {
					throw unavailable();
				}
				uncertain = committed.pending;
				return Object.freeze({
					receipt: committed.receipt,
					signature: receiptSignature.toString("base64url"),
					replay: committed.replay,
					production: false,
					clean: false,
					admission: false,
					ack: false,
					deletePermitted: false,
					send: false,
				});
			} catch {
				uncertain = uncertain || mutationAttempted || acknowledgmentAttempted;
				throw unavailable();
			} finally {
				busy = false;
			}
		},
		status() {
			return status();
		},
		close() {
			uncertain = uncertain || busy;
			closed = true;
			return status();
		},
	});
	if (mode === undefined) branded.add(adapter);
	else operationalV2Branded.set(adapter, mode);
	return adapter;
}

export function createExperimentalAdministrativeWitnessAdminSqlite(options) {
	return createAdministrativeWitnessAdminSqlite(options, undefined);
}

export function createOperationalV2AdministrativeWitnessAdminSqlite(
	mode,
	options,
) {
	if (!isOperationalAdministrativeWitnessV2Mode(mode)) throw unavailable();
	return createAdministrativeWitnessAdminSqlite(options, mode);
}

export function isExperimentalAdministrativeWitnessAdminSqlite(value) {
	return branded.has(value);
}

export function isOperationalV2AdministrativeWitnessAdminSqlite(mode, value) {
	return (
		isOperationalAdministrativeWitnessV2Mode(mode) &&
		operationalV2Branded.get(value) === mode
	);
}
