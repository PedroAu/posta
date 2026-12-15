import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createNonceAllocator, frame } from "../server/intake/envelope.mjs";
import {
	assertFreshnessJournalIntegrityKey,
	closeFreshnessJournalVerifier,
	createFreshnessJournalVerifier,
	deriveFreshnessJournalEntryCommitment,
	deriveFreshnessJournalSnapshot,
	inspectFreshnessJournal,
} from "../server/intake/freshness-journal-verifier.mjs";
import { FRESHNESS_JOURNAL_SCHEMA } from "../server/intake/journal-schema.mjs";
import { computeSpoolCommitment } from "../server/intake/spool-checkpoint.mjs";
import { initializeManagedSpoolSchema } from "../server/intake/spool-schema.mjs";

const identity = Object.freeze({
	installationId: "installation",
	storeId: "store",
	generationId: "generation",
	epochId: "epoch",
	policyVersion: "policy",
});

function fixture() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
	initializeManagedSpoolSchema(db);
	db.exec("COMMIT");
	createNonceAllocator(db, undefined, "managed").initialize({
		installationId: identity.installationId,
		purpose: "payload",
		epochId: identity.epochId,
		prefix: Buffer.from([1, 2, 3, 4]),
	});
	db.exec(FRESHNESS_JOURNAL_SCHEMA.head);
	db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
	const integrityKey = Buffer.alloc(32, 9);
	db.exec("BEGIN");
	const snapshot = computeSpoolCommitment({
		db,
		...identity,
		integrityKey,
		assertFence: () => {},
		maxRows: 1_000,
		maxBytes: 100_000,
	}).commitment;
	db.exec("ROLLBACK");
	const genesis = Object.freeze({
		position: "0",
		version: "0",
		commitment: "a".repeat(64),
		snapshot,
	});
	db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(
		genesis.position,
		genesis.version,
		genesis.commitment,
		genesis.snapshot,
	);
	const capability = createFreshnessJournalVerifier({
		db,
		...identity,
		integrityKey,
		genesis,
		maxRows: 1_000,
		maxBytes: 100_000,
		maxJournalEntries: 100,
		resourceKind: "spool",
		orderedSpool: false,
		assertFence: () => {},
	});
	return { db, integrityKey, genesis, capability };
}

function appendValidEntry(f) {
	const entry = Object.freeze({
		previousCommitment: f.genesis.commitment,
		operationId: "operation",
		operationType: "checkpoint",
		position: "1",
		version: "2",
		snapshot: f.genesis.snapshot,
	});
	const commitment = deriveFreshnessJournalEntryCommitment(f.capability, entry);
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
	return { entry, commitment };
}

function closeFixture(f) {
	try {
		closeFreshnessJournalVerifier(f.capability);
	} catch {}
	f.integrityKey.fill(0);
	f.db.close();
}

