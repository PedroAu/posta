// Pure fixture comparison. Its input digests are assertions by the fixture,
// not authenticated journals, containment, fence, or a removal capability.
import { createHash } from "node:crypto";
import { types } from "node:util";
import { capturePlainData } from "../plain-data.mjs";

const unavailable = () => new Error("fixture source coverage unavailable");
const cuts = new WeakMap();
const hex = /^[a-f0-9]{64}$/;
const id = /^[A-Za-z0-9._-]{1,128}$/;
const dec = /^(0|[1-9][0-9]{0,19})$/;
const identityFields = [
	"installationId",
	"tenantId",
	"generationId",
	"epochId",
	"policyVersion",
	"sessionId",
	"mainDev",
	"mainIno",
	"spoolDev",
	"spoolIno",
];
const itemFields = [
	"sequence",
	"intentId",
	"kind",
	"envelopeSha256",
	"payloadSha256",
	"topicSha256",
	"messageSha256",
	"mappingSha256",
];
const headFields = [
	"spoolHeadSha256",
	"spoolJournalSha256",
	"mainHeadSha256",
	"mainJournalSha256",
	"admissionCutSha256",
];
const tag = "POSTA_INTERNAL_REPLAY_BARRIER_V1";
function environment() {
	if (process.env.NODE_ENV !== "test" || process.env.AWS_LAMBDA_FUNCTION_NAME)
		throw unavailable();
}
function exact(value, fields) {
	const result = capturePlainData(value, fields);
	if (
		Reflect.ownKeys(result).length !== fields.length ||
		fields.some((field) => !(field in result))
	)
		throw unavailable();
	return result;
}
function array(value, max) {
	if (!Array.isArray(value) || types.isProxy(value)) throw unavailable();
	const descriptors = Object.getOwnPropertyDescriptors(value),
		n = descriptors.length?.value;
	if (
		!Number.isSafeInteger(n) ||
		n < 0 ||
		n > max ||
		Reflect.ownKeys(descriptors).some(
			(k) =>
				typeof k !== "string" ||
				(k !== "length" &&
					(!/^(0|[1-9][0-9]*)$/.test(k) ||
						Number(k) >= n ||
						!("value" in descriptors[k]))),
		)
	)
		throw unavailable();
	return Array.from({ length: n }, (_, i) => {
		if (!(String(i) in descriptors)) throw unavailable();
		return descriptors[String(i)].value;
	});
}
function identity(value) {
	const x = exact(value, identityFields);
	for (const field of identityFields)
		if (
			typeof x[field] !== "string" ||
			!(field.endsWith("Dev") || field.endsWith("Ino") ? dec : id).test(
				x[field],
			)
		)
			throw unavailable();
	return Object.fromEntries(identityFields.map((field) => [field, x[field]]));
}
function heads(value) {
	const x = exact(value, headFields);
	for (const field of headFields)
		if (typeof x[field] !== "string" || !hex.test(x[field]))
			throw unavailable();
	return Object.fromEntries(headFields.map((field) => [field, x[field]]));
}
function entries(value) {
	const seen = new Set();
	return array(value, 100).map((raw, index) => {
		const x = exact(raw, itemFields);
		if (
			x.sequence !== String(index + 1) ||
			typeof x.intentId !== "string" ||
			!id.test(x.intentId) ||
			seen.has(x.intentId) ||
			!["unsubscribe", "sns"].includes(x.kind)
		)
			throw unavailable();
		seen.add(x.intentId);
		if (
			![x.envelopeSha256, x.payloadSha256].every(
				(v) => typeof v === "string" && hex.test(v),
			)
		)
			throw unavailable();
		const sns = [x.topicSha256, x.messageSha256, x.mappingSha256];
		if (
			x.kind === "sns"
				? !sns.every((v) => typeof v === "string" && hex.test(v))
				: !sns.every((v) => v === null)
		)
			throw unavailable();
		return Object.fromEntries(itemFields.map((field) => [field, x[field]]));
	});
}
function barrier(identity) {
	return createHash("sha256")
		.update("posta/private-replay-barrier/v1\0")
		.update(identity.installationId)
		.update("\0")
		.update(identity.tenantId)
		.digest("hex");
}
function exactBarrier(value, identity) {
	const conflicts = array(value, 2);
	if (conflicts.length !== 1) throw unavailable();
	const conflict = exact(conflicts[0], ["deliverySha256", "tag"]);
	if (conflict.deliverySha256 !== barrier(identity) || conflict.tag !== tag)
		throw unavailable();
	return { deliverySha256: conflict.deliverySha256, tag };
}
function canonical(value) {
	return Buffer.from(JSON.stringify(value), "utf8");
}
function digest(value) {
	return createHash("sha256").update(canonical(value)).digest("hex");
}

