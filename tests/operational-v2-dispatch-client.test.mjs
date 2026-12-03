import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
	buildOperationalV2AuthorityResponse,
	captureOperationalV2AuthorityRequest,
} from "../server/intake/operational-v2-authority-protocol.mjs";
import {
	createOperationalV2DispatchChannelFixture,
	createOperationalV2DispatchClient,
	loadOperationalV2DispatchChannel,
	assertOperationalV2DispatchClient,
} from "../server/intake/operational-v2-dispatch-client.mjs";
import { createOperationalV2AuthorityFixture } from "./helpers/operational-v2-authority-fixture.mjs";

const originalEnvironment = Object.freeze({
	NODE_ENV: process.env.NODE_ENV,
	AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME,
	POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
});
let authorityFixture;

before(async () => {
	process.env.NODE_ENV = "production";
	process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-v2-dispatch-client-fixture";
	authorityFixture = await createOperationalV2AuthorityFixture();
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

const base = Object.freeze({
	operationId: "operation-v2-client",
	operationType: "nonce",
	expectedVersion: "0",
	previousPosition: "0",
	previousCommitment: "a".repeat(64),
});
const full = Object.freeze({
	...base,
	position: "1",
	nextCommitment: "b".repeat(64),
});

function result(remoteState, operation) {
	return {
		transport: "RESPONSE_RECEIVED",
		remoteState,
		...(operation === undefined ? {} : { operation }),
		clean: false,
		admission: false,
		ack: false,
	};
}

function clientFor(handler) {
	const channel = createOperationalV2DispatchChannelFixture({
		exchange: async (method, body) => {
			const request = captureOperationalV2AuthorityRequest(
				method,
				JSON.parse(body),
			);
			const response = buildOperationalV2AuthorityResponse(
				method,
				request,
				body,
				handler(method, request.payload),
			);
			return Buffer.from(JSON.stringify(response));
		},
	});
	return createOperationalV2DispatchClient({
		bindings: authorityFixture.bindings,
		verifiedHandover: authorityFixture.verifiedHandover,
		channel,
	});
}

test("production channel loader is zero-argument and fails closed outside its fixed role", () => {
	assert.throws(() => loadOperationalV2DispatchChannel(), /unavailable/);
	assert.throws(
		() => loadOperationalV2DispatchChannel({ fd: 23 }),
		/unavailable/,
	);
});

test("reserve, explicit observation, confirm and terminal observation preserve the V2 contract", async () => {
	const calls = [];
	const client = clientFor((method, payload) => {
		calls.push([method, payload]);
		if (method === "observe")
			return result(
				Object.hasOwn(payload, "position") ? "CONFIRMED" : "PREPARED",
			);
		return result("UNCERTAIN");
	});
	assert.equal((await client.reserve(base)).remoteState, "UNCERTAIN");
	assert.equal(client.status().uncertain, true);
	assert.equal((await client.observe(base)).remoteState, "PREPARED");
	assert.equal((await client.confirm(full)).remoteState, "UNCERTAIN");
	assert.equal((await client.observe(full)).remoteState, "CONFIRMED");
	assert.equal(client.status().uncertain, true);
	assert.deepEqual(
		calls.map(([method]) => method),
		["reserve", "observe", "confirm", "observe"],
	);
	assert.equal(client.status().productionReady, false);
	await client.closeAndWait();
});

test("transport loss invalidates the channel until a cold reopen", async () => {
	let lost = true;
	const channel = createOperationalV2DispatchChannelFixture({
		exchange: async (method, body) => {
			if (lost) {
				lost = false;
				throw new Error("lost");
			}
			const request = captureOperationalV2AuthorityRequest(
				method,
				JSON.parse(body),
			);
			return Buffer.from(
				JSON.stringify(
					buildOperationalV2AuthorityResponse(
						method,
						request,
						body,
						result("REJECTED"),
					),
				),
			);
		},
	});
	const client = createOperationalV2DispatchClient({
		bindings: authorityFixture.bindings,
		verifiedHandover: authorityFixture.verifiedHandover,
		channel,
	});
	assert.equal((await client.reserve(base)).transport, "UNKNOWN");
	assert.equal(client.status().uncertain, true);
	assert.equal(client.status().channelBroken, true);
	await assert.rejects(client.observe(base), /unavailable/);
	await client.closeAndWait();
});

test("all cancellation recovery phases delegate to the durable Python state machine", async () => {
	const calls = [];
	const client = clientFor((method) => {
		calls.push(method);
		if (method === "discoverPrepared") return result("PREPARED", base);
		if (method === "observe") {
			const occurrence = calls.filter((item) => item === "observe").length;
			return result(
				occurrence === 1
					? "PREPARED"
					: occurrence === 2
						? "CANCELLING"
						: "CANCELLED",
			);
		}
		return result("UNCERTAIN");
	});
	assert.equal((await client.discoverPrepared({})).remoteState, "PREPARED");
	assert.equal((await client.observe(base)).remoteState, "PREPARED");
	assert.equal((await client.claimCancellation(base)).remoteState, "UNCERTAIN");
	assert.equal((await client.observe(base)).remoteState, "CANCELLING");
	assert.equal(
		(await client.finalizeCancellation(full)).remoteState,
		"UNCERTAIN",
	);
	assert.equal((await client.observe(full)).remoteState, "CANCELLED");
	assert.equal(client.status().uncertain, true);
	await client.closeAndWait();
});

test("read methods and recovery barrier retain closed gates", async () => {
	const client = clientFor((method) =>
		method === "observeHead" ? result("CONFIRMED") : result("UNCERTAIN"),
	);
	const head = await client.observeHead({
		expectedVersion: "0",
		previousPosition: "0",
		previousCommitment: "a".repeat(64),
	});
	assert.equal(head.remoteState, "CONFIRMED");
	assert.equal(
		(await client.installRecoveryBarrier(base)).remoteState,
		"UNCERTAIN",
	);
	assert.equal(client.status().admission, false);
	assert.equal(client.status().ack, false);
	await client.closeAndWait();
});

test("client identity remains valid during one RPC while concurrent calls remain refused", async () => {
	let complete;
	const pending = new Promise((resolve) => {
		complete = resolve;
	});
	const channel = createOperationalV2DispatchChannelFixture({
		exchange: async (method, body) => {
			await pending;
			const request = captureOperationalV2AuthorityRequest(
				method,
				JSON.parse(body),
			);
			return Buffer.from(
				JSON.stringify(
					buildOperationalV2AuthorityResponse(
						method,
						request,
						body,
						result("CONFIRMED"),
					),
				),
			);
		},
	});
	const client = createOperationalV2DispatchClient({
		channel,
		bindings: authorityFixture.bindings,
		verifiedHandover: authorityFixture.verifiedHandover,
	});
	const payload = {
		expectedVersion: "0",
		previousPosition: "0",
		previousCommitment: "a".repeat(64),
	};
	const observed = client.observeHead(payload);
	assert.equal(client.status().busy, true);
	assert.equal(assertOperationalV2DispatchClient(client).storeId, "main");
	assert.throws(
		() => assertOperationalV2DispatchClient({ ...client }),
		/unavailable/,
	);
	await assert.rejects(client.observeHead(payload), /unavailable/);
	complete();
	assert.equal((await observed).remoteState, "CONFIRMED");
	await client.closeAndWait();
	assert.throws(() => assertOperationalV2DispatchClient(client), /unavailable/);
});
