import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { computeMainCheckpointV2Gateway } from "../server/intake/main-checkpoint-v2-gateway.mjs";
import { executeOperationalQueueRequest } from "../server/intake/operational-main-coordinator-context-engine.mjs";
import {
	applyQueueControl,
	inspectQueueControl,
} from "../server/intake/operational-queue-controls.mjs";
import { captureOperationalQueueRequest } from "../server/intake/operational-queue-domain.mjs";
import {
	closeOperationalQueueReplay,
	finishOperationalQueueReplay,
	proveOperationalQueueReplay,
} from "../server/intake/operational-queue-replay-readset.mjs";
import { closeOperationalSupervisorSession } from "../server/intake/operational-supervisor-scope.mjs";
import {
	createMainV3Fixture,
	createMainV3Supervisor,
} from "./helpers/operational-main-v3-fixture.mjs";
import { createPublish0018Fixture } from "./helpers/publish-0018-fixture.mjs";

const saved = Object.fromEntries(
	["NODE_ENV", "POSTA_TEST_SLICE", "AWS_LAMBDA_FUNCTION_NAME"].map((name) => [
		name,
		process.env[name],
	]),
);
test.after(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});
const request = () =>
	captureOperationalQueueRequest({
		operation: "queue.control",
		operationId: randomUUID(),
		session: "fixture-session",
		payload: {
			campaign: "campaign",
			action: "resume",
			confirmName: "Curso",
			expectedVersion: null,
		},
	});
function snapshot(path) {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		return Object.fromEntries(
			[
				"campaign_queue_control_operations",
				"campaign_queue_control_state",
				"campaign_runtime_status",
				"jobs",
				"posta_freshness_log",
			].map((table) => [
				table,
				db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
			]),
		);
	} finally {
		db.close();
	}
}

test("replay expires during observe; concurrent control is refused and a subsequent authorized retry is read-only", {
	skip: process.platform !== "linux",
}, async () => {
	let armed = false,
		observedResolve,
		releaseResolve;
	const observed = new Promise((resolve) => {
			observedResolve = resolve;
		}),
		released = new Promise((resolve) => {
			releaseResolve = resolve;
		});
	const f = await createMainV3Fixture({
		staging: true,
		compact: true,
		runtimeStatus: true,
		reviewedBatchSchema: true,
		queueControls: true,
		queueLocal: true,
		revisionIdentity: true,
		contacts: 1,
		beforeObserveHead: async () => {
			if (armed) {
				armed = false;
				observedResolve();
				await released;
			}
		},
	});
	let context, session;
	const now = Date.now;
	try {
		context = await f.load();
		session = createMainV3Supervisor(context);
		const r = request();
		const execute = (value) =>
			executeOperationalQueueRequest(context, session, value);
		const expected = await execute(r),
			before = snapshot(f.mainPath),
			head = context.status().headPosition,
			reserves = f.calls.filter((call) => call === "reserve").length;
		const db = new DatabaseSync(f.mainPath, { readOnly: true });
		let expires;
		try {
			expires = db
				.prepare("SELECT expires FROM sessions WHERE token=?")
				.get(r.session).expires;
		} finally {
			db.close();
		}
		armed = true;
		const pending = Promise.allSettled([execute(r)]);
		await observed;
		await assert.rejects(execute(request()), (error) => error.status === 503);
		Date.now = () => expires + 1;
		releaseResolve();
		const [result] = await pending;
		Date.now = now;
		assert.equal(result.status, "rejected");
		assert.equal(result.reason.status, 401);
		assert.deepEqual(snapshot(f.mainPath), before);
		assert.equal(context.status().headPosition, head);
		assert.equal(f.calls.filter((call) => call === "reserve").length, reserves);
		assert.deepEqual(await execute(r), expected);
		assert.deepEqual(snapshot(f.mainPath), before);
		assert.equal(context.status().headPosition, head);
		assert.equal(f.calls.filter((call) => call === "reserve").length, reserves);
	} finally {
		Date.now = now;
		releaseResolve();
		if (session) closeOperationalSupervisorSession(session);
		context?.close();
		await f.close();
	}
});

test("explicit revocation and a failed final fence consume replay evidence without database effects", async () => {
	const f = await createPublish0018Fixture();
	const anchor = { tenantId: "tenant", ownerEmail: "owner@example.invalid" },
		args = { tenant: "tenant", actor: "actor", campaign: "campaign" };
	try {
		f.advance();
		f.step();
		const r = {
			...request(),
			payload: {
				campaign: "campaign",
				action: "pause",
				confirmName: null,
				expectedVersion: null,
			},
		};
		const expected = f.mutate(() =>
			applyQueueControl(f.db, args, r, inspectQueueControl(f.db, args, r)),
		);
		f.db.exec("BEGIN");
		const root = computeMainCheckpointV2Gateway(f.gateway).commitment;
		const changes = f.db.prepare("SELECT total_changes() n").get().n;
		const prove = () =>
			proveOperationalQueueReplay(
				f.db,
				f.gateway,
				root,
				anchor,
				r,
				Date.now(),
				() => true,
			);
		const finish = (p, fence = () => true) =>
			finishOperationalQueueReplay(
				p,
				f.db,
				f.gateway,
				root,
				anchor,
				r,
				Date.now(),
				fence,
			);
		const revoked = prove();
		closeOperationalQueueReplay(revoked);
		assert.throws(() => finish(revoked));
		const interrupted = prove();
		assert.throws(() => finish(interrupted, () => false));
		assert.throws(() => finish(interrupted));
		const p = prove();
		assert.deepEqual(finish(p), expected);
		assert.throws(() => finish(p));
		assert.equal(f.db.prepare("SELECT total_changes() n").get().n, changes);
		assert.equal(computeMainCheckpointV2Gateway(f.gateway).commitment, root);
		f.db.exec("ROLLBACK");
	} finally {
		f.close();
	}
});
