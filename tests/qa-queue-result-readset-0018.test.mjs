import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { computeMainCheckpointV2Gateway } from "../server/intake/main-checkpoint-v2-gateway.mjs";
import {
	applyQueueControl,
	inspectQueueControl,
} from "../server/intake/operational-queue-controls.mjs";
import { captureOperationalQueueRequest } from "../server/intake/operational-queue-domain.mjs";
import {
	finishOperationalQueueResult,
	proveOperationalQueueResult,
} from "../server/intake/operational-queue-result-readset.mjs";
import { createPublish0018Fixture } from "./helpers/publish-0018-fixture.mjs";

const anchor = {
		tenantId: "tenant",
		ownerEmail: "owner@example.invalid",
		generationId: "generation",
	},
	guard = () => true;
const root = (f) => computeMainCheckpointV2Gateway(f.gateway).commitment;
function control(f, campaign, action = "pause", name = "Boundary") {
	const r = captureOperationalQueueRequest({
		operation: "queue.control",
		operationId: randomUUID(),
		session: "fixture-session",
		payload: {
			campaign,
			action,
			confirmName: action === "pause" ? null : name,
			expectedVersion: null,
		},
	});
	const args = { tenant: "tenant", actor: "actor", campaign };
	return {
		r,
		metadata: f.mutate(() =>
			applyQueueControl(f.db, args, r, inspectQueueControl(f.db, args, r)),
		),
	};
}
const request = ({ r, metadata }, offset = 0) =>
	captureOperationalQueueRequest({
		operation: "queue.result",
		operationId: r.operationId,
		session: r.session,
		payload: { campaign: r.payload.campaign, digest: metadata.digest, offset },
	});
const prove = (f, r) =>
	proveOperationalQueueResult(
		f.db,
		f.gateway,
		root(f),
		anchor,
		r,
		Date.now(),
		guard,
	);
const finish = (f, p, r) =>
	finishOperationalQueueResult(
		p,
		f.db,
		f.gateway,
		root(f),
		anchor,
		r,
		Date.now(),
		guard,
	);
function page(f, r) {
	f.db.exec("BEGIN");
	try {
		return finish(f, prove(f, r), r);
	} finally {
		f.db.exec("ROLLBACK");
	}
}

test("UTF8 code point split at byte2048 survives out-of-order chunks and later cancel with exact original bytes", async () => {
	const f = await createPublish0018Fixture();
	try {
		const data = {
			text: "a".repeat(2038) + "😀é\u0000".repeat(700),
			name: "Boundary",
			status: "queued",
			sendMode: "local",
			nested: { value: null, unicode: "漢字" },
		};
		f.mutate(() =>
			f.db
				.prepare("INSERT INTO entities VALUES(?,?,?,?,?)")
				.run(
					"boundary",
					"tenant",
					"campaigns",
					JSON.stringify(data),
					"created",
				),
		);
		const saved = control(f, "boundary"),
			expected = Buffer.from(
				f.db.prepare("SELECT data FROM entities WHERE id=?").get("boundary")
					.data,
			);
		assert.equal(expected[2047], 0xf0);
		assert.equal(expected[2048], 0x9f);
		assert.equal(expected.length, saved.metadata.bytes);
		control(f, "boundary", "cancel");
		const before = f.db.prepare("SELECT total_changes() n").get().n;
		const offsets = Array.from(
				{ length: Math.ceil(expected.length / 2048) },
				(_, i) => i * 2048,
			).reverse(),
			chunks = new Map();
		for (const offset of offsets) {
			const r = request(saved, offset),
				actual = page(f, r),
				bytes = Buffer.from(actual.chunk, "base64");
			assert.equal(actual.status, "paused");
			assert.equal(actual.offset, offset);
			assert.equal(
				actual.nextOffset,
				offset + 2048 >= expected.length ? null : offset + 2048,
			);
			assert.deepEqual(
				bytes,
				expected.subarray(offset, Math.min(offset + 2048, expected.length)),
			);
			assert.ok(bytes.length <= 2048);
			chunks.set(offset, bytes);
		}
		const result = Buffer.concat(
			[...chunks].sort(([a], [b]) => a - b).map(([, bytes]) => bytes),
		);
		assert.deepEqual(result, expected);
		assert.equal(
			createHash("sha256").update(result).digest("hex"),
			saved.metadata.digest,
		);
		assert.equal(JSON.parse(result.toString("utf8")).text, data.text);
		assert.deepEqual(page(f, request(saved)), page(f, request(saved)));
		assert.throws(
			() => page(f, request(saved, Math.ceil(expected.length / 2048) * 2048)),
			(error) => error.status === 400,
		);
		assert.equal(f.db.prepare("SELECT total_changes() n").get().n, before);
	} finally {
		f.close();
	}
});

test("published sidecar result requires the original actor on every request and a renewed session receives fresh evidence only", async () => {
	const f = await createPublish0018Fixture();
	try {
		f.advance();
		assert.equal(f.step().step, "publish");
		assert.equal(
			f.db.prepare("SELECT count(*) n FROM campaign_runtime_status").get().n,
			1,
		);
		const saved = control(f, "campaign"),
			r = request(saved),
			expected = page(f, r);
		f.mutate(() => {
			f.db
				.prepare("INSERT INTO users VALUES(?,?,?,?,?)")
				.run(
					"other-owner",
					"tenant",
					"OWNER@EXAMPLE.INVALID",
					"Other",
					"synthetic",
				);
			f.db
				.prepare("INSERT INTO sessions VALUES(?,?,?)")
				.run("other-owner-session", "other-owner", 9999999999999);
			f.db
				.prepare("INSERT INTO sessions VALUES(?,?,?)")
				.run("renewed-owner-session", "actor", 9999999999999);
		});
		const foreign = { ...r, session: "other-owner-session" },
			renewed = { ...r, session: "renewed-owner-session" };
		assert.throws(
			() => page(f, foreign),
			(error) => error.status === 404,
		);
		f.db.exec("BEGIN");
		const original = prove(f, r);
		assert.throws(() => finish(f, original, renewed));
		assert.throws(() => finish(f, original, r));
		f.db.exec("ROLLBACK");
		f.mutate(() =>
			f.db.prepare("DELETE FROM sessions WHERE token=?").run(r.session),
		);
		const before = f.db.prepare("SELECT total_changes() n").get().n;
		assert.throws(
			() => page(f, r),
			(error) => error.status === 401,
		);
		assert.deepEqual(page(f, renewed), expected);
		assert.equal(f.db.prepare("SELECT total_changes() n").get().n, before);
	} finally {
		f.close();
	}
});
