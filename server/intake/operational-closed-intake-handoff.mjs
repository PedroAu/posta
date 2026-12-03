// Test-only closed cutover watermark for the ordered intake spool. It captures
// one caller-owned SQLite snapshot while the caller's fence and drain guard are
// continuously held. It does not prove archive/replay coverage and never grants
// admission, HTTP acknowledgement, SQS deletion, retry, sending or production.
import { createHash } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";
import { verifyOperationalReceiptOrderSchema } from "./operational-receipt-order-verify.mjs";
import { computeCandidateOrderedSpoolCommitment } from "./spool-checkpoint.mjs";

const unavailable = () =>
	new Error("operational closed intake handoff unavailable");
const id = /^[A-Za-z0-9._:-]{1,128}$/;
const hash = /^[a-f0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const max = (1n << 64n) - 1n;
const identityFields = Object.freeze([
	"installationId",
	"tenantId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
]);
const configFields = Object.freeze([
	"db",
	"identity",
	"integrityKey",
	"assertFence",
	"assertNoInflight",
	"maxRows",
	"maxBytes",
]);
const headFields = Object.freeze([
	"position",
	"version",
	"commitment",
	"snapshot",
]);
const capabilities = new WeakMap();
const sessions = new WeakMap();
const coverageCapabilities = new WeakMap();
const coverageSessions = new WeakMap();

function capture(value, fields) {
	try {
		const result = capturePlainData(value, fields);
		if (Object.keys(result).length !== fields.length) throw unavailable();
		return result;
	} catch {
		throw unavailable();
	}
}

function assertFixtureEnvironment() {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
}

function guard(config) {
	requireSynchronousGuard(config.assertFence(), unavailable().message);
	requireSynchronousGuard(config.assertNoInflight(), unavailable().message);
	if (config.db.isTransaction !== true) throw unavailable();
}

function exactHead(db, maxRows, maxBytes) {
	const tables = db
		.prepare(
			"SELECT name FROM main.sqlite_schema WHERE type='table' AND name IN ('posta_freshness_head','posta_freshness_log') ORDER BY name",
		)
		.all();
	if (
		tables.length !== 2 ||
		tables[0].name !== "posta_freshness_head" ||
		tables[1].name !== "posta_freshness_log"
	)
		throw unavailable();
	const rows = db
		.prepare(
			"SELECT singleton,position,version,commitment,snapshot FROM main.posta_freshness_head",
		)
		.all();
	if (rows.length !== 1 || rows[0].singleton !== 1) throw unavailable();
	const head = Object.freeze(
		Object.fromEntries(headFields.map((field) => [field, rows[0][field]])),
	);
	if (
		!decimal.test(head.position ?? "") ||
		!decimal.test(head.version ?? "") ||
		BigInt(head.position) > max ||
		BigInt(head.version) > max ||
		!hash.test(head.commitment ?? "") ||
		!hash.test(head.snapshot ?? "")
	)
		throw unavailable();
	const rowsInOrder = db
		.prepare(
			"SELECT position,version,operation_id,operation_type,prior_commitment,snapshot,commitment FROM main.posta_freshness_log ORDER BY length(CAST(position AS BLOB)),CAST(position AS BLOB)",
		)
		.iterate();
	let previousCommitment;
	let entries = 0;
	let bytes = headFields.reduce(
		(total, field) => total + Buffer.byteLength(head[field], "utf8"),
		0,
	);
	if (bytes > maxBytes) throw unavailable();
	let last;
	for (const row of rowsInOrder) {
		if (entries >= maxRows) throw unavailable();
		const index = entries;
		if (
			!decimal.test(row.position ?? "") ||
			BigInt(row.position) !== BigInt(index + 1) ||
			!decimal.test(row.version ?? "") ||
			BigInt(row.version) > max ||
			!id.test(row.operation_id ?? "") ||
			!id.test(row.operation_type ?? "") ||
			!hash.test(row.prior_commitment ?? "") ||
			!hash.test(row.snapshot ?? "") ||
			!hash.test(row.commitment ?? "") ||
			(previousCommitment !== undefined &&
				row.prior_commitment !== previousCommitment)
		)
			throw unavailable();
		for (const field of [
			"position",
			"version",
			"operation_id",
			"operation_type",
			"prior_commitment",
			"snapshot",
			"commitment",
		]) {
			bytes += Buffer.byteLength(row[field], "utf8");
			if (bytes > maxBytes) throw unavailable();
		}
		previousCommitment = row.commitment;
		last = row;
		entries += 1;
	}
	if (BigInt(head.position) !== BigInt(entries)) throw unavailable();
	if (entries > 0 && headFields.some((field) => last?.[field] !== head[field]))
		throw unavailable();
	return Object.freeze({ ...head, entries });
}

function canonicalBytes(value) {
	return Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
}

function receiptOrderSha256(db, expectedCount, maxRows) {
	if (expectedCount > maxRows) throw unavailable();
	const rows = db
		.prepare(
			"SELECT sequence,typeof(intent_id) intent_type,CAST(intent_id AS BLOB) intent_bytes FROM intake_candidate_receipt_order ORDER BY sequence",
		)
		.all();
	if (rows.length !== expectedCount) throw unavailable();
	const framed = [];
	for (let index = 0; index < rows.length; index += 1) {
		const row = rows[index];
		if (
			row.sequence !== index + 1 ||
			row.intent_type !== "text" ||
			!(row.intent_bytes instanceof Uint8Array)
		)
			throw unavailable();
		let intentId;
		try {
			intentId = new TextDecoder("utf-8", {
				fatal: true,
				ignoreBOM: true,
			}).decode(row.intent_bytes);
		} catch {
			throw unavailable();
		}
		if (
			!id.test(intentId) ||
			intentId.includes("\uFEFF") ||
			!Buffer.from(intentId, "utf8").equals(Buffer.from(row.intent_bytes))
		)
			throw unavailable();
		framed.push([
			String(row.sequence),
			Buffer.from(row.intent_bytes).toString("base64url"),
		]);
	}
	return createHash("sha256")
		.update(
			Buffer.from(
				JSON.stringify([
					"posta/operational-closed-intake-handoff/receipt-order/v1",
					...framed,
				]),
				"utf8",
			),
		)
		.digest("hex");
}

function publicResult(state) {
	return Object.freeze({
		protocol: state.payload.protocol,
		bindingSha256: state.bindingSha256,
		watermarkBytes: Buffer.from(state.bytes),
		identity: state.payload.identity,
		lastAcceptedSequence: state.payload.lastAcceptedSequence,
		acceptedCount: state.payload.acceptedCount,
		spoolHead: state.payload.spoolHead,
		spoolCheckpointSha256: state.payload.spoolCheckpointSha256,
		receiptOrderSha256: state.payload.receiptOrderSha256,
		pendingAtCutover: state.payload.pendingAtCutover,
		appliedAtCutover: state.payload.appliedAtCutover,
		quarantineAtCutover: state.payload.quarantineAtCutover,
		conflictsAtCutover: state.payload.conflictsAtCutover,
		watermarkCaptured: true,
		sourceCoverageVerified: false,
		replayCoverageVerified: false,
		journalAuthenticated: false,
		inflightObservedZero: true,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		retryPermitted: false,
		send: false,
		production: false,
		productionReady: false,
	});
}

export function prepareOperationalClosedIntakeHandoffFixture(input) {
	assertFixtureEnvironment();
	let key;
	try {
		const config = capture(input, configFields);
		const identity = Object.freeze(capture(config.identity, identityFields));
		if (
			identityFields.some((field) => !id.test(identity[field] ?? "")) ||
			!config.db ||
			config.db.isTransaction !== true ||
			typeof config.assertFence !== "function" ||
			typeof config.assertNoInflight !== "function" ||
			!(config.integrityKey instanceof Uint8Array) ||
			config.integrityKey.byteLength !== 32 ||
			!Number.isSafeInteger(config.maxRows) ||
			config.maxRows < 0 ||
			!Number.isSafeInteger(config.maxBytes) ||
			config.maxBytes < 1
		)
			throw unavailable();
		key = Buffer.from(config.integrityKey);
		guard(config);
		const order = verifyOperationalReceiptOrderSchema(config.db);
		guard(config);
		const foreign = config.db
			.prepare(
				"SELECT 1 FROM intake_spool_intents WHERE installation<>? OR tenant<>? OR generation<>? OR policy<>? LIMIT 1",
			)
			.get(
				identity.installationId,
				identity.tenantId,
				identity.generationId,
				identity.policyVersion,
			);
		const counts = config.db
			.prepare(
				`SELECT COUNT(*) total,
				COALESCE(SUM(CASE WHEN state='pending' THEN 1 ELSE 0 END),0) pending,
				COALESCE(SUM(CASE WHEN state='applied' THEN 1 ELSE 0 END),0) applied,
				COALESCE(SUM(CASE WHEN state='quarantine' THEN 1 ELSE 0 END),0) quarantine,
				(SELECT COUNT(*) FROM intake_spool_conflicts) conflicts
				FROM intake_spool_intents`,
			)
			.get();
		if (
			foreign ||
			![
				counts?.total,
				counts?.pending,
				counts?.applied,
				counts?.quarantine,
				counts?.conflicts,
			].every(Number.isSafeInteger) ||
			counts.total !== order.count ||
			counts.pending + counts.applied + counts.quarantine !== counts.total
		)
			throw unavailable();
		guard(config);
		const receiptOrder = receiptOrderSha256(
			config.db,
			order.count,
			config.maxRows,
		);
		guard(config);
		const spoolHead = exactHead(config.db, config.maxRows, config.maxBytes);
		guard(config);
		const checkpoint = computeCandidateOrderedSpoolCommitment({
			db: config.db,
			installationId: identity.installationId,
			storeId: identity.storeId,
			generationId: identity.generationId,
			epochId: identity.epochId,
			policyVersion: identity.policyVersion,
			integrityKey: key,
			assertFence: () => {
				guard(config);
				return true;
			},
			maxRows: config.maxRows,
			maxBytes: config.maxBytes,
		});
		guard(config);
		if (
			checkpoint.version !== 3 ||
			checkpoint.clean !== false ||
			!hash.test(checkpoint.commitment) ||
			spoolHead.snapshot !== checkpoint.commitment
		)
			throw unavailable();
		const payload = Object.freeze({
			version: 1,
			protocol: "OPERATIONAL_CLOSED_INTAKE_HANDOFF_WATERMARK_V1",
			identity,
			lastAcceptedSequence: String(order.lastSequence),
			acceptedCount: String(order.count),
			pendingAtCutover: String(counts.pending),
			appliedAtCutover: String(counts.applied),
			quarantineAtCutover: String(counts.quarantine),
			conflictsAtCutover: String(counts.conflicts),
			spoolHead,
			spoolCheckpointSha256: checkpoint.commitment,
			receiptOrderSha256: receiptOrder,
		});
		const bytes = canonicalBytes(payload);
		const state = Object.freeze({
			payload,
			bytes,
			bindingSha256: createHash("sha256").update(bytes).digest("hex"),
		});
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, { state, used: false });
		return capability;
	} catch {
		throw unavailable();
	} finally {
		key?.fill(0);
	}
}

