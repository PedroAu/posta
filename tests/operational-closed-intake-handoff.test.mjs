import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { FRESHNESS_JOURNAL_SCHEMA } from "../server/intake/journal-schema.mjs";
import {
	claimOperationalClosedIntakeCoverageFixture,
	claimOperationalClosedIntakeHandoffFixture,
	inspectOperationalClosedIntakeCoverageFixture,
	inspectOperationalClosedIntakeHandoffFixture,
	prepareOperationalClosedIntakeCoverageFixture,
	prepareOperationalClosedIntakeHandoffFixture,
} from "../server/intake/operational-closed-intake-handoff.mjs";
import { computeCandidateOrderedSpoolCommitment } from "../server/intake/spool-checkpoint.mjs";
import { initializeManagedSpoolSchema } from "../server/intake/spool-schema.mjs";
import { initializeCandidateReceiptOrder } from "../server/intake/spool-sequence-candidate.mjs";

const previous = {
	NODE_ENV: process.env.NODE_ENV,
	POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
};

test.before(() => {
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
});

test.after(() => {
	for (const [name, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const identity = Object.freeze({
	installationId: "installation",
	tenantId: "tenant",
	storeId: "spool",
	generationId: "generation",
	epochId: "epoch",
	policyVersion: "policy",
});
const key = Buffer.alloc(32, 7);

function insert(db, id, state = "applied", overrides = {}) {
	db.prepare(
		"INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
	).run(
		id,
		overrides.installationId ?? identity.installationId,
		overrides.tenantId ?? identity.tenantId,
		overrides.generationId ?? identity.generationId,
		"unsubscribe",
		overrides.policyVersion ?? identity.policyVersion,
		Buffer.from(`delivery-${id}`),
		Buffer.alloc(32, 1),
		"key",
		"epoch",
		Buffer.alloc(12, 2),
		Buffer.from("ciphertext"),
		Buffer.alloc(16, 3),
		"2026-12-01T00:00:00.000Z",
		"pending",
	);
	const last = db
		.prepare(
			"SELECT COALESCE(MAX(sequence),0) last FROM intake_candidate_receipt_order",
		)
		.get().last;
	db.prepare(
		"INSERT INTO intake_candidate_receipt_order(sequence,intent_id) VALUES(?,?)",
	).run(last + 1, id);
	if (state !== "pending")
		db.prepare("UPDATE intake_spool_intents SET state=? WHERE id=?").run(
			state,
			id,
		);
}

function fixture({
	state = "applied",
	foreign = false,
	empty = false,
	intentId = "intent-1",
} = {}) {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
	initializeManagedSpoolSchema(db);
	initializeCandidateReceiptOrder(db);
	db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
	if (!empty) insert(db, intentId, state, foreign ? { tenantId: "other" } : {});
	const options = {
		db,
		...identity,
		integrityKey: key,
		assertFence: () => true,
		maxRows: 100,
		maxBytes: 100_000,
	};
	const snapshot = computeCandidateOrderedSpoolCommitment(options).commitment;
	db.prepare("INSERT INTO posta_freshness_head VALUES(1,'0','1',?,?)").run(
		"a".repeat(64),
		snapshot,
	);
	let held = true;
	let drained = true;
	return {
		db,
		setHeld(value) {
			held = value;
		},
		setDrained(value) {
			drained = value;
		},
		config: {
			db,
			identity,
			integrityKey: key,
			assertFence: () => held,
			assertNoInflight: () => drained,
			maxRows: 100,
			maxBytes: 100_000,
		},
	};
}

function close(f) {
	if (f.db.isTransaction) f.db.exec("ROLLBACK");
	f.db.close();
}

test("captures a canonical closed watermark and keeps every operational gate closed", () => {
	const f = fixture();
	try {
		const capability = prepareOperationalClosedIntakeHandoffFixture(f.config);
		const session = claimOperationalClosedIntakeHandoffFixture(capability);
		const result = inspectOperationalClosedIntakeHandoffFixture(session);
		assert.equal(result.lastAcceptedSequence, "1");
		assert.equal(result.acceptedCount, "1");
		assert.equal(result.pendingAtCutover, "0");
		assert.equal(result.appliedAtCutover, "1");
		assert.equal(result.quarantineAtCutover, "0");
		assert.equal(result.conflictsAtCutover, "0");
		assert.equal(result.spoolHead.snapshot, result.spoolCheckpointSha256);
		assert.match(result.receiptOrderSha256, /^[a-f0-9]{64}$/);
		assert.equal(
			createHash("sha256").update(result.watermarkBytes).digest("hex"),
			result.bindingSha256,
		);
		assert.deepEqual(JSON.parse(result.watermarkBytes), {
			version: 1,
			protocol: "OPERATIONAL_CLOSED_INTAKE_HANDOFF_WATERMARK_V1",
			identity,
			lastAcceptedSequence: "1",
			acceptedCount: "1",
			pendingAtCutover: "0",
			appliedAtCutover: "1",
			quarantineAtCutover: "0",
			conflictsAtCutover: "0",
			spoolHead: result.spoolHead,
			spoolCheckpointSha256: result.spoolCheckpointSha256,
			receiptOrderSha256: result.receiptOrderSha256,
		});
		for (const gate of [
			"sourceCoverageVerified",
			"replayCoverageVerified",
			"journalAuthenticated",
			"clean",
			"admission",
			"ack",
			"deletePermitted",
			"retryPermitted",
			"send",
			"production",
			"productionReady",
		])
			assert.equal(result[gate], false);
		assert.throws(
			() => claimOperationalClosedIntakeHandoffFixture(capability),
			/unavailable/,
		);
		assert.throws(
			() => inspectOperationalClosedIntakeHandoffFixture(session),
			/unavailable/,
		);
	} finally {
		close(f);
	}
});

test("captures the zero watermark for a drained spool that accepted no ingress", () => {
	const f = fixture({ empty: true });
	try {
		const result = inspectOperationalClosedIntakeHandoffFixture(
			claimOperationalClosedIntakeHandoffFixture(
				prepareOperationalClosedIntakeHandoffFixture(f.config),
			),
		);
		assert.equal(result.lastAcceptedSequence, "0");
		assert.equal(result.acceptedCount, "0");
		assert.equal(result.pendingAtCutover, "0");
		assert.equal(result.appliedAtCutover, "0");
		assert.equal(result.quarantineAtCutover, "0");
		assert.equal(result.conflictsAtCutover, "0");
		assert.equal(result.spoolHead.position, "0");
		assert.equal(result.spoolHead.snapshot, result.spoolCheckpointSha256);
		assert.equal(result.ack, false);
		assert.equal(result.deletePermitted, false);
		assert.equal(result.send, false);
	} finally {
		close(f);
	}
});

test("fails closed before materializing a freshness log beyond maxRows", () => {
	const f = fixture({ empty: true });
	try {
		const snapshot = f.db
			.prepare("SELECT snapshot FROM posta_freshness_head WHERE singleton=1")
			.get().snapshot;
		const commitment = "b".repeat(64);
		f.db.prepare("DELETE FROM posta_freshness_head").run();
		f.db
			.prepare("INSERT INTO posta_freshness_log VALUES(?,?,?,?,?,?,?)")
			.run(
				"1",
				"1",
				"operation-1",
				"cutover",
				"a".repeat(64),
				snapshot,
				commitment,
			);
		f.db
			.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)")
			.run("1", "1", commitment, snapshot);
		assert.throws(
			() =>
				prepareOperationalClosedIntakeHandoffFixture({
					...f.config,
					maxRows: 0,
				}),
			/unavailable/,
		);
	} finally {
		close(f);
	}
});

for (const [name, mutate] of [
	["foreign identity", () => {}],
	["lost fence", (f) => f.setHeld(false)],
	["inflight work", (f) => f.setDrained(false)],
]) {
	test(`fails closed for ${name}`, () => {
		const f = fixture({ foreign: name === "foreign identity" });
		try {
			mutate(f);
			assert.throws(
				() => prepareOperationalClosedIntakeHandoffFixture(f.config),
				/unavailable/,
			);
		} finally {
			close(f);
		}
	});
}

test("captures unresolved states at the cutover boundary without finalizing them", () => {
	for (const [state, expected] of [
		["pending", { pending: "1", applied: "0", quarantine: "0" }],
		["quarantine", { pending: "0", applied: "0", quarantine: "1" }],
	]) {
		const f = fixture({ state });
		try {
			const result = inspectOperationalClosedIntakeHandoffFixture(
				claimOperationalClosedIntakeHandoffFixture(
					prepareOperationalClosedIntakeHandoffFixture(f.config),
				),
			);
			assert.equal(result.pendingAtCutover, expected.pending);
			assert.equal(result.appliedAtCutover, expected.applied);
			assert.equal(result.quarantineAtCutover, expected.quarantine);
			assert.equal(result.clean, false);
			assert.equal(result.replayCoverageVerified, false);
		} finally {
			close(f);
		}
	}
	const conflict = fixture();
	try {
		conflict.db
			.prepare("INSERT INTO intake_spool_conflicts VALUES(?,?)")
			.run(Buffer.from("conflict"), "2026-12-01");
		const snapshot = computeCandidateOrderedSpoolCommitment({
			...conflict.config,
			...identity,
		}).commitment;
		conflict.db
			.prepare("UPDATE posta_freshness_head SET snapshot=?")
			.run(snapshot);
		const result = inspectOperationalClosedIntakeHandoffFixture(
			claimOperationalClosedIntakeHandoffFixture(
				prepareOperationalClosedIntakeHandoffFixture(conflict.config),
			),
		);
		assert.equal(result.conflictsAtCutover, "1");
		assert.equal(result.clean, false);
		assert.equal(result.replayCoverageVerified, false);
	} finally {
		close(conflict);
	}
});

test("rejects receipt gaps, changed snapshots, fake capabilities and production use", () => {
	const f = fixture();
	try {
		f.db.exec("DROP TRIGGER intake_candidate_receipt_delete");
		assert.throws(
			() => prepareOperationalClosedIntakeHandoffFixture(f.config),
			/unavailable/,
		);
	} finally {
		close(f);
	}
	const changed = fixture();
	try {
		changed.db
			.prepare("UPDATE posta_freshness_head SET snapshot=?")
			.run("f".repeat(64));
		assert.throws(
			() => prepareOperationalClosedIntakeHandoffFixture(changed.config),
			/unavailable/,
		);
		assert.throws(
			() => claimOperationalClosedIntakeHandoffFixture(Object.freeze({})),
			/unavailable/,
		);
	} finally {
		close(changed);
	}
	const production = fixture();
	const value = process.env.NODE_ENV;
	try {
		process.env.NODE_ENV = "production";
		try {
			assert.throws(
				() => prepareOperationalClosedIntakeHandoffFixture(production.config),
				/unavailable/,
			);
		} finally {
			close(production);
		}
	} finally {
		process.env.NODE_ENV = value;
	}
});

function coverageConfig(handoffSession, f) {
	return {
		handoffSession,
		db: f.db,
		identity,
		integrityKey: key,
		assertFence: () => true,
		maxRows: 100,
		maxBytes: 100_000,
	};
}

test("binds the cutover watermark to a fully applied copy without opening gates", () => {
	const source = fixture({ state: "pending" });
	const replayed = fixture({ state: "applied" });
	try {
		const handoffSession = claimOperationalClosedIntakeHandoffFixture(
			prepareOperationalClosedIntakeHandoffFixture(source.config),
		);
		const result = inspectOperationalClosedIntakeCoverageFixture(
			claimOperationalClosedIntakeCoverageFixture(
				prepareOperationalClosedIntakeCoverageFixture(
					coverageConfig(handoffSession, replayed),
				),
			),
		);
		assert.equal(result.lastAcceptedSequence, "1");
		assert.equal(result.acceptedCount, "1");
		assert.equal(result.watermarkBound, true);
		assert.equal(result.receiptOrderCovered, true);
		assert.equal(result.unresolvedStatesZero, true);
		assert.equal(result.copyReceiptCoverageVerified, true);
		assert.equal(result.sourceCoverageVerified, false);
		assert.equal(result.replayCoverageVerified, false);
		assert.equal(result.journalAuthenticated, false);
		assert.equal(result.clean, false);
		assert.equal(result.ack, false);
		assert.equal(result.deletePermitted, false);
		assert.equal(result.send, false);
		assert.match(result.receiptOrderSha256, /^[a-f0-9]{64}$/);
		assert.match(result.replayedSpoolCheckpointSha256, /^[a-f0-9]{64}$/);
		assert.equal(
			createHash("sha256").update(result.coverageBytes).digest("hex"),
			result.bindingSha256,
		);
	} finally {
		close(source);
		close(replayed);
	}
});

test("an applied copy with the exact replay barrier cannot establish source coverage", () => {
	const source = fixture({ state: "pending" });
	const replayed = fixture({ state: "applied" });
	const barrier = createHash("sha256")
		.update("posta/private-replay-barrier/v1\0")
		.update(identity.installationId)
		.update("\0")
		.update(identity.tenantId)
		.digest();
	try {
		replayed.db.prepare("INSERT INTO intake_spool_conflicts VALUES(?,?)")
			.run(barrier, "POSTA_INTERNAL_REPLAY_BARRIER_V1");
		const session = claimOperationalClosedIntakeHandoffFixture(
			prepareOperationalClosedIntakeHandoffFixture(source.config),
		);
		assert.throws(
			() => prepareOperationalClosedIntakeCoverageFixture(coverageConfig(session, replayed)),
			/unavailable/,
		);
		assert.equal(replayed.db.prepare("SELECT count(*) n FROM intake_spool_conflicts WHERE delivery=? AND detected_at='POSTA_INTERNAL_REPLAY_BARRIER_V1'").get(barrier).n, 1);
		assert.equal(replayed.db.prepare("SELECT count(*) n FROM intake_spool_intents WHERE state='applied'").get().n, 1);
	} finally {
		close(source);
		close(replayed);
	}
});

test("coverage rejects unresolved, divergent and unbranded copies", () => {
	for (const replayState of ["pending", "quarantine"]) {
		const source = fixture({ state: "pending" });
		const replayed = fixture({ state: replayState });
		try {
			const session = claimOperationalClosedIntakeHandoffFixture(
				prepareOperationalClosedIntakeHandoffFixture(source.config),
			);
			assert.throws(
				() =>
					prepareOperationalClosedIntakeCoverageFixture(
						coverageConfig(session, replayed),
					),
				/unavailable/,
			);
		} finally {
			close(source);
			close(replayed);
		}
	}
	const source = fixture({ state: "pending" });
	const divergent = fixture({ empty: true });
	try {
		const session = claimOperationalClosedIntakeHandoffFixture(
			prepareOperationalClosedIntakeHandoffFixture(source.config),
		);
		assert.throws(
			() =>
				prepareOperationalClosedIntakeCoverageFixture(
					coverageConfig(session, divergent),
				),
			/unavailable/,
		);
		assert.throws(
			() =>
				prepareOperationalClosedIntakeCoverageFixture(
					coverageConfig(Object.freeze({}), divergent),
				),
			/unavailable/,
		);
	} finally {
		close(source);
		close(divergent);
	}
	const sameCountSource = fixture({ state: "pending" });
	const differentOrder = fixture({ state: "applied", intentId: "intent-2" });
	try {
		const session = claimOperationalClosedIntakeHandoffFixture(
			prepareOperationalClosedIntakeHandoffFixture(sameCountSource.config),
		);
		assert.throws(
			() =>
				prepareOperationalClosedIntakeCoverageFixture(
					coverageConfig(session, differentOrder),
				),
			/unavailable/,
		);
	} finally {
		close(sameCountSource);
		close(differentOrder);
	}
});
