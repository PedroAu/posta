import assert from "node:assert/strict";
import test from "node:test";
import {
	computeMainCheckpointV2Gateway,
	verifyMainCheckpointV2GatewayReadSet,
} from "../server/intake/main-checkpoint-v2-gateway.mjs";
import {
	applyScheduleMaterializationV2,
	inspectScopedScheduleWriteSetV2,
	prepareScheduleMaterializationV2,
	resolveScopedScheduleWriteStepV2,
} from "../server/intake/schedule-materialization-v2.mjs";
import { createPublish0018Fixture } from "./helpers/publish-0018-fixture.mjs";

for (const scenario of ["absent-to-present", "entity-noop-version"])
	test(`0018 publication refuses stale control proof after ${scenario}`, async () => {
		const f = await createPublish0018Fixture({
			absentControl: scenario === "absent-to-present",
		});
		try {
			f.advance();
			const old = f.db
				.prepare(
					"SELECT * FROM campaign_queue_control_state WHERE tenant=? AND campaign=?",
				)
				.get("tenant", "campaign");
			const entityBefore = f.db
				.prepare("SELECT * FROM entities WHERE id=?")
				.get("campaign");
			f.db.exec("BEGIN");
			const plan = prepareScheduleMaterializationV2(f.db, f.args, f.proof());
			assert.equal(plan.step, "publish");
			assert.equal(
				resolveScopedScheduleWriteStepV2(plan.decision, f.gateway),
				"publish",
			);
			f.db.exec("COMMIT");
			f.mutate(() => {
				if (scenario === "absent-to-present")
					f.db
						.prepare("INSERT INTO campaign_queue_control_state VALUES(?,?,0,?)")
						.run("tenant", "campaign", "draft");
				else
					f.db
						.prepare("UPDATE entities SET data=data WHERE tenant=? AND id=?")
						.run("tenant", "campaign");
			});
			assert.deepEqual(
				f.db.prepare("SELECT * FROM entities WHERE id=?").get("campaign"),
				entityBefore,
			);
			const current = f.db
				.prepare(
					"SELECT * FROM campaign_queue_control_state WHERE tenant=? AND campaign=?",
				)
				.get("tenant", "campaign");
			assert.equal(current.status, "draft");
			assert.equal(current.version, old ? old.version + 1 : 0);
			f.db.exec("BEGIN");
			const proof = f.proof();
			assert.throws(
				() => inspectScopedScheduleWriteSetV2(f.db, plan.decision, proof),
				(error) => error.reason === "publication_control_changed",
			);
			assert.throws(
				() => applyScheduleMaterializationV2(f.db, plan.decision, proof),
				(error) => error.reason === "publication_control_changed",
			);
			const fresh = prepareScheduleMaterializationV2(f.db, f.args, proof);
			assert.equal(
				resolveScopedScheduleWriteStepV2(fresh.decision, f.gateway),
				"publish",
			);
			assert.notEqual(fresh.authorityId, plan.authorityId);
			for (const table of [
				"campaign_runtime_status",
				"campaign_schedule_materializations",
				"campaign_schedule_publish_scope",
				"campaign_queue_control_operations",
			])
				assert.equal(
					f.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,
					0,
					table,
				);
			assert.equal(
				f.db.prepare("SELECT count(*) n FROM posta_visible_jobs").get().n,
				0,
			);
			assert.equal(
				f.db.prepare("SELECT pending_ses FROM campaign_queue_quota").get()
					.pending_ses,
				0,
			);
			f.db.exec("ROLLBACK");
			assert.equal(f.step().step, "publish");
			const published = f.db
				.prepare(
					"SELECT * FROM campaign_queue_control_state WHERE tenant=? AND campaign=?",
				)
				.get("tenant", "campaign");
			assert.equal(published.version, current.version + 1);
			assert.equal(published.status, "queued");
			assert.equal(
				f.db
					.prepare("SELECT count(*) n FROM campaign_schedule_materializations")
					.get().n,
				1,
			);
			assert.equal(
				f.db
					.prepare("SELECT count(*) n FROM campaign_queue_control_operations")
					.get().n,
				0,
			);
			assert.equal(
				f.db.prepare("SELECT count(*) n FROM posta_visible_jobs").get().n,
				3,
			);
			assert.equal(
				f.db.prepare("SELECT pending_ses FROM campaign_queue_quota").get()
					.pending_ses,
				3,
			);
			f.db.exec("BEGIN");
			assert.equal(
				verifyMainCheckpointV2GatewayReadSet(f.gateway).commitment,
				computeMainCheckpointV2Gateway(f.gateway).commitment,
			);
			f.db.exec("ROLLBACK");
		} finally {
			f.close();
		}
	});
