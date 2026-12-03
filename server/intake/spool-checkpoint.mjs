// Authenticated snapshot of the managed spool, not an authority or a fence.
// The caller owns the existing transaction and must hold the real exclusion
// continuously while using this value. It never grants ACK or clean status.
import { createHmac } from "node:crypto";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { requireSynchronousGuard } from "./guard-result.mjs";
import {
	consumeOperationalOrderedSpoolCheckpointV2ContextEngine,
	prepareOperationalOrderedSpoolCheckpointV2ContextFixtureEngine,
	prepareOperationalOrderedSpoolCheckpointV2ContextRuntimeEngine,
} from "./operational-ordered-spool-checkpoint-v2-context-engine.mjs";
import { verifyOperationalReceiptOrderSchema } from "./operational-receipt-order-verify.mjs";
import { verifyManagedSpoolSchema } from "./spool-schema.mjs";
import { verifyCandidateReceiptOrderSchema } from "./spool-sequence-candidate.mjs";

const id = /^[A-Za-z0-9._-]{1,128}$/;
const operationalUnit =
	"posta-coordinator-recovery-generation-v2-materialize.service";
const operationalCredentialDirectory = `/run/credentials/${operationalUnit}`;
const modes = Object.freeze({
	managed: Object.freeze({
		ordered: false,
		domain: "posta/spool-checkpoint/v2",
		version: 2,
	}),
	candidate: Object.freeze({
		ordered: true,
		domain: "posta/spool-checkpoint/ordered-candidate-v1",
		version: 3,
	}),
	operational: Object.freeze({
		ordered: true,
		domain: "posta/spool-checkpoint/ordered/v2",
		version: 4,
		protocol: "OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2",
	}),
});
// Fixed identifiers only: callers cannot choose columns or SQL. Each value is
// read as its SQLite storage class plus its exact bytes, not as a JS string.
// Sorting *all* typed cells avoids relying on nullable SQLite primary keys or
// insertion order. Duplicate rows have identical frames, so ties are harmless.
const tables = Object.freeze([
	["schema", "intake_managed_schema", ["singleton", "version", "checksum"]],
	[
		"intents",
		"intake_spool_intents",
		[
			"id",
			"installation",
			"tenant",
			"generation",
			"kind",
			"policy",
			"delivery",
			"digest",
			"key_id",
			"epoch_id",
			"nonce",
			"ciphertext",
			"tag",
			"created_at",
			"state",
		],
	],
	["conflicts", "intake_spool_conflicts", ["delivery", "detected_at"]],
	[
		"dedup",
		"intake_dedup_key_guards",
		["installation", "key_id", "epoch_id", "verifier", "identity_version"],
	],
	[
		"materials",
		"intake_material_guards",
		["installation", "purpose", "key_id", "epoch_id", "verifier"],
	],
	[
		"nonces",
		"intake_nonce_epochs",
		["installation", "purpose", "epoch", "prefix", "counter", "exhausted"],
	],
]);
const barrierTable = [
	"barrier",
	"intake_recovery_barrier",
	[
		"installation",
		"store_id",
		"store_generation",
		"policy",
		"state",
		"fence_generation",
		"last_attempt",
		"updated_at",
	],
];

function query(table, columns) {
	const read = columns
		.flatMap((column, index) => [
			`typeof("${column}") AS t${index}`,
			`CAST("${column}" AS BLOB) AS v${index}`,
		])
		.join(",");
	const order = columns
		.flatMap((column) => [
			`typeof("${column}") COLLATE BINARY`,
			`CAST("${column}" AS BLOB)`,
		])
		.join(",");
	return `SELECT ${read} FROM main."${table}" ORDER BY ${order}`;
}

/** HMAC covers exact typed cells, table boundaries, row counts and the identity
 * context. `integrityKey` must be a distinct 32-byte checkpoint key provisioned
 * by trusted composition. Caller-provided limits cap work and must be chosen
 * from measured capacity, not defaults hidden inside this primitive.
 *
 * It must run inside the caller's existing SQLite snapshot/transaction. It
 * neither opens nor commits/rolls back the transaction. Snapshot verification
 * does not prove historical completeness, trust of the supplied key, fence,
 * backup freshness, physical durability or source coverage.
 * SQLite may sort/materialize rows before the iterator yields: maxRows and
 * maxBytes bound our streamed frames, not SQLite's pre-sort CPU or memory.
 */
