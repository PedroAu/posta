// Exact, read-only verification of the receipt-order schema used by the
// closed recovery replay. This module never creates or repairs the candidate
// database. It builds an in-memory reference solely for byte-level comparison.
import { DatabaseSync } from "node:sqlite";
import { FRESHNESS_JOURNAL_SCHEMA } from "./journal-schema.mjs";
import { initializeManagedSpoolSchema } from "./spool-schema.mjs";

const unavailable = () => new Error("operational receipt order unavailable");
const recoveryBarrierSchema =
	"CREATE TABLE intake_recovery_barrier (installation TEXT PRIMARY KEY, store_id TEXT NOT NULL, store_generation TEXT NOT NULL, policy TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('UNCERTAIN','RECONCILING','CHECKPOINTED')), fence_generation TEXT NOT NULL, last_attempt TEXT NOT NULL, updated_at TEXT NOT NULL)";
const schema = Object.freeze([
	`CREATE TABLE intake_candidate_receipt_order (
  sequence INTEGER PRIMARY KEY CHECK(sequence>0 AND sequence<=9007199254740991),
  intent_id TEXT NOT NULL UNIQUE REFERENCES intake_spool_intents(id))`,
	`CREATE TRIGGER intake_candidate_receipt_insert BEFORE INSERT ON intake_candidate_receipt_order
  WHEN NEW.sequence IS NOT (SELECT COALESCE(MAX(sequence),0)+1 FROM intake_candidate_receipt_order)
    OR NOT EXISTS(SELECT 1 FROM intake_spool_intents WHERE id=NEW.intent_id AND state='pending')
  BEGIN SELECT RAISE(ABORT,'Sequência indisponível'); END`,
	"CREATE TRIGGER intake_candidate_receipt_update BEFORE UPDATE ON intake_candidate_receipt_order BEGIN SELECT RAISE(ABORT,'Sequência imutável'); END",
	"CREATE TRIGGER intake_candidate_receipt_delete BEFORE DELETE ON intake_candidate_receipt_order BEGIN SELECT RAISE(ABORT,'Sequência imutável'); END",
]);

function strictText(type, bytes) {
	if (type !== "text" || !(bytes instanceof Uint8Array) || bytes.includes(0))
		throw unavailable();
	let value;
	try {
		value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
			bytes,
		);
	} catch {
		throw unavailable();
	}
	if (
		value.includes("\uFEFF") ||
		!Buffer.from(value, "utf8").equals(Buffer.from(bytes))
	)
		throw unavailable();
	return Buffer.from(bytes).toString("hex");
}

function catalog(db) {
	return db
		.prepare(
			"SELECT typeof(type) tt,CAST(type AS BLOB) tv,typeof(name) nt,CAST(name AS BLOB) nv,typeof(tbl_name) bt,CAST(tbl_name AS BLOB) bv,typeof(sql) st,CAST(sql AS BLOB) sv FROM main.sqlite_schema",
		)
		.all()
		.map((row) => [
			strictText(row.tt, row.tv),
			strictText(row.nt, row.nv),
			strictText(row.bt, row.bv),
			row.st === "null" && row.sv === null ? null : strictText(row.st, row.sv),
		])
		.sort((left, right) =>
			JSON.stringify(left).localeCompare(JSON.stringify(right), "en"),
		);
}

export function verifyOperationalReceiptOrderSchema(db) {
	if (
		!db ||
		db.isTransaction !== true ||
		db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1 ||
		db
			.prepare("PRAGMA database_list")
			.all()
			.some((row) => !["main", "temp"].includes(row.name)) ||
		db.prepare("SELECT 1 FROM temp.sqlite_schema LIMIT 1").get()
	)
		throw unavailable();
	const hasHead = Boolean(
		db
			.prepare(
				"SELECT 1 FROM main.sqlite_schema WHERE name='posta_freshness_head' AND type='table'",
			)
			.get(),
	);
	const hasLog = Boolean(
		db
			.prepare(
				"SELECT 1 FROM main.sqlite_schema WHERE name='posta_freshness_log' AND type='table'",
			)
			.get(),
	);
	if (hasHead !== hasLog) throw unavailable();
	const hasRecoveryBarrier = Boolean(
		db
			.prepare(
				"SELECT 1 FROM main.sqlite_schema WHERE name='intake_recovery_barrier' AND type='table'",
			)
			.get(),
	);
	const reference = new DatabaseSync(":memory:");
	try {
		reference.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
		initializeManagedSpoolSchema(reference);
		for (const statement of schema) reference.exec(statement);
		if (hasRecoveryBarrier) reference.exec(recoveryBarrierSchema);
		if (hasHead)
			reference.exec(
				`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`,
			);
		if (JSON.stringify(catalog(db)) !== JSON.stringify(catalog(reference)))
			throw unavailable();
	} finally {
		if (reference.isTransaction) reference.exec("ROLLBACK");
		reference.close();
	}
	const state = db
		.prepare(
			`SELECT (SELECT COUNT(*) FROM intake_spool_intents) intents,
      (SELECT COUNT(*) FROM intake_candidate_receipt_order) ordered,
      (SELECT COALESCE(MAX(sequence),0) FROM intake_candidate_receipt_order) last,
      (SELECT COUNT(*) FROM intake_candidate_receipt_order o LEFT JOIN intake_spool_intents i ON i.id=o.intent_id WHERE i.id IS NULL) missing`,
		)
		.get();
	if (
		![state.intents, state.ordered, state.last, state.missing].every(
			Number.isSafeInteger,
		) ||
		state.intents !== state.ordered ||
		state.ordered !== state.last ||
		state.missing !== 0
	)
		throw unavailable();
	return Object.freeze({ count: state.intents, lastSequence: state.last });
}
