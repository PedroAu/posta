import assert from "node:assert/strict";
import test from "node:test";
import {
	createOperationalDomainChannelFixture,
	decodeOperationalDomainFrame,
	encodeOperationalDomainFrame,
	loadOperationalDomainApplicationChannel,
	loadOperationalDomainCoordinatorChannel,
	requestOperationalDomainOperation,
	runOperationalDomainRequestLoop,
} from "../server/intake/operational-domain-channel.mjs";

test("domain frame parser rejects duplicate keys, trailing frames, noncanonical bytes and overlimit payloads", () => {
	const value = {
		protocol: "POSTA_DOMAIN_OPERATION_V1",
		sequence: 1,
		operation: "consent.inspect",
		operationId: "11111111-1111-4111-8111-111111111111",
		session: "private",
		payload: { contact: "c" },
	};
	const bytes = encodeOperationalDomainFrame(value, 16384);
	assert.deepEqual(
		{ ...decodeOperationalDomainFrame(bytes, 16384) },
		{ ...value },
	);
	for (const input of [
		Buffer.from('{"a":1,"a":2}\n'),
		Buffer.concat([bytes, bytes]),
		Buffer.from('{"z":1,"a":2}\n'),
		Buffer.from('{ "a":1}\n'),
		Buffer.from('{"a":1}'),
	])
		assert.throws(() => decodeOperationalDomainFrame(input, 16384));
	assert.throws(() =>
		encodeOperationalDomainFrame({ data: "x".repeat(16384) }, 16384),
	);
});

test("coordinator rejects wrong sequence before executing domain callback", async () => {
	const previous = process.env.POSTA_TEST_SLICE;
	process.env.POSTA_TEST_SLICE = "1";
	let invoked = false,
		closed = false;
	try {
		const channel = createOperationalDomainChannelFixture({
			role: "coordinator",
			async read() {
				return {
					protocol: "POSTA_DOMAIN_OPERATION_V1",
					sequence: 2,
					operation: "consent.inspect",
					operationId: "11111111-1111-4111-8111-111111111111",
					session: "private",
					payload: { contact: "c" },
				};
			},
			async write() {},
			close() {
				closed = true;
			},
		});
		await assert.rejects(
			runOperationalDomainRequestLoop(channel, () => {
				invoked = true;
			}),
			/unavailable/,
		);
		assert.equal(invoked, false);
		assert.equal(closed, true);
	} finally {
		if (previous === undefined) delete process.env.POSTA_TEST_SLICE;
		else process.env.POSTA_TEST_SLICE = previous;
	}
});

test("domain application refuses a mismatched response and closes the channel", async () => {
	const previous = process.env.POSTA_TEST_SLICE;
	process.env.POSTA_TEST_SLICE = "1";
	let closed = false;
	try {
		const id = "11111111-1111-4111-8111-111111111111";
		const channel = createOperationalDomainChannelFixture({
			role: "application",
			async read() {
				return {
					protocol: "POSTA_DOMAIN_OPERATION_V1",
					sequence: 1,
					operationId: "22222222-2222-4222-8222-222222222222",
					status: 200,
					result: {},
				};
			},
			async write() {},
			close() {
				closed = true;
			},
		});
		await assert.rejects(
			requestOperationalDomainOperation(channel, {
				operation: "consent.inspect",
				operationId: id,
				session: "private",
				payload: { contact: "c" },
			}),
			/unavailable/,
		);
		assert.equal(closed, true);
	} finally {
		if (previous === undefined) delete process.env.POSTA_TEST_SLICE;
		else process.env.POSTA_TEST_SLICE = previous;
	}
});

test("fixed FD7 loaders refuse unsupervised local execution", () => {
	assert.throws(() => loadOperationalDomainCoordinatorChannel(), /unavailable/);
	assert.throws(() => loadOperationalDomainApplicationChannel(), /unavailable/);
});
