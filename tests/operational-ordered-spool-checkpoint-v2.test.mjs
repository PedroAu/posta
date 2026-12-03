import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	computeCandidateOrderedSpoolCommitment,
	computeOperationalOrderedSpoolCommitmentV2,
	computeOperationalOrderedSpoolCommitmentV2Async,
	loadOperationalOrderedSpoolCheckpointV2Context,
	operationalOrderedSpoolCheckpointV2ProductionIdentity,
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

function insert(db, id) {
	db.prepare(
		"INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
	).run(
		id,
		"installation",
		"tenant",
		"generation",
		"unsubscribe",
		"policy",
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
	appendCandidateReceiptOrder(db, id);
}

function fixture(count = 2) {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
	initializeManagedSpoolSchema(db);
	initializeCandidateReceiptOrder(db);
	for (let index = 0; index < count; index += 1) insert(db, `intent-${index}`);
	const key = Buffer.alloc(32, 7);
	let held = true;
	return {
		db,
		key,
		release: () => {
			held = false;
		},
		options: {
			db,
			installationId: "installation",
			storeId: "spool",
			generationId: "generation",
			epochId: "epoch",
			policyVersion: "policy",
			integrityKey: key,
			assertFence: () => held,
			maxRows: Math.max(100, count * 8),
			maxBytes: Math.max(100_000, count * 4096),
		},
	};
}

function close(value) {
	if (value.db.isTransaction) value.db.exec("ROLLBACK");
	value.db.close();
}

function installBarrier(db) {
	db.exec(
		"CREATE TABLE intake_recovery_barrier (installation TEXT PRIMARY KEY, store_id TEXT NOT NULL, store_generation TEXT NOT NULL, policy TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('UNCERTAIN','RECONCILING','CHECKPOINTED')), fence_generation TEXT NOT NULL, last_attempt TEXT NOT NULL, updated_at TEXT NOT NULL)",
	);
	db.prepare("INSERT INTO intake_recovery_barrier VALUES(?,?,?,?,?,?,?,?)").run(
		"installation",
		"spool",
		"generation",
		"policy",
		"UNCERTAIN",
		"fence-1",
		"attempt-1",
		"2026-12-01T00:00:00.000Z",
	);
}

test("operational V2 is deterministic and incompatible with candidate V1", () => {
	const f = fixture();
	try {
		const candidate = computeCandidateOrderedSpoolCommitment(f.options);
		const first = computeOperationalOrderedSpoolCommitmentV2(
			prepareOperationalOrderedSpoolCheckpointV2ContextFixture(f.options),
		);
		const second = computeOperationalOrderedSpoolCommitmentV2(
			prepareOperationalOrderedSpoolCheckpointV2ContextFixture(f.options),
		);
		assert.deepEqual(first, second);
		assert.equal(first.protocol, "OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2");
		assert.equal(first.version, 4);
		assert.equal(first.clean, false);
		assert.match(first.commitment, /^[a-f0-9]{64}$/);
		assert.notEqual(first.commitment, candidate.commitment);
		assert.deepEqual(f.key, Buffer.alloc(32, 7));
		for (const forbidden of [
			"authorityCurrent",
			"recoveryValidated",
			"ack",
			"deletePermitted",
			"retryPermitted",
			"send",
			"productionReady",
		])
			assert.equal(Object.hasOwn(first, forbidden), false);
	} finally {
		close(f);
	}
});

test("fixture capability binds the identities, database, key and fence at issuance", () => {
	const f = fixture();
	const foreign = fixture();
	try {
		const firstCapability =
			prepareOperationalOrderedSpoolCheckpointV2ContextFixture(f.options);
		const secondCapability =
			prepareOperationalOrderedSpoolCheckpointV2ContextFixture(f.options);
		f.key.fill(99);
		Object.assign(f.options, {
			db: foreign.db,
			installationId: "foreign-installation",
			storeId: "foreign-spool",
			generationId: "foreign-generation",
			epochId: "foreign-epoch",
			policyVersion: "foreign-policy",
			integrityKey: Buffer.alloc(32, 55),
			assertFence: () => false,
			maxRows: 0,
			maxBytes: 1,
		});
		const first = computeOperationalOrderedSpoolCommitmentV2(firstCapability);
		const second = computeOperationalOrderedSpoolCommitmentV2(secondCapability);
		assert.deepEqual(first, second);
		assert.deepEqual(f.key, Buffer.alloc(32, 99));
		assert.throws(
			() => computeOperationalOrderedSpoolCommitmentV2(firstCapability),
			/checkpoint unavailable/,
		);
	} finally {
		close(f);
		close(foreign);
	}
});

test("operational V2 authenticates the exact recovery barrier and rejects catalog drift", () => {
	const f = fixture();
	try {
		installBarrier(f.db);
		const first = computeOperationalOrderedSpoolCommitmentV2(
			prepareOperationalOrderedSpoolCheckpointV2ContextFixture(f.options),
		);
		f.db
			.prepare(
				"UPDATE intake_recovery_barrier SET last_attempt=? WHERE installation=?",
			)
			.run("attempt-2", "installation");
		const second = computeOperationalOrderedSpoolCommitmentV2(
			prepareOperationalOrderedSpoolCheckpointV2ContextFixture(f.options),
		);
		assert.notEqual(second.commitment, first.commitment);
		f.db.exec("CREATE TABLE unexpected_operational_object(value TEXT)");
		assert.throws(
			() =>
				computeOperationalOrderedSpoolCommitmentV2(
					prepareOperationalOrderedSpoolCheckpointV2ContextFixture(f.options),
				),
			/checkpoint unavailable/,
		);
	} finally {
		close(f);
	}
});

test("operational context is opaque, one-shot and consumed before failure", () => {
	const f = fixture();
	try {
		const capability = prepareOperationalOrderedSpoolCheckpointV2ContextFixture(
			f.options,
		);
		f.release();
		assert.throws(
			() => computeOperationalOrderedSpoolCommitmentV2(capability),
			/checkpoint unavailable/,
		);
		assert.throws(
			() => computeOperationalOrderedSpoolCommitmentV2(capability),
			/checkpoint unavailable/,
		);
		assert.throws(
			() =>
				computeOperationalOrderedSpoolCommitmentV2(
					Object.freeze(Object.create(null)),
				),
			/checkpoint unavailable/,
		);
	} finally {
		close(f);
	}
});

test("operational options reject extras, accessors and proxies before checkpoint work", () => {
	const f = fixture();
	try {
		for (const options of [
			{ ...f.options, extra: true },
			new Proxy(f.options, {}),
			{ ...f.options, db: new Proxy(f.db, {}) },
			{ ...f.options, db: { isTransaction: true } },
			{ ...f.options, integrityKey: Buffer.alloc(31) },
			{ ...f.options, assertFence: new Proxy(() => true, {}) },
			Object.defineProperty({ ...f.options }, "storeId", {
				get: () => "spool",
				enumerable: true,
			}),
		]) {
			assert.throws(
				() => prepareOperationalOrderedSpoolCheckpointV2ContextFixture(options),
				/checkpoint unavailable/,
			);
		}
		const capability = prepareOperationalOrderedSpoolCheckpointV2ContextFixture(
			f.options,
		);
		assert.throws(
			() => computeOperationalOrderedSpoolCommitmentV2(capability, f.options),
			/checkpoint unavailable/,
		);
		assert.throws(
			() => computeOperationalOrderedSpoolCommitmentV2(capability),
			/checkpoint unavailable/,
		);
	} finally {
		close(f);
	}
});

test("cooperative operational V2 rechecks the fence across yields", async () => {
	const f = fixture(300);
	try {
		const expected = computeOperationalOrderedSpoolCommitmentV2(
			prepareOperationalOrderedSpoolCheckpointV2ContextFixture(f.options),
		);
		const actual = await computeOperationalOrderedSpoolCommitmentV2Async(
			prepareOperationalOrderedSpoolCheckpointV2ContextFixture(f.options),
		);
		assert.deepEqual(actual, expected);
		setImmediate(f.release);
		await assert.rejects(
			computeOperationalOrderedSpoolCommitmentV2Async(
				prepareOperationalOrderedSpoolCheckpointV2ContextFixture(f.options),
			),
			/checkpoint unavailable/,
		);
		assert.equal(f.db.isTransaction, true);
	} finally {
		close(f);
	}
});

test("production issuer is fixed, zero-argument and unavailable outside its unit", () => {
	const identity = operationalOrderedSpoolCheckpointV2ProductionIdentity();
	assert.deepEqual(identity, {
		unit: "posta-coordinator-recovery-generation-v2-materialize.service",
		credentialDirectory:
			"/run/credentials/posta-coordinator-recovery-generation-v2-materialize.service",
		domain: "posta/spool-checkpoint/ordered/v2",
		version: 4,
		protocol: "OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2",
	});
	assert.throws(
		() => loadOperationalOrderedSpoolCheckpointV2Context("override"),
		/checkpoint unavailable/,
	);
	assert.throws(
		() => loadOperationalOrderedSpoolCheckpointV2Context(),
		/checkpoint unavailable/,
	);
	assert.throws(
		() =>
			prepareOperationalOrderedSpoolCheckpointV2ContextFixture(
				Object.freeze(Object.create(null)),
				"override",
			),
		/checkpoint unavailable/,
	);
	const source = readFileSync("server/intake/spool-checkpoint.mjs", "utf8");
	assert.match(source, /realpathSync\(operationalCredentialDirectory\)/);
	assert.match(source, /constants\.W_OK/);
	assert.match(source, /process\.env\.POSTA_TEST_SLICE/);
});

test("fixture issuer is revoked by production or Lambda context", () => {
	const f = fixture();
	const nodeEnvironment = process.env.NODE_ENV;
	try {
		process.env.NODE_ENV = "production";
		assert.throws(
			() => computeCandidateOrderedSpoolCommitment(f.options),
			/checkpoint unavailable/,
		);
		assert.throws(
			() => prepareOperationalOrderedSpoolCheckpointV2ContextFixture(f.options),
			/checkpoint unavailable/,
		);
		process.env.NODE_ENV = "test";
		process.env.AWS_LAMBDA_FUNCTION_NAME = "fixture";
		assert.throws(
			() => prepareOperationalOrderedSpoolCheckpointV2ContextFixture(f.options),
			/checkpoint unavailable/,
		);
	} finally {
		process.env.NODE_ENV = nodeEnvironment;
		delete process.env.AWS_LAMBDA_FUNCTION_NAME;
		close(f);
	}
});
