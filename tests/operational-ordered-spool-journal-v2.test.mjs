import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { frame } from "../server/intake/envelope.mjs";
import {
	closeFreshnessJournalVerifier,
	inspectFreshnessJournal,
	prepareOperationalOrderedSpoolJournalV2ValidationFixture,
	validateOperationalOrderedSpoolJournalV2Fixture,
} from "../server/intake/freshness-journal-verifier.mjs";
import { FRESHNESS_JOURNAL_SCHEMA } from "../server/intake/journal-schema.mjs";
import {
	computeCandidateOrderedSpoolCommitment,
	computeOperationalOrderedSpoolCommitmentV2,
	prepareOperationalOrderedSpoolCheckpointV2ContextFixture,
} from "../server/intake/spool-checkpoint.mjs";
import { initializeManagedSpoolSchema } from "../server/intake/spool-schema.mjs";
import {
	appendCandidateReceiptOrder,
	initializeCandidateReceiptOrder,
} from "../server/intake/spool-sequence-candidate.mjs";

const previous = Object.freeze({
	NODE_ENV: process.env.NODE_ENV,
	POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
	AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME,
});

test.before(() => {
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
	delete process.env.AWS_LAMBDA_FUNCTION_NAME;
});

test.after(() => {
	for (const [name, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const identity = Object.freeze({
	installationId: "installation",
	storeId: "spool",
	generationId: "generation-v2",
	epochId: "epoch-v2",
	policyVersion: "policy-v2",
});

function insertIntent(db, intentId) {
	db.prepare(
		"INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
	).run(
		intentId,
		identity.installationId,
		"tenant",
		identity.generationId,
		"unsubscribe",
		identity.policyVersion,
		Buffer.from(`delivery-${intentId}`),
		Buffer.alloc(32, 1),
		"key",
		identity.epochId,
		Buffer.alloc(12, 2),
		Buffer.from("ciphertext"),
		Buffer.alloc(16, 3),
		"2026-12-01T00:00:00.000Z",
		"pending",
	);
	appendCandidateReceiptOrder(db, intentId);
}

function fixture({ candidateSnapshot = false, genesis = {} } = {}) {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
	initializeManagedSpoolSchema(db);
	initializeCandidateReceiptOrder(db);
	insertIntent(db, "intent-1");
	db.exec("COMMIT");
	db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
	const integrityKey = Buffer.alloc(32, 7);
	let held = true;
	const checkpointOptions = {
		db,
		...identity,
		integrityKey,
		assertFence: () => held,
		maxRows: 100,
		maxBytes: 100_000,
	};
	db.exec("BEGIN");
	const operational = computeOperationalOrderedSpoolCommitmentV2(
		prepareOperationalOrderedSpoolCheckpointV2ContextFixture(checkpointOptions),
	);
	const candidate = computeCandidateOrderedSpoolCommitment(checkpointOptions);
	db.exec("ROLLBACK");
	const installedGenesis = Object.freeze({
		position: "0",
		version: "42",
		commitment: "a".repeat(64),
		snapshot: candidateSnapshot ? candidate.commitment : operational.commitment,
		...genesis,
	});
	db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(
		installedGenesis.position,
		installedGenesis.version,
		installedGenesis.commitment,
		installedGenesis.snapshot,
	);
	const options = {
		db,
		...identity,
		integrityKey,
		genesis: installedGenesis,
		maxRows: 100,
		maxBytes: 100_000,
		maxJournalEntries: 100,
		assertFence: () => held,
	};
	return {
		db,
		integrityKey,
		genesis: installedGenesis,
		operational,
		candidate,
		options,
		release: () => {
			held = false;
		},
	};
}

function closeFixture(f) {
	if (f.db.isTransaction) f.db.exec("ROLLBACK");
	f.integrityKey.fill(0);
	f.db.close();
}

function appendEntry(f, domain) {
	const entry = Object.freeze({
		previousCommitment: f.genesis.commitment,
		operationId: "installed-genesis-check",
		operationType: "checkpoint",
		position: "1",
		version: "44",
		snapshot: f.genesis.snapshot,
	});
	const commitment = createHmac("sha256", f.integrityKey)
		.update(
			frame([
				domain,
				identity.installationId,
				identity.storeId,
				identity.generationId,
				identity.epochId,
				identity.policyVersion,
				entry.previousCommitment,
				entry.operationId,
				entry.operationType,
				entry.position,
				entry.version,
				entry.snapshot,
			]),
		)
		.digest("hex");
	f.db
		.prepare("INSERT INTO posta_freshness_log VALUES(?,?,?,?,?,?,?)")
		.run(
			entry.position,
			entry.version,
			entry.operationId,
			entry.operationType,
			entry.previousCommitment,
			entry.snapshot,
			commitment,
		);
	f.db
		.prepare(
			"UPDATE posta_freshness_head SET position=?,version=?,commitment=?,snapshot=? WHERE singleton=1",
		)
		.run(entry.position, entry.version, commitment, entry.snapshot);
}

test("operational journal V2 validates the genesis shape with every gate closed", async () => {
	const f = fixture();
	try {
		assert.equal(
			f.operational.protocol,
			"OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2",
		);
		assert.notEqual(f.operational.commitment, f.candidate.commitment);
		const capability = prepareOperationalOrderedSpoolJournalV2ValidationFixture(
			f.options,
		);
		f.db.exec("BEGIN");
		const result =
			await validateOperationalOrderedSpoolJournalV2Fixture(capability);
		assert.equal(result.protocol, "OPERATIONAL_ORDERED_SPOOL_JOURNAL_V2");
		assert.equal(
			result.checkpointProtocol,
			"OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2",
		);
		assert.equal(
			result.journalDomain,
			"posta/freshness-journal/ordered-operational/v2",
		);
		assert.equal(result.genesisShapeValidated, true);
		assert.equal(Object.hasOwn(result, "genesisCanonical"), false);
		assert.equal(result.fixtureOnly, true);
		assert.equal(result.integrityKeyProvenanceVerified, false);
		assert.equal(result.lineageVerified, false);
		assert.equal(result.physicalInstallationVerified, false);
		assert.equal(result.coldReopenVerified, false);
		assert.equal(result.count, 0);
		assert.equal(result.snapshotVerified, true);
		assert.equal(result.journalVerified, true);
		assert.deepEqual(result.identity, {
			...identity,
			resourceKind: "spool",
			orderedSpool: true,
			journalProtocol: "OPERATIONAL_ORDERED_SPOOL_JOURNAL_V2",
		});
		for (const gate of [
			"clean",
			"authorityCurrent",
			"authorityHeadVerified",
			"recoveryValidated",
			"recoveryPermitted",
			"activationPermitted",
			"admission",
			"ack",
			"deletePermitted",
			"retryPermitted",
			"send",
			"production",
			"productionReady",
		])
			assert.equal(result[gate], false, gate);
		f.db.exec("ROLLBACK");
		await assert.rejects(
			validateOperationalOrderedSpoolJournalV2Fixture(capability),
			/external journal unavailable/,
		);
	} finally {
		closeFixture(f);
	}
});

test("operational journal V2 accepts only its incompatible HMAC domain", async () => {
	for (const [domain, accepted] of [
		["posta/freshness-journal/ordered-operational/v2", true],
		["posta/freshness-journal/ordered-candidate/v1", false],
	]) {
		const f = fixture();
		try {
			appendEntry(f, domain);
			const capability =
				prepareOperationalOrderedSpoolJournalV2ValidationFixture(f.options);
			f.db.exec("BEGIN");
			if (accepted) {
				const result =
					await validateOperationalOrderedSpoolJournalV2Fixture(capability);
				assert.equal(result.count, 1);
				assert.equal(result.last.operation_id, "installed-genesis-check");
			} else {
				await assert.rejects(
					validateOperationalOrderedSpoolJournalV2Fixture(capability),
					/external journal unavailable/,
				);
			}
			f.db.exec("ROLLBACK");
		} finally {
			closeFixture(f);
		}
	}
});

test("operational journal V2 rejects candidate snapshot and consumes failure", async () => {
	const f = fixture({ candidateSnapshot: true });
	try {
		const capability = prepareOperationalOrderedSpoolJournalV2ValidationFixture(
			f.options,
		);
		f.db.exec("BEGIN");
		await assert.rejects(
			validateOperationalOrderedSpoolJournalV2Fixture(capability),
			/external journal unavailable/,
		);
		await assert.rejects(
			validateOperationalOrderedSpoolJournalV2Fixture(capability),
			/external journal unavailable/,
		);
		f.db.exec("ROLLBACK");
	} finally {
		closeFixture(f);
	}
});

test("operational journal V2 brand is consumed by the candidate API", async () => {
	const f = fixture();
	try {
		const capability = prepareOperationalOrderedSpoolJournalV2ValidationFixture(
			f.options,
		);
		f.db.exec("BEGIN");
		assert.throws(
			() => inspectFreshnessJournal(capability),
			/external journal unavailable/,
		);
		await assert.rejects(
			validateOperationalOrderedSpoolJournalV2Fixture(capability),
			/external journal unavailable/,
		);
		f.db.exec("ROLLBACK");
	} finally {
		closeFixture(f);
	}
});

test("operational journal V2 rejects journal drift after validation starts", async () => {
	for (const target of ["head", "log", "schema"]) {
		const f = fixture();
		try {
			if (target === "log")
				appendEntry(f, "posta/freshness-journal/ordered-operational/v2");
			const capability =
				prepareOperationalOrderedSpoolJournalV2ValidationFixture(f.options);
			f.db.exec("BEGIN");
			const pending =
				validateOperationalOrderedSpoolJournalV2Fixture(capability);
			if (target === "head")
				f.db
					.prepare(
						"UPDATE posta_freshness_head SET commitment=? WHERE singleton=1",
					)
					.run("b".repeat(64));
			else if (target === "log")
				f.db
					.prepare(
						"UPDATE posta_freshness_log SET operation_id=? WHERE position='1'",
					)
					.run("drift-after-start");
			else
				f.db.exec(
					"CREATE INDEX drift_after_start ON posta_freshness_log(position)",
				);
			await assert.rejects(pending, /external journal unavailable/);
			f.db.exec("ROLLBACK");
		} finally {
			closeFixture(f);
		}
	}
});

test("operational journal V2 plain-input issuer is fixture-only", () => {
	const f = fixture();
	const before = process.env.NODE_ENV;
	try {
		process.env.NODE_ENV = "production";
		assert.throws(
			() => prepareOperationalOrderedSpoolJournalV2ValidationFixture(f.options),
			/external journal unavailable/,
		);
	} finally {
		process.env.NODE_ENV = before;
		closeFixture(f);
	}
});

test("operational journal V2 requires exact input and canonical position zero", () => {
	const f = fixture();
	let getterCalls = 0;
	try {
		assert.throws(
			() =>
				prepareOperationalOrderedSpoolJournalV2ValidationFixture({
					...f.options,
					genesis: { ...f.genesis, position: "00" },
				}),
			/external journal unavailable/,
		);
		assert.throws(
			() =>
				prepareOperationalOrderedSpoolJournalV2ValidationFixture({
					...f.options,
					unexpected: true,
				}),
			/external journal unavailable/,
		);
		const accessor = Object.defineProperty({ ...f.options }, "storeId", {
			enumerable: true,
			get() {
				getterCalls += 1;
				return identity.storeId;
			},
		});
		assert.throws(
			() => prepareOperationalOrderedSpoolJournalV2ValidationFixture(accessor),
			/external journal unavailable/,
		);
		assert.equal(getterCalls, 0);
	} finally {
		closeFixture(f);
	}
});

test("operational journal V2 rejects a capability revoked before use", async () => {
	const f = fixture();
	try {
		const capability = prepareOperationalOrderedSpoolJournalV2ValidationFixture(
			f.options,
		);
		closeFreshnessJournalVerifier(capability);
		f.db.exec("BEGIN");
		await assert.rejects(
			validateOperationalOrderedSpoolJournalV2Fixture(capability),
			/external journal unavailable/,
		);
		f.db.exec("ROLLBACK");
	} finally {
		closeFixture(f);
	}
});
