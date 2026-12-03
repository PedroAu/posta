import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { backfillCampaignRevisionCompactOffline } from "../server/campaign-revision-compact-offline.mjs";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import {
	beginMainCheckpointV2Mutation,
	captureMainCheckpointV2ReadRoots,
	closeMainCheckpointV2Gateway,
	finishMainCheckpointV2Mutation,
	openMainCheckpointV2Gateway,
	prepareMainCheckpointV2Migration,
	verifyMainCheckpointV2GatewayReadSet,
} from "../server/intake/main-checkpoint-v2-gateway.mjs";
import {
	operationalScheduleOperations,
	operationalScheduleStore,
} from "../server/intake/operational-schedule-domain.mjs";
import {
	applyScheduleMaterializationV2,
	prepareScheduleMaterializationV2,
	resolveScopedScheduleWriteStepV2,
} from "../server/intake/schedule-materialization-v2.mjs";
import { loadMigrations } from "../server/migrations/runner.mjs";
import { populateOperationalScheduleFixture } from "./helpers/operational-schedule-seed.mjs";

test("0018 unchanged identity cannot authorize a prepared initial after normal approval revocation", async () => {
	const db = new DatabaseSync(":memory:");
	let gateway;
	try {
		db.exec(
			"PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN",
		);
		for (const item of (await loadMigrations()).filter(
			(row) => row.id <= "0018",
		))
			item.up(db);
		db.exec("COMMIT");
		const now = Date.now(),
			seed = populateOperationalScheduleFixture(db, { now, contacts: 1 });
		db.exec("BEGIN");
		backfillCampaignRevisionCompactOffline(db, { now });
		db.exec("COMMIT");
		const intent = operationalScheduleOperations.createRealScheduleIntent(
			operationalScheduleStore(db),
			{
				tenant: "tenant",
				actor: "actor",
				campaign: "campaign",
				...seed.request,
				now,
			},
		);
		const source = {
				db,
				installationId: "installation",
				storeId: "main",
				generationId: "old",
				epochId: "epoch",
				policyVersion: "policy",
				integrityKey: Buffer.alloc(32, 8),
				maxRows: 100000,
				maxBytes: 100000000,
				assertFence: () => true,
			},
			target = { ...source, generationId: "generation" };
		db.exec("BEGIN");
		const built = prepareMainCheckpointV2Migration({
			source,
			target,
			expectedSourceCommitment: computeMainCommitment(source).commitment,
		});
		gateway = openMainCheckpointV2Gateway({
			...target,
			expectedRoot: built.root,
		});
		db.exec("COMMIT");
		let root = built.root;
		const args = {
			tenant: "tenant",
			intentId: intent.id,
			installationId: "installation",
			generationId: "generation",
			ownerEmail: "owner@example.invalid",
			now: Date.parse(seed.request.dueAt) + 1,
			ready: true,
			sendEnabled: true,
			providerMode: "ses",
			appUrl: "https://posta.example.invalid",
			sender: "owner@example.invalid",
			remaining: 10000,
		};
		const proof = () => ({
			gateway,
			receipt: captureMainCheckpointV2ReadRoots(gateway, {
				expectedGlobalRoot: root,
			}),
		});
		for (const step of ["compact-start", "compact-page", "compact-activate"]) {
			db.exec("BEGIN");
			const current = proof(),
				plan = prepareScheduleMaterializationV2(db, args, current);
			assert.equal(plan.step, step);
			beginMainCheckpointV2Mutation(gateway, root);
			assert.equal(
				applyScheduleMaterializationV2(db, plan.decision, current).step,
				step,
			);
			root = finishMainCheckpointV2Mutation(gateway).commitment;
			db.exec("COMMIT");
		}
		const identity = db
			.prepare("SELECT * FROM campaign_revision_identity")
			.all();
		db.exec("BEGIN");
		const oldProof = proof(),
			planned = prepareScheduleMaterializationV2(db, args, oldProof);
		assert.equal(planned.step, "initial");
		assert.equal(
			resolveScopedScheduleWriteStepV2(planned.decision, gateway),
			"initial",
		);
		db.exec("COMMIT; BEGIN");
		beginMainCheckpointV2Mutation(gateway, root);
		db.prepare(
			"UPDATE campaign_approvals SET invalidated_at=?,invalidation_reason='qa normal revoke' WHERE revision=?",
		).run(new Date(args.now).toISOString(), seed.request.revision);
		root = finishMainCheckpointV2Mutation(gateway).commitment;
		db.exec("COMMIT; BEGIN");
		assert.deepEqual(
			db.prepare("SELECT * FROM campaign_revision_identity").all(),
			identity,
		);
		assert.throws(() =>
			applyScheduleMaterializationV2(db, planned.decision, oldProof),
		);
		const freshProof = proof();
		assert.throws(() =>
			applyScheduleMaterializationV2(db, planned.decision, freshProof),
		);
		assert.throws(() => prepareScheduleMaterializationV2(db, args, freshProof));
		for (const table of [
			"jobs",
			"campaign_schedule_staging",
			"campaign_schedule_auto_attempts",
			"campaign_schedule_stage_scope",
			"intake_revision_purpose",
		]) {
			assert.equal(
				db.prepare(`SELECT count(*) n FROM ${table}`).get().n,
				0,
				table,
			);
		}
		assert.equal(
			verifyMainCheckpointV2GatewayReadSet(gateway).commitment,
			root,
		);
		db.exec("ROLLBACK");
	} finally {
		if (db.isTransaction) db.exec("ROLLBACK");
		if (gateway) closeMainCheckpointV2Gateway(gateway);
		db.close();
	}
});