function* steps(
	{
		db,
		installationId,
		storeId,
		generationId,
		epochId,
		policyVersion,
		integrityKey,
		assertFence,
		maxRows,
		maxBytes,
	},
	modeName,
) {
	const mode = modes[modeName];
	if (
		!mode ||
		(modeName === "candidate" && process.env.NODE_ENV === "production")
	)
		throw new Error("checkpoint unavailable");
	if (
		!db ||
		db.isTransaction !== true ||
		![installationId, storeId, generationId, epochId, policyVersion].every(
			(x) => typeof x === "string" && id.test(x),
		) ||
		!(integrityKey instanceof Uint8Array) ||
		integrityKey.byteLength !== 32 ||
		typeof assertFence !== "function" ||
		!Number.isSafeInteger(maxRows) ||
		maxRows < 0 ||
		!Number.isSafeInteger(maxBytes) ||
		maxBytes < 1
	)
		throw new Error("checkpoint unavailable");
	const key = Buffer.from(integrityKey);
	let bytes = 0;
	let rows = 0;
	const hmac = createHmac("sha256", key);
	function fence() {
		requireSynchronousGuard(assertFence(), "checkpoint unavailable");
		if (db.isTransaction !== true) throw new Error("checkpoint unavailable");
	}
	function frame(tag, data) {
		const value = Buffer.isBuffer(data) ? data : Buffer.from(data);
		if (value.length > 0xffffffff || bytes + 5 + value.length > maxBytes)
			throw new Error("checkpoint capacity exceeded");
		const header = Buffer.allocUnsafe(5);
		header.writeUInt8(tag, 0);
		header.writeUInt32BE(value.length, 1);
		hmac.update(header).update(value);
		bytes += 5 + value.length;
	}
	function cell(type, value) {
		if (type === "null" && value === null) return frame(0, Buffer.alloc(0));
		if (!(value instanceof Uint8Array))
			throw new Error("checkpoint value unsupported");
		if (type === "text") return frame(1, Buffer.from(value));
		if (type === "blob") return frame(2, Buffer.from(value));
		if (type === "integer") return frame(3, Buffer.from(value));
		// SQLite's textual formatting of REAL values is not an injective encoding
		// of their binary representation; reject them rather than hash lossily.
		throw new Error("checkpoint value unsupported");
	}
	function* scan(name, table, columns) {
		frame(4, Buffer.from(name));
		let tableRows = 0;
		for (const row of db.prepare(query(table, columns)).iterate()) {
			if (++rows > maxRows) throw new Error("checkpoint capacity exceeded");
			fence();
			frame(5, Buffer.alloc(0));
			for (let index = 0; index < columns.length; index++)
				cell(row[`t${index}`], row[`v${index}`]);
			tableRows++;
			if (rows % 256 === 0) {
				yield;
				fence();
			}
		}
		frame(6, Buffer.from(String(tableRows)));
	}
	try {
		fence();
		if (modeName === "operational") verifyOperationalReceiptOrderSchema(db);
		else if (mode.ordered) verifyCandidateReceiptOrderSchema(db);
		else verifyManagedSpoolSchema(db);
		const check = db.prepare("PRAGMA main.integrity_check(1)").all();
		if (check.length !== 1 || Object.values(check[0])[0] !== "ok")
			throw new Error("checkpoint integrity unavailable");
		// v1 used JS TEXT conversion and must never be interpreted as v2.
		frame(7, Buffer.from(mode.domain));
		for (const value of [
			installationId,
			storeId,
			generationId,
			epochId,
			policyVersion,
		])
			frame(8, Buffer.from(value));
		for (const [name, table, columns] of tables)
			yield* scan(name, table, columns);
		if (mode.ordered)
			yield* scan("receipt-order", "intake_candidate_receipt_order", [
				"sequence",
				"intent_id",
			]);
		const barrier = db
			.prepare(
				"SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='intake_recovery_barrier'",
			)
			.get();
		if (barrier) yield* scan(...barrierTable);
		else frame(9, Buffer.from("barrier-absent"));
		fence();
		return Object.freeze({
			...(mode.protocol ? { protocol: mode.protocol } : {}),
			version: mode.version,
			commitment: hmac.digest("hex"),
			clean: false,
		});
	} catch {
		// Do not expose storage details or sensitive values to public callers.
		throw new Error("checkpoint unavailable");
	} finally {
		key.fill(0);
	}
}

