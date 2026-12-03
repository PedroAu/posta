import { createHash } from "node:crypto";
import { grantExplicitConsentInTransaction } from "./consent-ledger.mjs";

const uuid =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function fail(status, message) {
	return Object.assign(new Error(message), { status });
}
function input(args) {
	if (
		![args.tenant, args.actor, args.contact].every(
			(v) => typeof v === "string" && v.length > 0 && v.length <= 128,
		) ||
		!uuid.test(args.operationId || "")
	)
		throw fail(400, "Operação inválida.");
	return args;
}
function checked(db, args) {
	if (
		!db
			.prepare(
				"SELECT 1 FROM users u JOIN contacts c ON c.tenant=u.tenant WHERE u.id=? AND u.tenant=? AND c.id=?",
			)
			.get(args.actor, args.tenant, args.contact)
	)
		throw fail(404, "Operação indisponível.");
	const row = db
		.prepare("SELECT * FROM intake_consent_operations WHERE operation_id=?")
		.get(args.operationId);
	if (
		row &&
		(row.tenant !== args.tenant ||
			row.actor !== args.actor ||
			row.contact !== args.contact)
	)
		throw fail(404, "Operação indisponível.");
	return row;
}
function result(row) {
	return {
		operationId: row.operation_id,
		state: row.state,
		...(row.epoch_id ? { epochId: row.epoch_id } : {}),
	};
}
function transaction(db, callback) {
	if (db.isTransaction !== false) throw fail(503, "Operação indisponível.");
	db.exec("BEGIN IMMEDIATE");
	try {
		const value = callback();
		db.exec("COMMIT");
		return value;
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}
export function closeConsentOperation(db, args) {
	return transaction(db, () => closeConsentOperationInTransaction(db, args));
}
export function closeConsentOperationInTransaction(db, args) {
	input(args);
	if (db.isTransaction !== true) throw fail(503, "Operação indisponível.");
	let row = checked(db, args);
	if (!row) {
		db.prepare(
			"INSERT INTO intake_consent_operations VALUES(?,?,?,?,NULL,'closed',NULL,?)",
		).run(
			args.operationId,
			args.tenant,
			args.contact,
			args.actor,
			new Date().toISOString(),
		);
		row = checked(db, args);
	}
	return result(row);
}
export function inspectConsentOperation(db, args) {
	input(args);
	const row = checked(db, args);
	return row ? result(row) : { operationId: args.operationId, state: "absent" };
}
export function consentOperationPayloadHash(args) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				"consent-operation-v1",
				args.tenant,
				args.actor,
				args.contact,
				args.purpose,
				args.evidence,
			]),
		)
		.digest("hex");
}
export function executeConsentOperation(db, args) {
	return transaction(db, () => executeConsentOperationInTransaction(db, args));
}
export function executeConsentOperationInTransaction(db, args) {
	input(args);
	if (db.isTransaction !== true) throw fail(503, "Operação indisponível.");
	const hash = consentOperationPayloadHash(args);
	const existing = checked(db, args);
	if (existing) {
		if (existing.state !== "closed" && existing.payload_hash !== hash)
			throw fail(409, "Chave vinculada a outro pedido.");
		return result(existing);
	}
	db.prepare(
		"INSERT INTO intake_consent_operations VALUES(?,?,?,?,?,'request',NULL,?)",
	).run(
		args.operationId,
		args.tenant,
		args.contact,
		args.actor,
		hash,
		new Date().toISOString(),
	);
	db.exec("SAVEPOINT posta_grant_operation");
	let state = "completed",
		epoch = null;
	try {
		epoch = grantExplicitConsentInTransaction(db, {
			tenant: args.tenant,
			contact: args.contact,
			actor: args.actor,
			purpose: args.purpose,
			evidence: args.evidence,
			now: new Date(),
		});
		db.exec("RELEASE posta_grant_operation");
	} catch (error) {
		db.exec("ROLLBACK TO posta_grant_operation; RELEASE posta_grant_operation");
		if (
			![
				"Inscrição indisponível",
				"Responsável indisponível",
				"Época imutável",
			].includes(error.message) &&
			!/UNIQUE constraint failed: intake_subscription_epochs/.test(
				error.message,
			)
		)
			throw error;
		state = "rejected";
	}
	db.prepare(
		"UPDATE intake_consent_operations SET state=?,epoch_id=? WHERE operation_id=?",
	).run(state, epoch, args.operationId);
	return result(checked(db, args));
}
