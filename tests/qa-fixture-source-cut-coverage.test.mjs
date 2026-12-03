import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import * as api from "../server/intake/fixture-source-cut-coverage.mjs";

const saved = {
	NODE_ENV: process.env.NODE_ENV,
	AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME,
};
test.before(() => {
	process.env.NODE_ENV = "test";
	delete process.env.AWS_LAMBDA_FUNCTION_NAME;
});
test.after(() => {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});
const hash = (c) => c.repeat(64);
function sample(count = 1) {
	const identity = {
		installationId: "i",
		tenantId: "t",
		generationId: "g",
		epochId: "e",
		policyVersion: "p",
		sessionId: "s",
		mainDev: "1",
		mainIno: "2",
		spoolDev: "3",
		spoolIno: "4",
	};
	const heads = {
		spoolHeadSha256: hash("a"),
		spoolJournalSha256: hash("b"),
		mainHeadSha256: hash("c"),
		mainJournalSha256: hash("d"),
		admissionCutSha256: hash("e"),
	};
	const entries = Array.from({ length: count }, (_, index) => ({
		sequence: String(index + 1),
		intentId: `intent-${index}`,
		kind: "unsubscribe",
		envelopeSha256: hash("a"),
		payloadSha256: hash("b"),
		topicSha256: null,
		messageSha256: null,
		mappingSha256: null,
	}));
	return {
		identity,
		heads,
		entries,
		markers: entries.map((row) => ({
			intentId: row.intentId,
			payloadSha256: row.payloadSha256,
			state: "applied",
		})),
		conflicts: [
			{
				deliverySha256: createHash("sha256")
					.update("posta/private-replay-barrier/v1\0i\0t")
					.digest("hex"),
				tag: "POSTA_INTERNAL_REPLAY_BARRIER_V1",
			},
		],
	};
}
const capture = (value) =>
	api.captureFixtureSourceCut({
		identity: value.identity,
		heads: value.heads,
		entries: value.entries,
		conflicts: value.conflicts,
	});
function closed(result) {
	for (const key of [
		"sourceCoverageVerified",
		"replayCoverageVerified",
		"journalAuthenticated",
		"containmentVerified",
		"removalPermitted",
		"clean",
		"ack",
		"deletePermitted",
		"send",
		"production",
	])
		assert.equal(result[key], false, key);
	assert.ok(Object.isFrozen(result));
	assert.ok(
		Object.values(result).every((value) => typeof value !== "function"),
	);
}

test("arbitrary declared post-replay heads and even an empty declared set never become verified coverage", () => {
	assert.deepEqual(Object.keys(api).sort(), [
		"captureFixtureSourceCut",
		"compareFixtureReplayCoverage",
	]);
	for (const count of [0, 1]) {
		const value = sample(count),
			token = capture(value),
			before = api.compareFixtureReplayCoverage(token, value);
		const changed = structuredClone(value);
		for (const field of [
			"spoolHeadSha256",
			"spoolJournalSha256",
			"mainHeadSha256",
			"mainJournalSha256",
		])
			changed.heads[field] = hash("f");
		const result = api.compareFixtureReplayCoverage(token, changed);
		assert.equal(result.sourceCutSha256, before.sourceCutSha256);
		assert.notEqual(result.coverageSha256, before.coverageSha256);
		assert.equal(result.fixtureMarkersMatch, true);
		closed(result);
		assert.deepEqual(api.compareFixtureReplayCoverage(token, changed), result);
	}
});

test("source and comparison inputs are captured by value, without issuing a reusable removal authority", () => {
	const source = sample(),
		original = structuredClone(source),
		token = capture(source);
	source.identity.mainIno = "999";
	source.heads.mainHeadSha256 = hash("0");
	source.entries[0].payloadSha256 = hash("f");
	source.conflicts[0].tag = "changed";
	const result = api.compareFixtureReplayCoverage(token, original);
	closed(result);
	assert.throws(() => api.compareFixtureReplayCoverage(token, source));
	const same = api.compareFixtureReplayCoverage(
		token,
		structuredClone(original),
	);
	assert.deepEqual(result, same);
	assert.throws(() =>
		api.compareFixtureReplayCoverage(structuredClone(token), original),
	);
});

test("declared collection is bounded and exact; duplicate, sparse and accessor entries are refused without executing getters", () => {
	const maximum = sample(100);
	closed(api.compareFixtureReplayCoverage(capture(maximum), maximum));
	assert.throws(() => capture(sample(101)));
	const duplicate = sample(2);
	duplicate.entries[1].intentId = duplicate.entries[0].intentId;
	assert.throws(() => capture(duplicate));
	const sparse = sample(2);
	delete sparse.entries[0];
	assert.throws(() => capture(sparse));
	const access = sample();
	let called = 0;
	Object.defineProperty(access.entries, "0", {
		get() {
			called++;
			throw Error("must not execute");
		},
		enumerable: true,
	});
	assert.throws(() => capture(access));
	assert.equal(called, 0);
	const symbol = sample();
	symbol.entries[Symbol("extra")] = 1;
	assert.throws(() => capture(symbol));
});

test("existing token cannot be compared outside test mode or inside a Lambda environment", () => {
	const source = sample(),
		token = capture(source);
	for (const mode of ["production", "development"]) {
		process.env.NODE_ENV = mode;
		try {
			assert.throws(() => capture(source));
			assert.throws(() => api.compareFixtureReplayCoverage(token, source));
		} finally {
			process.env.NODE_ENV = "test";
		}
	}
	process.env.AWS_LAMBDA_FUNCTION_NAME = "fixture-function";
	try {
		assert.throws(() => capture(source));
		assert.throws(() => api.compareFixtureReplayCoverage(token, source));
	} finally {
		delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	}
	closed(api.compareFixtureReplayCoverage(token, source));
});
