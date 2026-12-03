import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	captureFixtureSourceCut,
	compareFixtureReplayCoverage,
} from "../server/intake/fixture-source-cut-coverage.mjs";

const before = process.env.NODE_ENV;
test.before(() => {
	process.env.NODE_ENV = "test";
});
test.after(() => {
	if (before === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = before;
});
const h = (c) => c.repeat(64);
function sample() {
	const identity = {
		installationId: "i",
		tenantId: "t",
		generationId: "g",
		epochId: "e",
		policyVersion: "p",
		sessionId: "session",
		mainDev: "1",
		mainIno: "2",
		spoolDev: "3",
		spoolIno: "4",
	};
	const heads = {
		spoolHeadSha256: h("a"),
		spoolJournalSha256: h("b"),
		mainHeadSha256: h("c"),
		mainJournalSha256: h("d"),
		admissionCutSha256: h("e"),
	};
	const entries = [
		{
			sequence: "1",
			intentId: "one",
			kind: "unsubscribe",
			envelopeSha256: h("a"),
			payloadSha256: h("b"),
			topicSha256: null,
			messageSha256: null,
			mappingSha256: null,
		},
		{
			sequence: "2",
			intentId: "two",
			kind: "sns",
			envelopeSha256: h("c"),
			payloadSha256: h("d"),
			topicSha256: h("e"),
			messageSha256: h("f"),
			mappingSha256: h("0"),
		},
	];
	const markers = entries.map((x) => ({
		intentId: x.intentId,
		payloadSha256: x.payloadSha256,
		state: "applied",
	}));
	const deliverySha256 = createHash("sha256")
		.update("posta/private-replay-barrier/v1\0")
		.update("i")
		.update("\0")
		.update("t")
		.digest("hex");
	return {
		identity,
		heads,
		entries,
		markers,
		conflicts: [{ deliverySha256, tag: "POSTA_INTERNAL_REPLAY_BARRIER_V1" }],
	};
}
const cut = (s) =>
	captureFixtureSourceCut({
		identity: s.identity,
		heads: s.heads,
		entries: s.entries,
		conflicts: s.conflicts,
	});
const clone = (s) => structuredClone(s);
test("fixture cut snapshots bytes and leaves all real gates closed", () => {
	const source = sample(),
		token = cut(source),
		replay = clone(source);
	source.entries[0].payloadSha256 = h("f");
	const result = compareFixtureReplayCoverage(token, replay);
	assert.equal(result.fixtureContentMatches, true);
	assert.equal(result.fixtureMarkersMatch, true);
	assert.equal(result.fixtureExactBarrierOnly, true);
	for (const field of [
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
		assert.equal(result[field], false);
	assert.match(result.sourceCutSha256, /^[a-f0-9]{64}$/);
	assert.match(result.coverageSha256, /^[a-f0-9]{64}$/);
});
for (const [name, mutate] of [
	[
		"payload",
		(s) => {
			s.entries[0].payloadSha256 = h("f");
		},
	],
	[
		"envelope",
		(s) => {
			s.entries[0].envelopeSha256 = h("f");
		},
	],
	[
		"SNS topic",
		(s) => {
			s.entries[1].topicSha256 = h("a");
		},
	],
	[
		"SNS message",
		(s) => {
			s.entries[1].messageSha256 = h("a");
		},
	],
	[
		"SNS mapping",
		(s) => {
			s.entries[1].mappingSha256 = h("a");
		},
	],
	[
		"marker digest",
		(s) => {
			s.markers[0].payloadSha256 = h("f");
		},
	],
	[
		"missing marker",
		(s) => {
			s.markers.pop();
		},
	],
	[
		"pending marker",
		(s) => {
			s.markers[0].state = "pending";
		},
	],
	[
		"physical inode",
		(s) => {
			s.identity.spoolIno = "9";
		},
	],
	[
		"generation",
		(s) => {
			s.identity.generationId = "other";
		},
	],
	[
		"session",
		(s) => {
			s.identity.sessionId = "other";
		},
	],
	[
		"admission cut",
		(s) => {
			s.heads.admissionCutSha256 = h("1");
		},
	],
	[
		"order",
		(s) => {
			s.entries.reverse();
		},
	],
	[
		"missing intent",
		(s) => {
			s.entries.pop();
			s.markers.pop();
		},
	],
	[
		"no barrier",
		(s) => {
			s.conflicts = [];
		},
	],
	[
		"foreign conflict",
		(s) => {
			s.conflicts.push({ deliverySha256: h("b"), tag: "other" });
		},
	],
	[
		"barrier bytes",
		(s) => {
			s.conflicts[0].deliverySha256 = h("b");
		},
	],
	[
		"barrier tag",
		(s) => {
			s.conflicts[0].tag = "other";
		},
	],
])
	test(`rejects ${name}`, () => {
		const s = sample(),
			token = cut(s),
			changed = clone(s);
		mutate(changed);
		assert.throws(() => compareFixtureReplayCoverage(token, changed));
	});
test("rejects unbranded tokens, accessors and production", () => {
	const s = sample();
	assert.throws(() => compareFixtureReplayCoverage({}, s));
	const bad = sample();
	Object.defineProperty(bad.entries[0], "intentId", {
		get() {
			throw Error("getter called");
		},
		enumerable: true,
	});
	assert.throws(() => cut(bad));
	process.env.NODE_ENV = "production";
	try {
		assert.throws(() => cut(s));
	} finally {
		process.env.NODE_ENV = "test";
	}
});