test("journal commitment preserves the executor HMAC domain and owns a key copy", () => {
	const f = fixture();
	try {
		const entry = {
			previousCommitment: f.genesis.commitment,
			operationId: "operation",
			operationType: "checkpoint",
			position: "1",
			version: "2",
			snapshot: f.genesis.snapshot,
		};
		const expected = createHmac("sha256", Buffer.alloc(32, 9))
			.update(
				frame([
					"posta/freshness-journal/v1",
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
		f.integrityKey.fill(0);
		assert.equal(
			deriveFreshnessJournalEntryCommitment(f.capability, entry),
			expected,
		);
		f.db.exec("BEGIN");
		assert.equal(
			deriveFreshnessJournalSnapshot(f.capability),
			f.genesis.snapshot,
		);
		f.db.exec("ROLLBACK");
	} finally {
		closeFixture(f);
	}
});

test("journal commitment preserves main and ordered-spool domain separation", () => {
	const f = fixture();
	const entry = Object.freeze({
		previousCommitment: f.genesis.commitment,
		operationId: "operation",
		operationType: "checkpoint",
		position: "1",
		version: "2",
		snapshot: f.genesis.snapshot,
	});
	const create = (resourceKind, orderedSpool) =>
		createFreshnessJournalVerifier({
			db: f.db,
			...identity,
			integrityKey: f.integrityKey,
			genesis: f.genesis,
			maxRows: 1_000,
			maxBytes: 100_000,
			maxJournalEntries: 100,
			resourceKind,
			orderedSpool,
			assertFence: () => {},
		});
	const main = create("main", false);
	const ordered = create("spool", true);
	const expected = (domain) =>
		createHmac("sha256", f.integrityKey)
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
	try {
		assert.equal(
			deriveFreshnessJournalEntryCommitment(main, entry),
			expected("posta/freshness-journal/main/v1"),
		);
		assert.equal(
			deriveFreshnessJournalEntryCommitment(ordered, entry),
			expected("posta/freshness-journal/ordered-candidate/v1"),
		);
		assert.notEqual(
			deriveFreshnessJournalEntryCommitment(main, entry),
			deriveFreshnessJournalEntryCommitment(ordered, entry),
		);
		const commitments = new Set();
		for (const operationType of ["owner-test-prepare", "owner-test-finish", "cancel-owner-test-prepare", "cancel-owner-test-finish"]) {
			const ownerEntry = { ...entry, operationType };
			commitments.add(deriveFreshnessJournalEntryCommitment(main, ownerEntry));
			for (const spool of [ordered, f.capability])
				assert.throws(() => deriveFreshnessJournalEntryCommitment(spool, ownerEntry));
		}
		assert.equal(commitments.size, 4);
		assert.throws(() => deriveFreshnessJournalEntryCommitment(main, { ...entry, operationType: "owner-test-send" }));
	} finally {
		closeFreshnessJournalVerifier(main);
		closeFreshnessJournalVerifier(ordered);
		closeFixture(f);
	}
});

test("integrity-key assertion compares a private copy and leaves input untouched", () => {
	const f = fixture();
	const matching = new Uint8Array(32).fill(9);
	const mismatch = new Uint8Array(32).fill(8);
	const matchingBefore = matching.slice();
	const mismatchBefore = mismatch.slice();
	try {
		assert.equal(
			assertFreshnessJournalIntegrityKey(f.capability, matching),
			true,
		);
		assert.deepEqual(matching, matchingBefore);
		assert.throws(
			() => assertFreshnessJournalIntegrityKey(f.capability, mismatch),
			/external journal unavailable/,
		);
		assert.deepEqual(mismatch, mismatchBefore);
		assert.equal(
			assertFreshnessJournalIntegrityKey(f.capability, matching),
			true,
		);
	} finally {
		matching.fill(0);
		mismatch.fill(0);
		matchingBefore.fill(0);
		mismatchBefore.fill(0);
		closeFixture(f);
	}
});

test("integrity-key assertion rejects non-exact arrays and a closed capability", () => {
	const f = fixture();
	const exact = new Uint8Array(32).fill(9);
	const aliased = new Uint8Array(new ArrayBuffer(64), 16, 32);
	class CandidateKey extends Uint8Array {}
	const subclass = new CandidateKey(32);
	const proxy = new Proxy(exact, {});
	try {
		for (const candidate of [
			Buffer.alloc(32, 9),
			aliased,
			subclass,
			proxy,
			new Uint8Array(31),
		]) {
			assert.throws(
				() => assertFreshnessJournalIntegrityKey(f.capability, candidate),
				/external journal unavailable/,
			);
		}
		closeFreshnessJournalVerifier(f.capability);
		assert.throws(
			() => assertFreshnessJournalIntegrityKey(f.capability, exact),
			/external journal unavailable/,
		);
		assert.deepEqual(exact, new Uint8Array(32).fill(9));
	} finally {
		exact.fill(0);
		aliased.fill(0);
		subclass.fill(0);
		closeFixture(f);
	}
});

test("journal inspection authenticates the complete chain and exact schema", () => {
	const f = fixture();
	try {
		const { commitment } = appendValidEntry(f);
		f.db.exec("BEGIN");
		const observation = inspectFreshnessJournal(f.capability);
		assert.equal(observation.commitment, commitment);
		assert.equal(observation.count, 1);
		assert.equal(observation.last.operation_id, "operation");
		assert.equal(observation.journalVerified, true);
		assert.equal(observation.snapshotVerified, true);
		assert.deepEqual(observation.identity, {
			...identity,
			resourceKind: "spool",
			orderedSpool: false,
		});
		assert.equal(Object.isFrozen(observation.identity), true);
		assert.equal("db" in observation.identity, false);
		assert.equal("integrityKey" in observation.identity, false);
		f.db.exec("ROLLBACK");

		f.db.exec("CREATE INDEX freshness_extra ON posta_freshness_log(position)");
		f.db.exec("BEGIN");
		assert.throws(
			() => inspectFreshnessJournal(f.capability),
			/external journal unavailable/,
		);
		f.db.exec("ROLLBACK");
	} finally {
		closeFixture(f);
	}
});

test("journal inspection rejects a forged chain and non-canonical uint64 text", () => {
	const f = fixture();
	try {
		appendValidEntry(f);
		f.db.exec("BEGIN");
		f.db
			.prepare("UPDATE posta_freshness_log SET commitment=?")
			.run("b".repeat(64));
		f.db
			.prepare("UPDATE posta_freshness_head SET commitment=? WHERE singleton=1")
			.run("b".repeat(64));
		assert.throws(
			() => inspectFreshnessJournal(f.capability),
			/external journal unavailable/,
		);
		f.db.exec("ROLLBACK");

		f.db.exec("BEGIN");
		f.db.prepare("UPDATE posta_freshness_log SET position='01'").run();
		f.db
			.prepare(
				"UPDATE posta_freshness_head SET position='01' WHERE singleton=1",
			)
			.run();
		assert.throws(
			() => inspectFreshnessJournal(f.capability),
			/external journal unavailable/,
		);
		f.db.exec("ROLLBACK");
	} finally {
		closeFixture(f);
	}
});

test("journal inspection binds the head to protected state and capabilities revoke", () => {
	const f = fixture();
	try {
		f.db.exec("BEGIN");
		f.db.prepare("UPDATE intake_nonce_epochs SET prefix=x'05060708'").run();
		assert.throws(
			() => inspectFreshnessJournal(f.capability),
			/external journal unavailable/,
		);
		f.db.exec("ROLLBACK");

		assert.throws(
			() => inspectFreshnessJournal(Object.freeze(Object.create(null))),
			/external journal unavailable/,
		);
		closeFreshnessJournalVerifier(f.capability);
		assert.throws(
			() =>
				deriveFreshnessJournalEntryCommitment(f.capability, {
					previousCommitment: f.genesis.commitment,
					operationId: "operation",
					operationType: "checkpoint",
					position: "1",
					version: "2",
					snapshot: f.genesis.snapshot,
				}),
			/external journal unavailable/,
		);
	} finally {
		closeFixture(f);
	}
});

test("genesis is canonical text and a closed database fails with the verifier contract", () => {
	const f = fixture();
	let coercions = 0;
	try {
		assert.throws(
			() =>
				createFreshnessJournalVerifier({
					db: f.db,
					...identity,
					integrityKey: Buffer.alloc(32, 9),
					genesis: {
						...f.genesis,
						position: {
							toString() {
								coercions += 1;
								return "0";
							},
						},
					},
					maxRows: 1_000,
					maxBytes: 100_000,
					maxJournalEntries: 100,
					resourceKind: "spool",
					orderedSpool: false,
					assertFence: () => {},
				}),
			/external journal unavailable/,
		);
		assert.equal(coercions, 0);

		f.db.close();
		assert.throws(
			() => inspectFreshnessJournal(f.capability),
			/external journal unavailable/,
		);
		assert.throws(
			() => deriveFreshnessJournalSnapshot(f.capability),
			/external journal unavailable/,
		);
	} finally {
		try {
			closeFreshnessJournalVerifier(f.capability);
		} catch {}
		f.integrityKey.fill(0);
	}
});
