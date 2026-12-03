import assert from "node:assert/strict";
import { before, test } from "node:test";
import { createOperationalV2AuthorityFixture } from "./helpers/operational-v2-authority-fixture.mjs";
import { createOperationalV2WitnessRelay } from "../server/intake/operational-v2-witness-relay.mjs";
import {
	captureWitnessChannelRequest,
	captureWitnessChannelResponse,
	witnessRequestForObservation,
	WITNESS_CHANNEL_PROTOCOL,
} from "../server/intake/operational-v2-witness-channel-protocol.mjs";
import { verifyOperationalV2WitnessObservation } from "../server/intake/operational-v2-witness-observation.mjs";

let fixture;
let plans;
before(async () => {
	const old = {
		NODE_ENV: process.env.NODE_ENV,
		AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME,
	};
	process.env.NODE_ENV = "production";
	process.env.AWS_LAMBDA_FUNCTION_NAME = "witness-relay-test";
	try {
		fixture = await createOperationalV2AuthorityFixture();
		plans = Object.fromEntries(
			["main", "dlq"].map((kind) => [
				kind,
				JSON.parse(fixture.artifacts[`${kind}PlanBytes`]),
			]),
		);
	} finally {
		for (const [name, value] of Object.entries(old))
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
	}
});
function request(kind = "main", id = "1", challengeByte = 1) {
	return {
		protocol: WITNESS_CHANNEL_PROTOCOL,
		id,
		op: "observe",
		kind,
		challenge: Buffer.alloc(32, challengeByte).toString("base64url"),
		operationId: plans[kind].operationId,
		minimumWitnessVersion: "0",
		expectedRootVersion: plans[kind].pending.rootVersion,
		expectedBindingDigest: plans[kind].pending.bindingDigest,
	};
}
function relayFor(override, timeoutMs = 1000) {
	const calls = [];
	const closes = [];
	const observer = (kind) => ({
		async observe(req, context) {
			calls.push({ kind, req, signal: context.signal });
			if (override) return override(req, context, kind);
			return (
				await fixture.observerFetch(
					fixture.environment[`${kind}WitnessEndpoint`],
					{ body: JSON.stringify(req) },
				)
			).json();
		},
		async closeAndWait() {
			closes.push(kind);
		},
	});
	return {
		calls,
		closes,
		relay: createOperationalV2WitnessRelay({
			mainPlan: plans.main,
			dlqPlan: plans.dlq,
			mainObserver: observer("main"),
			dlqObserver: observer("dlq"),
			timeoutMs,
		}),
	};
}

test("wire request is observe-only, exact, and uses lossless canonical uint64 ids", () => {
	const valid = request();
	assert.equal(
		captureWitnessChannelRequest({ ...valid, id: "18446744073709551615" }).id,
		"18446744073709551615",
	);
	assert.equal(witnessRequestForObservation(valid).request, "observe");
	for (const change of [
		{ id: 1 },
		{ id: "0" },
		{ id: "01" },
		{ id: "18446744073709551616" },
		{ op: "reserve" },
		{ protocol: "POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1" },
		{ endpoint: "https://evil.invalid" },
		{ kind: "spool" },
		{ operationId: "bad" },
		{ challenge: valid.challenge.slice(1) },
		{ minimumWitnessVersion: "-1" },
	])
		assert.throws(() => captureWitnessChannelRequest({ ...valid, ...change }));
	const accessor = { ...valid };
	Object.defineProperty(accessor, "id", {
		get() {
			throw Error("must not run");
		},
	});
	assert.throws(
		() => captureWitnessChannelRequest(accessor),
		(error) => error.message !== "must not run",
	);
});

test("relay routes main and dlq only to fixed observers and preserves signed proofs", async () => {
	const { relay, calls, closes } = relayFor();
	for (const [kind, id, byte] of [
		["main", "1", 1],
		["dlq", "2", 2],
	]) {
		const frame = request(kind, id, byte);
		const response = await relay.observe(frame);
		const verified = verifyOperationalV2WitnessObservation({
			raw: response.signedObservation,
			publicKey: fixture.witnessKeys[kind].publicKey,
			pins: JSON.parse(fixture.artifacts[`${kind}WitnessPinsBytes`]),
			plan: plans[kind],
			canonicalPlan: Buffer.from(JSON.stringify(plans[kind])),
			challenge: frame.challenge,
		});
		assert.equal(verified.observation.state.state, "RESOLVED");
		for (const patch of [
			{ id: "3" },
			{ kind: kind === "main" ? "dlq" : "main" },
			{ protocol: "POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1" },
			{ signedObservation: { ...response.signedObservation, send: true } },
		])
			assert.throws(() =>
				captureWitnessChannelResponse({ ...response, ...patch }, frame),
			);
	}
	assert.deepEqual(
		calls.map((x) => x.kind),
		["main", "dlq"],
	);
	assert.equal(calls[0].req.request, "observe");
	assert.equal(Object.hasOwn(calls[0].req, "endpoint"), false);
	assert.equal(relay.status().send, false);
	assert.equal((await relay.closeAndWait()).closed, true);
	assert.deepEqual(closes.sort(), ["dlq", "main"]);
});

