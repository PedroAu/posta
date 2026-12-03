import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAsyncCommitExecutor } from "../../server/intake/async-commit-executor.mjs";
import { createFixtureBoundBarrierRecovery } from "../../server/intake/private-async-spool.mjs";
import { privateIntakeFixture } from "./private-intake-fixture.mjs";

if (process.env.NODE_ENV !== "test" || process.platform !== "linux")
	throw Error("fixture only");
const existing = JSON.parse(process.argv[2]),
	scenario = process.argv[3];
assert.ok(
	["await-fence", "wrapper", "foreign-connection", "main-unavailable"].includes(
		scenario,
	),
);
let held = true,
	headCalls = 0,
	mainReserves = 0,
	releaseHead,
	signalHead;
const headEntered = new Promise((resolve) => {
	signalHead = resolve;
});
const waitHead = new Promise((resolve) => {
	releaseHead = resolve;
});
const options = {
	ordered: true,
	withGlobalLock: async (callback) => callback({ assertHeld: () => held }),
	authorityFactory: (_genesis, authority) => ({
		...authority,
		async observeHead(request) {
			headCalls++;
			if (scenario === "await-fence") {
				signalHead();
				await waitHead;
			}
			return authority.observeHead(request);
		},
	}),
};
const f = privateIntakeFixture(options, {
	dir: existing.directory,
	genesis: existing.genesis,
});
const db = new DatabaseSync(join(existing.directory, "main.sqlite"));
let other, executor, recovery;
try {
	const authority = {
		async reserve() {
			mainReserves++;
			assert.equal(scenario, "main-unavailable");
			return { transport: "UNKNOWN" };
		},
		async confirm() {
			throw Error("unexpected confirmation");
		},
		async observe() {
			return { transport: "UNKNOWN" };
		},
	};
	executor = createAsyncCommitExecutor({
		db,
		...f.identity,
		storeId: "main",
		integrityKey: f.integrityKey,
		assertFence: () => true,
		maxRows: 1000,
		maxBytes: 100000,
		maxJournalEntries: 100,
		authority,
		genesis: existing.mainGenesis,
		resourceKind: "main",
		requireScopedGuard: true,
	});
	if (scenario === "foreign-connection")
		other = new DatabaseSync(join(existing.directory, "main.sqlite"));
	recovery = createFixtureBoundBarrierRecovery({
		spool: f.spool,
		mainDb: other ?? db,
		getMainRunner: () =>
			scenario === "wrapper"
				? (...args) => executor.run(...args)
				: executor.run,
		policy: { allowCurrent: true, allowHistorical: false },
		verifySns: async () => {},
		batchSize: 1,
	});
	const work = recovery.drain();
	const rejected = assert.rejects(work, /reconciliation/);
	if (scenario === "await-fence") {
		const timer = setTimeout(() => signalHead("timeout"), 10000);
		try {
			assert.notEqual(await headEntered, "timeout");
			assert.equal(headCalls, 1);
			assert.equal(mainReserves, 0);
			await assert.rejects(recovery.drain(), /async recovery unavailable/);
			assert.equal(recovery.status().poisoned, false);
			assert.equal(recovery.status().busy, true);
			held = false;
			releaseHead();
		} finally {
			clearTimeout(timer);
		}
	}
	await rejected;
	await assert.rejects(recovery.drain());
	assert.equal(mainReserves, scenario === "main-unavailable" ? 1 : 0);
	if (["wrapper", "foreign-connection"].includes(scenario))
		assert.equal(headCalls, 0);
	const status = recovery.status();
	assert.equal(status.poisoned, true);
	assert.equal(status.clean, false);
	assert.equal(status.httpAcknowledgementPermitted, false);
	const read = new DatabaseSync(f.spoolPath, { readOnly: true });
	try {
		assert.equal(
			read
				.prepare(
					"SELECT count(*) n FROM intake_spool_intents WHERE state='pending'",
				)
				.get().n,
			1,
		);
		assert.equal(
			read
				.prepare(
					"SELECT count(*) n FROM intake_spool_conflicts WHERE detected_at='POSTA_INTERNAL_REPLAY_BARRIER_V1'",
				)
				.get().n,
			1,
		);
	} finally {
		read.close();
	}
	for (const table of [
		"intake_replay_applied",
		"intake_consent_audit",
		"suppressions",
	])
		assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 1);
	console.log(
		JSON.stringify({
			scenario,
			passed: true,
			headCalls,
			mainReserves,
			barrierPreserved: true,
			ack: false,
			send: false,
		}),
	);
} finally {
	releaseHead();
	await recovery?.close();
	executor?.close();
	other?.close();
	db.close();
	await f.coordinator.close();
	f.external.close();
}
