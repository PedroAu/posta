import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {
	campaignRevisionInspectOperation,
	campaignRevisionInspectionMaximum,
	campaignRevisionInspectionTooLarge,
} from "../server/campaign-approval-inspection-contract.mjs";
import {
	createOperationalDomainChannelFixture,
	decodeOperationalDomainFrame,
	encodeOperationalDomainFrame,
	loadOperationalDomainApplicationChannel,
	loadOperationalDomainCoordinatorChannel,
	requestOperationalDomainOperation,
	runOperationalDomainRequestLoop,
	runGuardedOperationalDomainRequestLoop,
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

const inspect = {
	operation: campaignRevisionInspectOperation,
	operationId: "11111111-1111-4111-8111-111111111111",
	session: "private",
	payload: {campaign: "campaign", revision: "revision"},
};

async function inspectionFrames(t, ...values) {
	const previous = process.env.POSTA_TEST_SLICE;
	process.env.POSTA_TEST_SLICE = "1";
	t.after(() => {
		if (previous === undefined) delete process.env.POSTA_TEST_SLICE;
		else process.env.POSTA_TEST_SLICE = previous;
	});
	const frames = [];
	let calls = 0;
	const channel = createOperationalDomainChannelFixture({
		role: "coordinator",
		read() {
			if (calls === values.length) throw new Error("fixture EOF");
			return {...inspect, protocol: "POSTA_DOMAIN_OPERATION_V1", sequence: calls + 1};
		},
		write(frame, maximum) {
			assert.equal(maximum, 4096);
			const bytes = encodeOperationalDomainFrame(frame, maximum);
			frames.push(decodeOperationalDomainFrame(bytes, maximum));
		},
		close() {},
	});
	await assert.rejects(runOperationalDomainRequestLoop(channel, () => ({
		inspection: values[calls++],
	})), /fixture EOF/);
	assert.equal(calls, values.length);
	return frames;
}

function reader(frames) {
	let closed = 0;
	let offset = 0;
	const channel = createOperationalDomainChannelFixture({
		role: "application",
		read() {
			if (offset === frames.length) throw new Error("fixture EOF");
			return frames[offset++];
		},
		write() {},
		close() { closed++; },
	});
	return {
		request: (input = inspect) => requestOperationalDomainOperation(channel, input),
		closed: () => closed,
	};
}

test("inspection reassembles UTF-8 split inside a character and refuses replay on the next request", async t => {
	const value = "x".repeat(2047) + "📬".repeat(1400);
	const frames = await inspectionFrames(t, value);
	assert.ok(frames.length > 2);
	const client = reader([...frames, ...frames]);
	assert.equal((await client.request()).result.inspection, value);
	await assert.rejects(client.request(), /unavailable/);
	assert.equal(client.closed(), 1);
});

test("inspection rejects incomplete, mixed, noncanonical and corrupt parts without reuse", async t => {
	const frames = await inspectionFrames(t, "a".repeat(6200));
	const [first, second, ...rest] = frames;
	const change = patch => [first, {...second, ...patch}, ...rest];
	const invalid = Buffer.from([255]);
	for (const fixture of [
		frames.slice(1), frames.slice(0, -1), [first, first, ...frames.slice(1)],
		[first, ...rest, second], change({sequence: 2}), change({operationId: "another"}),
		change({protocol: first.protocol + "_OTHER"}), change({index: 5}),
		change({length: first.length - 1}), change({total: first.total + 1}),
		change({digest: "0".repeat(64)}), change({unexpected: true}),
		change({chunk: second.chunk + "="}), change({chunk: second.chunk.slice(4)}),
		change({chunk: Buffer.alloc(2048).toString("base64")}),
		frames.map(frame => ({...frame, digest: "0".repeat(64)})),
		[{...first, length: campaignRevisionInspectionMaximum + 1, total: 3073}],
		[{...first, length: 1, total: 1, digest: createHash("sha256").update(invalid).digest("hex"),
			chunk: invalid.toString("base64")}],
	]) {
		const client = reader(fixture);
		await assert.rejects(client.request(), /unavailable/);
		await assert.rejects(client.request(), /unavailable/);
		assert.equal(client.closed(), 1);
	}
	const other = reader(frames);
	await assert.rejects(other.request({...inspect, operation: "consent.inspect"}), /unavailable/);
	assert.equal(other.closed(), 1);
});

test("inspection cap uses bytes, preserves channel on overflow and keeps small replies inline", async t => {
	const large = "á".repeat(campaignRevisionInspectionMaximum / 2);
	const frames = await inspectionFrames(t, large + "x", "small", large);
	assert.equal(frames[0].result.inspection, campaignRevisionInspectionTooLarge);
	assert.equal(frames[1].result.inspection, "small");
	const client = reader(frames);
	assert.equal((await client.request()).result.inspection, campaignRevisionInspectionTooLarge);
	assert.equal((await client.request()).result.inspection, "small");
	assert.ok((await client.request()).result.inspection === large);
	assert.equal(client.closed(), 0);
});

test("guarded FD7 rejects revoked reads and stops a multipart transfer before its next frame", async (t) => {
	const previous = process.env.POSTA_TEST_SLICE;
	process.env.POSTA_TEST_SLICE = "1";
	t.after(() => {
		if (previous === undefined) delete process.env.POSTA_TEST_SLICE;
		else process.env.POSTA_TEST_SLICE = previous;
	});
	for (const fault of ["async", "absent", "reading", "handling", "partial", "next"]) {
		let valid = true, closed = 0, read = 0, handled = 0;
		const frames = [];
		const channel = createOperationalDomainChannelFixture({
			role: "coordinator",
			read() {
				assert.equal(++read, 1);
				if (fault === "reading") valid = false;
				return {...inspect, protocol: "POSTA_DOMAIN_OPERATION_V1", sequence: 1};
			},
			write(frame, maximum, end, retryGuard) {
				assert.equal(maximum, 4096);
				assert.equal(typeof retryGuard, "function");
				valid = false;
				if (fault === "partial") retryGuard();
				frames.push(frame);
			},
			close() { closed++; },
		});
		const handle = async () => {
			handled++;
			if (fault === "handling") valid = false;
			return {inspection: "x".repeat(10000)};
		};
		const guard = () => {
			if (fault === "async") return Promise.resolve(true);
			if (fault === "absent") return undefined;
			return valid;
		};
		await assert.rejects(runGuardedOperationalDomainRequestLoop(channel, handle, guard), /unavailable/);
		assert.equal(closed, 1);
		assert.equal(read, ["async", "absent"].includes(fault) ? 0 : 1);
		assert.equal(handled, ["handling", "partial", "next"].includes(fault) ? 1 : 0);
		assert.equal(frames.length, fault === "next" ? 1 : 0);
		if (frames.length) {
			assert.equal(frames[0].index, 0);
			assert.equal(frames[0].total, 5);
		}
	}
});
