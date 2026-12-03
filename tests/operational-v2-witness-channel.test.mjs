import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
	closeOperationalV2WitnessChannel,
	createOperationalV2WitnessChannelFixture,
	loadOperationalV2WitnessChannel,
	observeOperationalV2WitnessChannel,
	operationalV2WitnessChannelStatus,
} from "../server/intake/operational-v2-witness-channel.mjs";
import {
	WITNESS_CHANNEL_PROTOCOL,
	witnessRequestForObservation,
} from "../server/intake/operational-v2-witness-channel-protocol.mjs";
import { assertOperationalV2SignedWitness } from "../server/intake/operational-v2-signed-witness.mjs";
import { createOperationalV2AuthorityFixture } from "./helpers/operational-v2-authority-fixture.mjs";

const originalEnvironment = Object.freeze({
	NODE_ENV: process.env.NODE_ENV,
	AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME,
	POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
});
let authority;

before(async () => {
	process.env.NODE_ENV = "production";
	process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-v2-witness-channel-fixture";
	authority = await createOperationalV2AuthorityFixture();
	process.env.NODE_ENV = "test";
	delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	process.env.POSTA_TEST_SLICE = "1";
});

after(() => {
	for (const [name, value] of Object.entries(originalEnvironment)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

function plan(kind) {
	return JSON.parse(authority.artifacts[`${kind}PlanBytes`].toString("utf8"));
}

function request(kind, challengeByte) {
	const selected = plan(kind);
	return {
		kind,
		challenge: Buffer.alloc(32, challengeByte).toString("base64url"),
		operationId: selected.operationId,
		minimumWitnessVersion: "0",
		expectedRootVersion: selected.pending.rootVersion,
		expectedBindingDigest: selected.pending.bindingDigest,
	};
}

async function signedResponse(frame, overrides = {}) {
	const response = await authority.observerFetch(
		`https://${frame.kind}-witness.example.com/v2/witness/observe`,
		{ body: JSON.stringify(witnessRequestForObservation(frame)) },
	);
	const signedObservation = await response.json();
	return Buffer.from(
		JSON.stringify({
			protocol: WITNESS_CHANNEL_PROTOCOL,
			id: frame.id,
			op: "observe",
			kind: frame.kind,
			signedObservation,
			...overrides,
		}),
	);
}

test("production loader is zero-argument and closed outside its fixed FD24 role", () => {
	assert.throws(() => loadOperationalV2WitnessChannel(), /unavailable/);
	assert.throws(
		() => loadOperationalV2WitnessChannel({ fd: 24 }),
		/unavailable/,
	);
});

test("main and dlq observations use sequential IDs and return only unverified signed data", async () => {
	const frames = [];
	const channel = createOperationalV2WitnessChannelFixture({
		exchange: async (frame) => {
			frames.push(frame);
			return signedResponse(frame);
		},
	});
	const main = await observeOperationalV2WitnessChannel(
		channel,
		request("main", 1),
	);
	const dlq = await observeOperationalV2WitnessChannel(
		channel,
		request("dlq", 2),
	);
	assert.deepEqual(
		frames.map(({ protocol, id, op, kind }) => ({ protocol, id, op, kind })),
		[
			{
				protocol: WITNESS_CHANNEL_PROTOCOL,
				id: "1",
				op: "observe",
				kind: "main",
			},
			{
				protocol: WITNESS_CHANNEL_PROTOCOL,
				id: "2",
				op: "observe",
				kind: "dlq",
			},
		],
	);
	assert.equal(main.observation.state.kind, "main");
	assert.equal(dlq.observation.state.kind, "dlq");
	assert.throws(() => assertOperationalV2SignedWitness(main), /unavailable/);
	assert.deepEqual(operationalV2WitnessChannelStatus(channel), {
		closed: false,
		busy: false,
		uncertain: false,
		channelBroken: false,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
		productionReady: false,
	});
	await closeOperationalV2WitnessChannel(channel);
});

test("a reused challenge closes the channel and cannot be retried", async () => {
	let closes = 0;
	const channel = createOperationalV2WitnessChannelFixture({
		exchange: signedResponse,
		close: async () => {
			closes += 1;
		},
	});
	const repeated = request("main", 3);
	await observeOperationalV2WitnessChannel(channel, repeated);
	await assert.rejects(
		observeOperationalV2WitnessChannel(channel, repeated),
		/unavailable/,
	);
	assert.equal(operationalV2WitnessChannelStatus(channel).channelBroken, true);
	await assert.rejects(
		observeOperationalV2WitnessChannel(channel, request("main", 4)),
		/unavailable/,
	);
	await closeOperationalV2WitnessChannel(channel);
	assert.equal(closes, 1);
});

test("response mismatch, oversize and trailing JSON fail closed", async (t) => {
	for (const [name, exchange] of [
		[
			"crossed id",
			async (frame) => signedResponse(frame, { id: String(BigInt(frame.id) + 1n) }),
		],
		[
			"oversize",
			async () => Buffer.alloc(32_769, 65),
		],
		[
			"trailing JSON",
			async (frame) =>
				Buffer.concat([await signedResponse(frame), Buffer.from("{}")]),
		],
	]) {
		await t.test(name, async () => {
			const channel = createOperationalV2WitnessChannelFixture({ exchange });
			await assert.rejects(
				observeOperationalV2WitnessChannel(channel, request("main", 5)),
				/unavailable/,
			);
			assert.equal(
				operationalV2WitnessChannelStatus(channel).channelBroken,
				true,
			);
			await closeOperationalV2WitnessChannel(channel);
		});
	}
});

test("single-flight rejects overlap without dispatching a second request", async () => {
	let release;
	let calls = 0;
	const held = new Promise((resolve) => {
		release = resolve;
	});
	const channel = createOperationalV2WitnessChannelFixture({
		exchange: async (frame) => {
			calls += 1;
			await held;
			return signedResponse(frame);
		},
	});
	const first = observeOperationalV2WitnessChannel(channel, request("main", 6));
	await assert.rejects(
		observeOperationalV2WitnessChannel(channel, request("dlq", 7)),
		/unavailable/,
	);
	assert.equal(calls, 1);
	release();
	assert.equal((await first).observation.state.kind, "main");
	await closeOperationalV2WitnessChannel(channel);
});

test("a response after the absolute deadline is rejected and latches uncertainty", async () => {
	const originalPerformance = globalThis.performance;
	let clock = 100;
	Object.defineProperty(globalThis, "performance", {
		configurable: true,
		value: Object.freeze({ now: () => clock }),
	});
	try {
		const channel = createOperationalV2WitnessChannelFixture({
			exchange: async (frame) => {
				const response = await signedResponse(frame);
				clock += 35_001;
				return response;
			},
		});
		await assert.rejects(
			observeOperationalV2WitnessChannel(channel, request("main", 8)),
			/unavailable/,
		);
		assert.equal(operationalV2WitnessChannelStatus(channel).uncertain, true);
		assert.equal(
			operationalV2WitnessChannelStatus(channel).channelBroken,
			true,
		);
		await closeOperationalV2WitnessChannel(channel);
	} finally {
		Object.defineProperty(globalThis, "performance", {
			configurable: true,
			value: originalPerformance,
		});
	}
});

test("close drains an active exchange and the late response cannot escape", async () => {
	let release;
	let frame;
	const held = new Promise((resolve) => {
		release = resolve;
	});
	const channel = createOperationalV2WitnessChannelFixture({
		exchange: async (current) => {
			frame = current;
			await held;
			return signedResponse(current);
		},
	});
	const observation = observeOperationalV2WitnessChannel(
		channel,
		request("main", 9),
	);
	while (!frame) await new Promise((resolve) => setImmediate(resolve));
	const closing = closeOperationalV2WitnessChannel(channel);
	release();
	await assert.rejects(observation, /unavailable/);
	const status = await closing;
	assert.equal(status.closed, true);
	assert.equal(status.uncertain, true);
	assert.equal(status.productionReady, false);
});