// The opaque token snapshots the data only; no booleans assert real admission
// closure or independent provenance. Those remain external prerequisites.
export function captureFixtureSourceCut(input) {
	environment();
	const value = exact(input, ["identity", "heads", "entries", "conflicts"]);
	const cutIdentity = identity(value.identity);
	const snapshot = {
		protocol: "POSTA_FIXTURE_SOURCE_CUT_V1",
		identity: cutIdentity,
		heads: heads(value.heads),
		entries: entries(value.entries),
		barrier: exactBarrier(value.conflicts, cutIdentity),
	};
	const token = Object.freeze(Object.create(null));
	cuts.set(token, { snapshot, cutSha256: digest(snapshot) });
	return token;
}

export function compareFixtureReplayCoverage(token, input) {
	environment();
	const cut = token && typeof token === "object" ? cuts.get(token) : undefined;
	if (!cut) throw unavailable();
	const value = exact(input, [
		"identity",
		"heads",
		"entries",
		"markers",
		"conflicts",
	]);
	const replayIdentity = identity(value.identity),
		replayHeads = heads(value.heads),
		replayEntries = entries(value.entries);
	if (
		JSON.stringify(replayIdentity) !== JSON.stringify(cut.snapshot.identity) ||
		replayHeads.admissionCutSha256 !== cut.snapshot.heads.admissionCutSha256 ||
		JSON.stringify(replayEntries) !== JSON.stringify(cut.snapshot.entries)
	)
		throw unavailable();
	const markers = array(value.markers, 100).map((raw, index) => {
		const x = exact(raw, ["intentId", "payloadSha256", "state"]);
		const expected = replayEntries[index];
		if (
			!expected ||
			x.intentId !== expected.intentId ||
			x.payloadSha256 !== expected.payloadSha256 ||
			x.state !== "applied"
		)
			throw unavailable();
		return {
			intentId: x.intentId,
			payloadSha256: x.payloadSha256,
			state: x.state,
		};
	});
	if (markers.length !== replayEntries.length) throw unavailable();
	const conflict = exactBarrier(value.conflicts, replayIdentity);
	if (JSON.stringify(conflict) !== JSON.stringify(cut.snapshot.barrier))
		throw unavailable();
	const coverage = {
		protocol: "POSTA_FIXTURE_REPLAY_COVERAGE_V1",
		sourceCutSha256: cut.cutSha256,
		identity: replayIdentity,
		heads: replayHeads,
		entries: replayEntries,
		markers,
		barrier: { deliverySha256: conflict.deliverySha256, tag },
	};
	return Object.freeze({
		protocol: coverage.protocol,
		sourceCutSha256: cut.cutSha256,
		coverageSha256: digest(coverage),
		fixtureContentMatches: true,
		fixtureMarkersMatch: true,
		fixtureExactBarrierOnly: true,
		sourceCoverageVerified: false,
		replayCoverageVerified: false,
		journalAuthenticated: false,
		containmentVerified: false,
		removalPermitted: false,
		clean: false,
		ack: false,
		deletePermitted: false,
		send: false,
		production: false,
	});
}