test("wrong fixed plan, duplicate sequence or challenge closes before another external call", async () => {
	for (const patch of [
		{ expectedRootVersion: "999" },
		{ operationId: "0".repeat(64) },
		{ expectedBindingDigest: "0".repeat(64) },
	]) {
		const { relay, calls } = relayFor();
		await assert.rejects(relay.observe({ ...request(), ...patch }));
		assert.equal(calls.length, 0);
		assert.equal(relay.status().closed, true);
	}
	for (const next of [request("main", "1", 2), request("main", "2", 1)]) {
		const { relay, calls } = relayFor();
		await relay.observe(request());
		await assert.rejects(relay.observe(next));
		assert.equal(calls.length, 1);
		assert.equal(relay.status().uncertain, true);
	}
});

test("timeout aborts transport and a late signed response cannot reopen the relay", async () => {
	let resolve;
	const pending = new Promise((r) => {
		resolve = r;
	});
	const { relay, calls } = relayFor(() => pending, 20);
	await assert.rejects(relay.observe(request()));
	assert.equal(calls[0].signal.aborted, true);
	resolve(
		await (
			await fixture.observerFetch(fixture.environment.mainWitnessEndpoint, {
				body: JSON.stringify(calls[0].req),
			})
		).json(),
	);
	const status = await relay.closeAndWait();
	assert.equal(status.busy, false);
	assert.equal(status.uncertain, true);
	await assert.rejects(relay.observe(request("main", "2", 2)));
	assert.equal(calls.length, 1);
});

test("supervisor close drains a pending observation and never retries", async () => {
	const { relay, calls } = relayFor(() => new Promise(() => {}));
	const observing = relay.observe(request());
	const rejected = assert.rejects(observing);
	await Promise.resolve();
	const status = await relay.closeAndWait();
	await rejected;
	assert.equal(status.busy, false);
	assert.equal(status.closed, true);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].signal.aborted, true);
});

test("coordinator channel and pinned relay carry both signed witnesses without an authority RPC", async () => {
	const {
		createOperationalV2WitnessChannelFixture,
		observeOperationalV2WitnessChannel,
		closeOperationalV2WitnessChannel,
	} = await import("../server/intake/operational-v2-witness-channel.mjs");
	const old = {
		NODE_ENV: process.env.NODE_ENV,
		POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
	};
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
	const { relay, calls } = relayFor();
	let channel;
	try {
		channel = createOperationalV2WitnessChannelFixture({
			exchange: async (frame) =>
				Buffer.from(JSON.stringify(await relay.observe(frame))),
			close: () => relay.closeAndWait(),
		});
		for (const [kind, byte] of [
			["main", 21],
			["dlq", 22],
		]) {
			const frame = request(kind, "1", byte);
			const { protocol: _protocol, id: _id, op: _op, ...payload } = frame;
			const raw = await observeOperationalV2WitnessChannel(channel, payload);
			const proof = verifyOperationalV2WitnessObservation({
				raw,
				publicKey: fixture.witnessKeys[kind].publicKey,
				pins: JSON.parse(fixture.artifacts[`${kind}WitnessPinsBytes`]),
				plan: plans[kind],
				canonicalPlan: Buffer.from(JSON.stringify(plans[kind])),
				challenge: payload.challenge,
			});
			assert.equal(proof.observation.state.kind, kind);
		}
		assert.equal(relay.status().lastSequence, "2");
		assert.equal(relay.status().ack, false);
		assert.deepEqual(
			calls.map((call) => call.req.request),
			["observe", "observe"],
		);
	} finally {
		if (channel) await closeOperationalV2WitnessChannel(channel);
		for (const [name, value] of Object.entries(old))
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
	}
});
