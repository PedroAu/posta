import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	createAsyncCommitExecutor,
	FRESHNESS_JOURNAL_SCHEMA,
} from "../server/intake/async-commit-executor.mjs";
import { createNonceAllocator } from "../server/intake/envelope.mjs";
import { computeSpoolCommitment } from "../server/intake/spool-checkpoint.mjs";
import { initializeManagedSpoolSchema } from "../server/intake/spool-schema.mjs";

const identity = Object.freeze({
	installationId: "i",
	storeId: "s",
	generationId: "g",
	epochId: "e",
	policyVersion: "p",
});
const integrityKey = Buffer.alloc(32, 9);

function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "posta-transaction-boundary-"));
	const db = new DatabaseSync(join(directory, "spool.sqlite"));
	db.exec("BEGIN IMMEDIATE");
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
	db.exec("BEGIN");
	const snapshot = computeSpoolCommitment({
		db,
		...identity,
		integrityKey,
		assertFence: () => true,
		maxRows: 1000,
		maxBytes: 100000,
	});
	db.exec("ROLLBACK");
	const genesis = {
		position: "0",
		version: "0",
		commitment: "a".repeat(64),
		snapshot: snapshot.commitment,
	};
	db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(
		genesis.position,
		genesis.version,
		genesis.commitment,
		genesis.snapshot,
	);
	const make = (authority) =>
		createAsyncCommitExecutor({
			db,
			authority,
			assertFence: () => true,
			...identity,
			integrityKey,
			genesis,
			maxRows: 1000,
			maxBytes: 100000,
			maxJournalEntries: 100,
			resourceKind: "spool",
		});
	return {
		db,
		path: join(directory, "spool.sqlite"),
		genesis,
		make,
		close() {
			db.close();
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

function baseAuthority(overrides = {}) {
	return {
		async reserve() {
			return { transport: "RESPONSE_RECEIVED" };
		},
		async confirm() {
			return { transport: "RESPONSE_RECEIVED" };
		},
		async observe() {
			return { transport: "RESPONSE_RECEIVED", remoteState: "CONFIRMED" };
		},
		...overrides,
	};
}

async function seedCommittedJournal(f) {
	let phase = "reserve";
	const authority = baseAuthority({
		async observe() {
			if (phase === "reserve")
				return { transport: "RESPONSE_RECEIVED", remoteState: "PREPARED" };
			return { transport: "RESPONSE_RECEIVED", remoteState: "CONFIRMED" };
		},
		async confirm() {
			phase = "confirmed";
			return { transport: "RESPONSE_RECEIVED" };
		},
	});
	const executor = f.make(authority);
	try {
		await executor.run({ db: f.db, phase: "nonce" }, (tx) =>
			tx
				.prepare(
					"SELECT prefix,counter,exhausted FROM intake_nonce_epochs WHERE installation=? AND purpose=? AND epoch=?",
				)
				.get("i", "payload", "e"),
		);
	} finally {
		executor.close();
	}
}

test("recovery preserves a foreign SQLite transaction and withholds acknowledgement", async () => {
	const f = fixture();
	let executor;
	try {
		await seedCommittedJournal(f);
		const authority = baseAuthority({
			async observe() {
				f.db.exec("BEGIN IMMEDIATE");
				f.db
					.prepare(
						"INSERT INTO intake_spool_conflicts(delivery,detected_at) VALUES(?,?)",
					)
					.run(Buffer.alloc(32, 7), "foreign-transaction");
				return { transport: "RESPONSE_RECEIVED", remoteState: "CONFIRMED" };
			},
		});
		executor = f.make(authority);
		await assert.rejects(
			executor.reconcileCommitted(),
			/external recovery uncertain/,
		);
		assert.equal(f.db.isTransaction, true);
		assert.equal(
			f.db
				.prepare(
					"SELECT count(*) AS n FROM intake_spool_conflicts WHERE detected_at='foreign-transaction'",
				)
				.get().n,
			1,
		);
		assert.equal(executor.status().httpAcknowledgementPermitted, false);
	} finally {
		executor?.close();
		if (f.db.isTransaction) f.db.exec("ROLLBACK");
		f.close();
	}
});

test("recovery rejects same-connection drift after an authority await", async () => {
	const f = fixture();
	let executor;
	try {
		await seedCommittedJournal(f);
		const authority = baseAuthority({
			async observe() {
				f.db
					.prepare(
						"INSERT INTO intake_spool_conflicts(delivery,detected_at) VALUES(?,?)",
					)
					.run(Buffer.alloc(32, 8), "same-connection-drift");
				return { transport: "RESPONSE_RECEIVED", remoteState: "CONFIRMED" };
			},
		});
		executor = f.make(authority);
		await assert.rejects(
			executor.reconcileCommitted(),
			/external recovery uncertain/,
		);
		assert.equal(f.db.isTransaction, false);
		assert.equal(
			f.db
				.prepare(
					"SELECT count(*) AS n FROM intake_spool_conflicts WHERE detected_at='same-connection-drift'",
				)
				.get().n,
			1,
		);
		assert.equal(executor.status().httpAcknowledgementPermitted, false);
	} finally {
		executor?.close();
		if (f.db.isTransaction) f.db.exec("ROLLBACK");
		f.close();
	}
});

test("recovery detects an ABA change restored through a second SQLite connection", async () => {
	const f = fixture();
	let executor;
	const second = new DatabaseSync(f.path);
	try {
		await seedCommittedJournal(f);
		const before = f.db
			.prepare(
				"SELECT position,version,commitment,snapshot FROM posta_freshness_head",
			)
			.get();
		const authority = baseAuthority({
			async observe() {
				second.exec("BEGIN IMMEDIATE");
				second
					.prepare(
						"INSERT INTO intake_spool_conflicts(delivery,detected_at) VALUES(?,?)",
					)
					.run(Buffer.alloc(32, 9), "aba-temporary");
				second
					.prepare("DELETE FROM intake_spool_conflicts WHERE detected_at=?")
					.run("aba-temporary");
				second.exec("COMMIT");
				return { transport: "RESPONSE_RECEIVED", remoteState: "CONFIRMED" };
			},
		});
		executor = f.make(authority);
		await assert.rejects(
			executor.reconcileCommitted(),
			/external recovery uncertain/,
		);
		assert.equal(f.db.isTransaction, false);
		assert.deepEqual(
			f.db
				.prepare(
					"SELECT position,version,commitment,snapshot FROM posta_freshness_head",
				)
				.get(),
			before,
		);
		assert.equal(
			f.db.prepare("SELECT count(*) AS n FROM intake_spool_conflicts").get().n,
			0,
		);
		assert.equal(executor.status().httpAcknowledgementPermitted, false);
	} finally {
		executor?.close();
		if (f.db.isTransaction) f.db.exec("ROLLBACK");
		second.close();
		f.close();
	}
});

test("recovery re-observes a discovered operation before claiming cancellation", async () => {
	for (const remoteState of ["UNCERTAIN", "CANCELLING", "CONFIRMED"]) {
		const f = fixture();
		let executor;
		let claims = 0;
		try {
			const operation = {
				operationId: "discovered-before-claim",
				operationType: "nonce",
				expectedVersion: "0",
				previousPosition: "0",
				previousCommitment: f.genesis.commitment,
			};
			const authority = baseAuthority({
				async discoverPrepared() {
					return {
						transport: "RESPONSE_RECEIVED",
						remoteState: "PREPARED",
						operation,
					};
				},
				async observe(request) {
					assert.deepEqual(request, operation);
					assert.equal(f.db.isTransaction, false);
					return { transport: "RESPONSE_RECEIVED", remoteState };
				},
				async claimCancellation() {
					claims++;
					throw new Error("must not claim");
				},
				async finalizeCancellation() {
					throw new Error("must not finalize");
				},
			});
			executor = f.make(authority);
			await assert.rejects(
				executor.reconcileUncommitted(),
				/external recovery uncertain/,
			);
			assert.equal(claims, 0);
			assert.equal(
				f.db.prepare("SELECT count(*) AS count FROM posta_freshness_log").get()
					.count,
				0,
			);
			assert.equal(executor.status().httpAcknowledgementPermitted, false);
		} finally {
			executor?.close();
			f.close();
		}
	}
});

test("post-commit unknown cancellation remains uncertain and never permits acknowledgement", async () => {
	const f = fixture();
	let executor;
	const operation = {
		operationId: "prepared-post-commit",
		operationType: "nonce",
		expectedVersion: "0",
		previousPosition: "0",
		previousCommitment: f.genesis.commitment,
	};
	let finalized = false;
	let claimed = false;
	try {
		const authority = baseAuthority({
			async discoverPrepared() {
				return {
					transport: "RESPONSE_RECEIVED",
					remoteState: "PREPARED",
					operation,
				};
			},
			async claimCancellation() {
				claimed = true;
				return { transport: "RESPONSE_RECEIVED" };
			},
			async observe() {
				return {
					transport: "RESPONSE_RECEIVED",
					remoteState: finalized
						? "CANCELLED"
						: claimed
							? "CANCELLING"
							: "PREPARED",
				};
			},
			async finalizeCancellation() {
				finalized = true;
				return { transport: "UNKNOWN" };
			},
		});
		executor = f.make(authority);
		await assert.rejects(
			executor.reconcileUncommitted(),
			/external recovery uncertain/,
		);
		assert.equal(f.db.isTransaction, false);
		assert.equal(
			f.db.prepare("SELECT operation_type FROM posta_freshness_log").get()
				.operation_type,
			"cancel-nonce",
		);
		assert.equal(finalized, true);
		assert.equal(executor.status().httpAcknowledgementPermitted, false);
	} finally {
		executor?.close();
		if (f.db.isTransaction) f.db.exec("ROLLBACK");
		f.close();
	}
});

for (const [name, invoke] of [
	[
		"reconcileCommitted",
		async (f) => {
			await seedCommittedJournal(f);
			const states = [];
			const authority = baseAuthority({
				async observe() {
					await Promise.resolve();
					states.push(f.db.isTransaction);
					return { transport: "RESPONSE_RECEIVED", remoteState: "CONFIRMED" };
				},
			});
			const executor = f.make(authority);
			return { executor, states, run: () => executor.reconcileCommitted() };
		},
	],
	[
		"installRecoveryBarrier",
		async (f) => {
			const states = [];
			const authority = baseAuthority({
				async installRecoveryBarrier() {
					await Promise.resolve();
					states.push(f.db.isTransaction);
					return { transport: "RESPONSE_RECEIVED" };
				},
				async observe() {
					await Promise.resolve();
					states.push(f.db.isTransaction);
					return { transport: "RESPONSE_RECEIVED", remoteState: "CANCELLING" };
				},
			});
			const executor = f.make(authority);
			return { executor, states, run: () => executor.installRecoveryBarrier() };
		},
	],
	[
		"reconcileUncommitted",
		async (f) => {
			const states = [];
			const operation = {
				operationId: "prepared-operation",
				operationType: "nonce",
				expectedVersion: "0",
				previousPosition: "0",
				previousCommitment: f.genesis.commitment,
			};
			let finalized = false;
			let claimed = false;
			const authority = baseAuthority({
				async discoverPrepared() {
					await Promise.resolve();
					states.push(f.db.isTransaction);
					return {
						transport: "RESPONSE_RECEIVED",
						remoteState: "PREPARED",
						operation,
					};
				},
				async claimCancellation() {
					await Promise.resolve();
					states.push(f.db.isTransaction);
					claimed = true;
					return { transport: "RESPONSE_RECEIVED" };
				},
				async observe() {
					await Promise.resolve();
					states.push(f.db.isTransaction);
					return {
						transport: "RESPONSE_RECEIVED",
						remoteState: finalized
							? "CANCELLED"
							: claimed
								? "CANCELLING"
								: "PREPARED",
					};
				},
				async finalizeCancellation() {
					await Promise.resolve();
					states.push(f.db.isTransaction);
					finalized = true;
					return { transport: "RESPONSE_RECEIVED" };
				},
			});
			const executor = f.make(authority);
			return { executor, states, run: () => executor.reconcileUncommitted() };
		},
	],
]) {
	test(`${name} keeps SQLite transaction closed across authority awaits`, async () => {
		const f = fixture();
		let item;
		try {
			item = await invoke(f);
			await item.run();
			assert.ok(item.states.length > 0, "authority callback was not exercised");
			assert.deepEqual(
				item.states,
				item.states.map(() => false),
			);
		} finally {
			item?.executor.close();
			if (f.db.isTransaction) f.db.exec("ROLLBACK");
			f.close();
		}
	});
}