export function claimOperationalClosedIntakeHandoffFixture(capability) {
	assertFixtureEnvironment();
	const wrapped = capabilities.get(capability);
	if (!wrapped || wrapped.used) throw unavailable();
	wrapped.used = true;
	capabilities.delete(capability);
	const session = Object.freeze(Object.create(null));
	sessions.set(session, wrapped.state);
	return session;
}

export function inspectOperationalClosedIntakeHandoffFixture(session) {
	assertFixtureEnvironment();
	const state = sessions.get(session);
	if (!state) throw unavailable();
	sessions.delete(session);
	return publicResult(state);
}

export function prepareOperationalClosedIntakeCoverageFixture(input) {
	assertFixtureEnvironment();
	let key;
	try {
		const config = capture(input, [
			"handoffSession",
			"db",
			"identity",
			"integrityKey",
			"assertFence",
			"maxRows",
			"maxBytes",
		]);
		const identity = Object.freeze(capture(config.identity, identityFields));
		if (
			identityFields.some((field) => !id.test(identity[field] ?? "")) ||
			!config.db ||
			config.db.isTransaction !== true ||
			typeof config.assertFence !== "function" ||
			!(config.integrityKey instanceof Uint8Array) ||
			config.integrityKey.byteLength !== 32 ||
			!Number.isSafeInteger(config.maxRows) ||
			config.maxRows < 0 ||
			!Number.isSafeInteger(config.maxBytes) ||
			config.maxBytes < 1
		)
			throw unavailable();
		const source = sessions.get(config.handoffSession);
		if (!source) throw unavailable();
		sessions.delete(config.handoffSession);
		if (
			identityFields.some(
				(field) => identity[field] !== source.payload.identity[field],
			)
		)
			throw unavailable();
		key = Buffer.from(config.integrityKey);
		const fence = () => {
			requireSynchronousGuard(config.assertFence(), unavailable().message);
			if (config.db.isTransaction !== true) throw unavailable();
		};
		fence();
		const order = verifyOperationalReceiptOrderSchema(config.db);
		fence();
		const counts = config.db
			.prepare(
				`SELECT COUNT(*) total,
				COALESCE(SUM(CASE WHEN state='pending' THEN 1 ELSE 0 END),0) pending,
				COALESCE(SUM(CASE WHEN state='applied' THEN 1 ELSE 0 END),0) applied,
				COALESCE(SUM(CASE WHEN state='quarantine' THEN 1 ELSE 0 END),0) quarantine,
				(SELECT COUNT(*) FROM intake_spool_conflicts) conflicts,
				(SELECT COUNT(*) FROM intake_spool_intents WHERE installation<>? OR tenant<>? OR generation<>? OR policy<>?) foreign_rows
				FROM intake_spool_intents`,
			)
			.get(
				identity.installationId,
				identity.tenantId,
				identity.generationId,
				identity.policyVersion,
			);
		if (
			![
				counts?.total,
				counts?.pending,
				counts?.applied,
				counts?.quarantine,
				counts?.conflicts,
				counts?.foreign_rows,
			].every(Number.isSafeInteger) ||
			counts.foreign_rows !== 0 ||
			counts.total !== order.count ||
			counts.applied !== counts.total ||
			counts.pending !== 0 ||
			counts.quarantine !== 0 ||
			counts.conflicts !== 0 ||
			String(order.count) !== source.payload.acceptedCount ||
			String(order.lastSequence) !== source.payload.lastAcceptedSequence
		)
			throw unavailable();
		fence();
		const receiptOrder = receiptOrderSha256(
			config.db,
			order.count,
			config.maxRows,
		);
		if (receiptOrder !== source.payload.receiptOrderSha256) throw unavailable();
		fence();
		const checkpoint = computeCandidateOrderedSpoolCommitment({
			db: config.db,
			...identity,
			integrityKey: key,
			assertFence: () => {
				fence();
				return true;
			},
			maxRows: config.maxRows,
			maxBytes: config.maxBytes,
		});
		fence();
		if (
			checkpoint.version !== 3 ||
			checkpoint.clean !== false ||
			!hash.test(checkpoint.commitment)
		)
			throw unavailable();
		const payload = Object.freeze({
			version: 1,
			protocol: "OPERATIONAL_CLOSED_INTAKE_COVERAGE_FIXTURE_V1",
			watermarkBindingSha256: source.bindingSha256,
			identity,
			lastAcceptedSequence: source.payload.lastAcceptedSequence,
			acceptedCount: source.payload.acceptedCount,
			receiptOrderSha256: receiptOrder,
			replayedSpoolCheckpointSha256: checkpoint.commitment,
		});
		const bytes = canonicalBytes(payload);
		const state = Object.freeze({
			payload,
			bytes,
			bindingSha256: createHash("sha256").update(bytes).digest("hex"),
		});
		const capability = Object.freeze(Object.create(null));
		coverageCapabilities.set(capability, state);
		return capability;
	} catch {
		throw unavailable();
	} finally {
		key?.fill(0);
	}
}