function synchronous(options, mode) {
	const iterator = steps(options, mode);
	let step = iterator.next();
	while (!step.done) step = iterator.next();
	return step.value;
}
export function computeSpoolCommitment(options) {
	return synchronous(options, "managed");
}
// Experimental domain separation; never interpreted as the existing v2 or as
// an externally attested authority. Not connected to receipt or production.
export function computeCandidateOrderedSpoolCommitment(options) {
	return synchronous(options, "candidate");
}
// Candidate only. The owner must hold the same private connection and fence
// across every yield; SQLite integrity checks and sorting can still block.
export async function computeCandidateOrderedSpoolCommitmentAsync(options) {
	const iterator = steps(options, "candidate");
	try {
		let step = iterator.next();
		while (!step.done) {
			await new Promise((resolve) => setImmediate(resolve));
			step = iterator.next();
		}
		return step.value;
	} finally {
		iterator.return();
	}
}

function assertOperationalIdentity() {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.POSTA_TEST_SLICE ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.CREDENTIALS_DIRECTORY !== operationalCredentialDirectory ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 2 ||
		typeof process.getuid !== "function" ||
		typeof process.geteuid !== "function" ||
		typeof process.getgid !== "function" ||
		typeof process.getegid !== "function" ||
		process.getuid() !== process.geteuid() ||
		process.getgid() !== process.getegid() ||
		process.geteuid() <= 0 ||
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
		throw new Error("checkpoint unavailable");
	let stat;
	try {
		stat = lstatSync(operationalCredentialDirectory);
		if (
			realpathSync(operationalCredentialDirectory) !==
				operationalCredentialDirectory ||
			!stat.isDirectory() ||
			![0, process.geteuid()].includes(stat.uid) ||
			![0, process.getegid()].includes(stat.gid) ||
			![0o500, 0o700].includes(stat.mode & 0o777)
		)
			throw new Error("checkpoint unavailable");
		accessSync(operationalCredentialDirectory, constants.R_OK | constants.X_OK);
		try {
			accessSync(operationalCredentialDirectory, constants.W_OK);
		} catch (error) {
			if (["EACCES", "EPERM"].includes(error?.code)) return;
			throw error;
		}
	} catch {
		throw new Error("checkpoint unavailable");
	}
	throw new Error("checkpoint unavailable");
}

// Fixed future recovery identity. Production issuance stays fail-closed until
// its zero-argument loader can bind the opened database, identities, key and
// continuous fence itself. An identity check alone is not provenance.
export function loadOperationalOrderedSpoolCheckpointV2Context(...args) {
	if (args.length !== 0) throw new Error("checkpoint unavailable");
	assertOperationalIdentity();
	throw new Error("checkpoint unavailable");
}

export function prepareOperationalOrderedSpoolCheckpointV2ContextFixture(
	options,
	...extra
) {
	return prepareOperationalOrderedSpoolCheckpointV2ContextFixtureEngine(
		options,
		...extra,
	);
}

// Internal runtime bridge. The engine independently binds the fixed
// coordinator unit, credential directory and spool path before issuing.
export function prepareOperationalOrderedSpoolCheckpointV2ContextRuntime(
	options,
	...extra
) {
	return prepareOperationalOrderedSpoolCheckpointV2ContextRuntimeEngine(
		options,
		...extra,
	);
}

export function computeOperationalOrderedSpoolCommitmentV2(
	capability,
	...extra
) {
	const options =
		consumeOperationalOrderedSpoolCheckpointV2ContextEngine(capability);
	try {
		if (extra.length !== 0) throw new Error("checkpoint unavailable");
		return synchronous(options, "operational");
	} finally {
		options.integrityKey.fill(0);
	}
}

export async function computeOperationalOrderedSpoolCommitmentV2Async(
	capability,
	...extra
) {
	const options =
		consumeOperationalOrderedSpoolCheckpointV2ContextEngine(capability);
	let iterator;
	try {
		if (extra.length !== 0) throw new Error("checkpoint unavailable");
		iterator = steps(options, "operational");
		let step = iterator.next();
		while (!step.done) {
			await new Promise((resolve) => setImmediate(resolve));
			step = iterator.next();
		}
		return step.value;
	} finally {
		iterator?.return();
		options.integrityKey.fill(0);
	}
}

export function operationalOrderedSpoolCheckpointV2ProductionIdentity() {
	return Object.freeze({
		unit: operationalUnit,
		credentialDirectory: operationalCredentialDirectory,
		domain: modes.operational.domain,
		version: modes.operational.version,
		protocol: modes.operational.protocol,
	});
}
