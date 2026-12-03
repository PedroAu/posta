import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
	createAsyncCommitExecutor,
	FRESHNESS_JOURNAL_SCHEMA,
} from "../../server/intake/async-commit-executor.mjs";
import { computeMainCommitment } from "../../server/intake/main-checkpoint.mjs";

const required = (name) => {
	const value = process.env[name];
	if (!value) throw new Error(`missing ${name}`);
	return value;
};

function dispatch(method, body) {
	const frame = `${JSON.stringify({
		protocol: "POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1",
		method,
		body,
	})}\n`;
	return new Promise((resolve, reject) => {
		const child = spawn(
			required("POSTA_PYTHON"),
			[required("POSTA_DISPATCH_RUNNER"), "--dispatch"],
			{
				env: process.env,
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		const stdout = [];
		const stderr = [];
		let size = 0;
		const collect = (target) => (chunk) => {
			size += chunk.length;
			if (size > 32768) child.kill("SIGKILL");
			else target.push(chunk);
		};
		child.stdout.on("data", collect(stdout));
		child.stderr.on("data", collect(stderr));
		child.on("error", reject);
		child.on("close", (code, signal) =>
			resolve({
				code,
				signal,
				stdout: Buffer.concat(stdout).toString("utf8"),
				stderr: Buffer.concat(stderr).toString("utf8"),
			}),
		);
		child.stdin.end(frame);
	});
}

const ready = JSON.parse(readFileSync(required("POSTA_READY"), "utf8"));
const remoteGenesis = JSON.parse(required("POSTA_EXECUTOR_GENESIS"));
const directory = mkdtempSync(join(tmpdir(), "posta-v2-executor-dispatch-"));
const databasePath = join(directory, "main.sqlite");
const oldCopyPath = join(directory, "main-before-replay.sqlite");
let db = new DatabaseSync(databasePath);
chmodSync(databasePath, 0o600);
const integrityKey = Buffer.alloc(32, 9);
const identity = {
	installationId: ready.identity.installationId,
	storeId: ready.identity.storeId,
	generationId: ready.identity.generationId,
	epochId: ready.identity.epochId,
	policyVersion: "executor-dispatch-v1",
};
const calls = [];
let confirmDropped = false;
let skipConfirmBeforeDispatch = false;
let skippedConfirms = 0;

try {
	assert.equal(identity.storeId, "main");
	db.exec(`PRAGMA foreign_keys=ON;
		CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT);
		CREATE TABLE jobs(id TEXT,tenant TEXT,email TEXT,status TEXT);
		CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,UNIQUE(tenant,email));
		CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT);
	`);
	for (const id of ["first", "second"]) {
		db.prepare("INSERT INTO contacts VALUES(?,?,?,'subscribed')").run(
			id,
			"fixture",
			`${id}@example.invalid`,
		);
		db.prepare("INSERT INTO jobs VALUES(?,?,?,'queued')").run(
			id,
			"fixture",
			`${id}@example.invalid`,
		);
	}
	db.exec(FRESHNESS_JOURNAL_SCHEMA.head);
	db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
	db.exec("BEGIN");
	const initial = computeMainCommitment({
		db,
		...identity,
		integrityKey,
		assertFence: () => {},
		maxRows: 1000,
		maxBytes: 100000,
	});
	db.exec("ROLLBACK");
	const genesis = {
		position: remoteGenesis.position,
		version: remoteGenesis.version,
		commitment: remoteGenesis.commitment,
		snapshot: initial.commitment,
	};
	db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(
		genesis.position,
		genesis.version,
		genesis.commitment,
		genesis.snapshot,
	);
	db.prepare("VACUUM INTO ?").run(oldCopyPath);

	async function exchange(method, payload) {
		if (method === "confirm") {
			const local = db
				.prepare(
					"SELECT COUNT(*) AS count FROM posta_freshness_log WHERE operation_id=?",
				)
				.get(payload.operationId);
			assert.equal(local.count, 1, "local journal must commit before confirm");
			assert.equal(db.isTransaction, false);
			if (skipConfirmBeforeDispatch) {
				skipConfirmBeforeDispatch = false;
				skippedConfirms += 1;
				return Object.freeze({
					transport: "UNKNOWN",
					remoteState: "UNCERTAIN",
					clean: false,
					admission: false,
					ack: false,
				});
			}
		}
		const requestId =
			method === "confirm" && !confirmDropped
				? required("POSTA_DROP_REQUEST_ID")
				: randomUUID();
		if (method === "confirm") confirmDropped = true;
		const request = {
			protocol: "POSTA_AUTHORITY_RPC_V2",
			requestId,
			identity: ready.identity,
			payload,
		};
		const body = JSON.stringify(request);
		calls.push({ method, requestId, payload: structuredClone(payload) });
		const result = await dispatch(method, body);
		if (result.code !== 0)
			return Object.freeze({
				transport: "UNKNOWN",
				remoteState: "UNCERTAIN",
				clean: false,
				admission: false,
				ack: false,
			});
		const response = JSON.parse(result.stdout);
		return Object.freeze(response.result);
	}

	const authority = Object.freeze({
		reserve: (value) => exchange("reserve", value),
		confirm: (value) => exchange("confirm", value),
		observe: (value) => exchange("observe", value),
	});
	const options = {
		db,
		resourceKind: "main",
		authority,
		assertFence: () => {},
		...identity,
		integrityKey,
		genesis,
		maxRows: 1000,
		maxBytes: 100000,
		maxJournalEntries: 100,
	};
	const suppress = (id) => (tx) => {
		const email = `${id}@example.invalid`;
		const created = "2026-12-02T00:00:00.000Z";
		assert.equal(
			tx
				.prepare(
					"INSERT OR IGNORE INTO suppressions(tenant,email,created) VALUES(?,?,?)",
				)
				.run("fixture", email, created).changes,
			1,
		);
		assert.equal(
			tx
				.prepare(
					"UPDATE contacts SET status='unsubscribed' WHERE tenant=? AND id=? AND email=?",
				)
				.run("fixture", id, email).changes,
			1,
		);
		assert.equal(
			tx
				.prepare(
					"UPDATE jobs SET status='suppressed' WHERE tenant=? AND email=? COLLATE NOCASE AND status='queued'",
				)
				.run("fixture", email).changes,
			1,
		);
		tx.prepare(
			"INSERT INTO intake_replay_applied(installation,intent_id,payload_digest,applied_at) VALUES(?,?,?,?)",
		).run(
			identity.installationId,
			id,
			Buffer.alloc(32, id === "first" ? 1 : 2),
			created,
		);
	};
	let reopenCount = 0;
	const reopen = () => {
		db.close();
		db = new DatabaseSync(databasePath);
		db.exec("PRAGMA foreign_keys=ON");
		options.db = db;
		reopenCount += 1;
	};
	const assertSuppressed = (id) => {
		assert.equal(
			db.prepare("SELECT status FROM contacts WHERE id=?").get(id).status,
			"unsubscribed",
		);
		assert.equal(
			db.prepare("SELECT status FROM jobs WHERE id=?").get(id).status,
			"suppressed",
		);
		assert.equal(
			db
				.prepare("SELECT COUNT(*) AS count FROM suppressions WHERE email=?")
				.get(`${id}@example.invalid`).count,
			1,
		);
		assert.equal(
			db
				.prepare(
					"SELECT COUNT(*) AS count FROM intake_replay_applied WHERE intent_id=?",
				)
				.get(id).count,
			1,
		);
	};
	const first = createAsyncCommitExecutor(options);
	await assert.rejects(
		first.run({ db, phase: "replay-main" }, suppress("first")),
		/external commit uncertain/,
	);
	first.close();
	reopen();
	assertSuppressed("first");
	const committed = db
		.prepare(
			"SELECT position,version,operation_id,commitment FROM posta_freshness_log",
		)
		.get();
	assert.ok(committed);
	assert.equal(db.isTransaction, false);
	assert.equal(calls.filter(({ method }) => method === "confirm").length, 1);

	const recovery = createAsyncCommitExecutor(options);
	const reconciled = await recovery.reconcileCommitted();
	recovery.close();
	assert.equal(reconciled.reconciled, true);
	assert.equal(reconciled.operationId, committed.operation_id);
	assert.equal(calls.filter(({ method }) => method === "confirm").length, 1);
	assert.deepEqual(
		calls.map(({ method }) => method),
		["reserve", "observe", "confirm", "observe"],
	);

	skipConfirmBeforeDispatch = true;
	const beforeDispatch = createAsyncCommitExecutor(options);
	await assert.rejects(
		beforeDispatch.run({ db, phase: "replay-main" }, suppress("second")),
		/external commit uncertain/,
	);
	beforeDispatch.close();
	reopen();
	assertSuppressed("first");
	assertSuppressed("second");
	assert.equal(
		skippedConfirms,
		1,
		`pre-dispatch confirm was not reached: ${JSON.stringify(calls.map(({ method }) => method))}`,
	);
	assert.equal(calls.filter(({ method }) => method === "confirm").length, 1);
	const secondRecovery = createAsyncCommitExecutor(options);
	const secondReconciled = await secondRecovery.reconcileCommitted();
	secondRecovery.close();
	assert.equal(secondReconciled.reconciled, true);
	assert.equal(calls.filter(({ method }) => method === "confirm").length, 2);
	assert.deepEqual(
		calls.map(({ method }) => method),
		[
			"reserve",
			"observe",
			"confirm",
			"observe",
			"reserve",
			"observe",
			"observe",
			"confirm",
			"observe",
		],
	);
	// A consistent but older copy must not run another local mutation against
	// the now-advanced remote head. This is a synthetic CAS proof, not a host fence.
	db.close();
	db = new DatabaseSync(oldCopyPath);
	const stale = createAsyncCommitExecutor({ ...options, db });
	let staleMutationInvoked = false;
	await assert.rejects(
		stale.run({ db, phase: "replay-main" }, (tx) => {
			staleMutationInvoked = true;
			suppress("first")(tx);
		}),
		/external .*uncertain/,
	);
	stale.close();
	assert.equal(staleMutationInvoked, false);
	assert.equal(
		db.prepare("SELECT COUNT(*) AS count FROM suppressions").get().count,
		0,
	);
	assert.equal(
		db.prepare("SELECT COUNT(*) AS count FROM posta_freshness_log").get().count,
		0,
	);
	process.stdout.write(
		`${JSON.stringify({
			resourceKind: "main",
			databaseReopens: reopenCount,
			suppressedContacts: 2,
			replayReceipts: 2,
			staleCopyRejectedBeforeMutation: true,
			localCommittedBeforeConfirm: true,
			postCasLostConfirmDispatches: 1,
			preDispatchSkippedConfirms: skippedConfirms,
			recoveryConfirmDispatches: 1,
			reconciled: true,
			calls: calls.map(({ method }) => method),
			operationId: committed.operation_id,
			position: committed.position,
			version: committed.version,
		})}\n`,
	);
} finally {
	db.close();
	integrityKey.fill(0);
	rmSync(directory, { recursive: true, force: true });
}