export function claimOperationalClosedIntakeCoverageFixture(capability) {
	assertFixtureEnvironment();
	const state = coverageCapabilities.get(capability);
	if (!state) throw unavailable();
	coverageCapabilities.delete(capability);
	const session = Object.freeze(Object.create(null));
	coverageSessions.set(session, state);
	return session;
}

export function inspectOperationalClosedIntakeCoverageFixture(session) {
	assertFixtureEnvironment();
	const state = coverageSessions.get(session);
	if (!state) throw unavailable();
	coverageSessions.delete(session);
	return Object.freeze({
		protocol: state.payload.protocol,
		bindingSha256: state.bindingSha256,
		coverageBytes: Buffer.from(state.bytes),
		watermarkBindingSha256: state.payload.watermarkBindingSha256,
		lastAcceptedSequence: state.payload.lastAcceptedSequence,
		acceptedCount: state.payload.acceptedCount,
		receiptOrderSha256: state.payload.receiptOrderSha256,
		replayedSpoolCheckpointSha256: state.payload.replayedSpoolCheckpointSha256,
		watermarkBound: true,
		receiptOrderCovered: true,
		unresolvedStatesZero: true,
		copyReceiptCoverageVerified: true,
		sourceCoverageVerified: false,
		replayCoverageVerified: false,
		journalAuthenticated: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		retryPermitted: false,
		send: false,
		production: false,
		productionReady: false,
	});
}
