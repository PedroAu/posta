import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import { createClosedDurableIntakeCompositionFixture } from "../server/intake/closed-durable-intake-composition.mjs";
import { privateIntakeFixture as fixture } from "./helpers/private-intake-fixture.mjs";

const original = Object.freeze({
	nodeEnv: process.env.NODE_ENV,
	testSlice: process.env.POSTA_TEST_SLICE,
	lambda: process.env.AWS_LAMBDA_FUNCTION_NAME,
});
process.env.NODE_ENV = "test";
process.env.POSTA_TEST_SLICE = "1";
delete process.env.AWS_LAMBDA_FUNCTION_NAME;

test.after(() => {
	if (original.nodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = original.nodeEnv;
	if (original.testSlice === undefined) delete process.env.POSTA_TEST_SLICE;
	else process.env.POSTA_TEST_SLICE = original.testSlice;
	if (original.lambda === undefined)
		delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	else process.env.AWS_LAMBDA_FUNCTION_NAME = original.lambda;
});

const envelope = (message = '{"fixture":"sensitive"}') =>
	JSON.stringify({
		Type: "Notification",
		Message: message,
		MessageId: "fixture-message",
		Timestamp: "2026-11-05T12:00:00.000Z",
		TopicArn: "arn:aws:sns:us-east-2:123456789012:fixture",
		SignatureVersion: "2",
		Signature: "fixture-signature",
		SigningCertURL:
			"https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem",
	});

function source(...responses) {
	let closed = false;
	return Object.freeze({
		async receive() {
			if (closed) throw new Error("closed");
			return responses.shift() ?? { Messages: [] };
		},
		async closeAndWait() {
			closed = true;
			return Object.freeze({
				closed: true,
				uncertain: false,
				clean: false,
				deletePermitted: false,
			});
		},
	});
}

const operationalGateNames = Object.freeze([
	"physicalTableBound",
	"authorityCurrent",
	"authorityHeadVerified",
	"recoveryValidated",
	"recoveryPermitted",
	"activationPermitted",
	"clean",
	"admission",
	"httpAcknowledgementPermitted",
	"ack",
	"deletePermitted",
	"retryPermitted",
	"send",
	"production",
	"productionReady",
]);

function assertClosed(value) {
	assert.equal(value.fixtureOnly, true);
	assert.equal(value.reconciliationRequired, true);
	assert.equal(value.sourceCoverageVerified, false);
	assert.equal(value.replayCoverageVerified, false);
	for (const gate of operationalGateNames)
		assert.equal(value[gate], false, gate);
}

test("closed composition persists one signed event but exposes no ACK or deletion surface", async () => {
	const f = fixture();
	const composition = createClosedDurableIntakeCompositionFixture({
		coordinator: f.coordinator,
		source: source({ Messages: [{ Body: envelope() }] }),
	});
	try {
		assert.deepEqual(Object.keys(composition).sort(), [
			"closeAndWait",
			"pollOnce",
			"status",
		]);
		const result = await composition.pollOnce();
		assertClosed(result);
		assert.equal(result.status, "persisted");
		assert.equal(result.persistenceConfirmed, true);
		assert.equal(result.authorityAndFenceConfirmedAtCommit, true);
		assert.equal(result.authorityAndFenceCurrent, false);
		assert.equal(result.disposition, "preserved");
		assertClosed(composition.status());
		assert.equal(composition.status().phase, "PRESERVED_RECOVERY_BLOCKED");
		await assert.rejects(composition.pollOnce(), /requires reconciliation/);
		const closed = await composition.closeAndWait();
		assertClosed(closed);
		assert.equal(closed.uncertain, false);
	} finally {
		await composition.closeAndWait();
		await f.close();
	}
});

test("empty receive stays closed and does not manufacture persistence", async () => {
	const f = fixture();
	const composition = createClosedDurableIntakeCompositionFixture({
		coordinator: f.coordinator,
		source: source({ Messages: [] }),
	});
	try {
		const result = await composition.pollOnce();
		assertClosed(result);
		assert.equal(result.status, "empty");
		assert.equal(result.persistenceConfirmed, false);
		assert.equal(composition.status().phase, "IDLE");
	} finally {
		await composition.closeAndWait();
		await f.close();
	}
});

test("a fresh composition observes the same durable event as a duplicate without deletion", async () => {
	const firstFixture = fixture();
	const first = createClosedDurableIntakeCompositionFixture({
		coordinator: firstFixture.coordinator,
		source: source({ Messages: [{ Body: envelope() }] }),
	});
	let secondFixture;
	let second;
	try {
		assert.equal((await first.pollOnce()).status, "persisted");
		await first.closeAndWait();
		secondFixture = fixture(
			{},
			{ dir: dirname(firstFixture.spoolPath), genesis: firstFixture.genesis },
		);
		second = createClosedDurableIntakeCompositionFixture({
			coordinator: secondFixture.coordinator,
			source: source({ Messages: [{ Body: envelope() }] }),
		});
		const repeated = await second.pollOnce();
		assertClosed(repeated);
		assert.equal(repeated.status, "duplicate");
		assert.equal(repeated.deletePermitted, false);
	} finally {
		await first.closeAndWait();
		if (second) await second.closeAndWait();
		if (secondFixture) await secondFixture.close();
		await firstFixture.close();
	}
});

test("a conflicting event after reopen blocks processing and remains preserved", async () => {
	const firstFixture = fixture();
	const first = createClosedDurableIntakeCompositionFixture({
		coordinator: firstFixture.coordinator,
		source: source({
			Messages: [{ Body: envelope('{"version":1}') }],
		}),
	});
	let secondFixture;
	let second;
	try {
		assert.equal((await first.pollOnce()).status, "persisted");
		await first.closeAndWait();
		secondFixture = fixture(
			{},
			{ dir: dirname(firstFixture.spoolPath), genesis: firstFixture.genesis },
		);
		second = createClosedDurableIntakeCompositionFixture({
			coordinator: secondFixture.coordinator,
			source: source({
				Messages: [{ Body: envelope('{"version":2}') }],
			}),
		});
		await assert.rejects(second.pollOnce(), /requires reconciliation/);
		assertClosed(second.status());
		assert.equal(second.status().phase, "PROCESSING_BLOCKED");
		assert.equal(second.status().uncertain, true);
	} finally {
		await first.closeAndWait();
		if (second) await second.closeAndWait();
		if (secondFixture) await secondFixture.close();
		await firstFixture.close();
	}
});

test("a shape-compatible coordinator cannot mint persistence through the composition", async () => {
	const fakeCoordinator = Object.freeze({
		async submitSns() {
			return Object.freeze({
				status: "persisted",
				persistenceConfirmed: true,
				authorityAndFenceConfirmedAtCommit: true,
			});
		},
		async close() {
			return Object.freeze({
				closed: true,
				uncertain: false,
				clean: false,
				ack: false,
				deletePermitted: false,
				send: false,
			});
		},
	});
	const composition = createClosedDurableIntakeCompositionFixture({
		coordinator: fakeCoordinator,
		source: source({ Messages: [{ Body: envelope() }] }),
	});
	try {
		await assert.rejects(composition.pollOnce(), /requires reconciliation/);
		assert.equal(composition.status().uncertain, true);
	} finally {
		assertClosed(await composition.closeAndWait());
	}
});

test("source or coordinator shutdown failure remains durably uncertain", async () => {
	const fakeCoordinator = Object.freeze({
		async submitSns() {
			throw new Error("unused");
		},
		async close() {
			throw new Error("lost");
		},
	});
	const failingSource = Object.freeze({
		async receive() {
			return { Messages: [] };
		},
		async closeAndWait() {
			throw new Error("lost");
		},
	});
	const composition = createClosedDurableIntakeCompositionFixture({
		coordinator: fakeCoordinator,
		source: failingSource,
	});
	const closed = await composition.closeAndWait();
	assertClosed(closed);
	assert.equal(closed.closed, true);
	assert.equal(closed.uncertain, true);
	assert.equal(await composition.closeAndWait(), closed);
	assert.equal(composition.status().uncertain, true);
});

test("coordinator-only shutdown failure remains visible after a healthy source closes", async () => {
	const fakeCoordinator = Object.freeze({
		async submitSns() {
			throw new Error("unused");
		},
		async close() {
			throw new Error("lost");
		},
	});
	const composition = createClosedDurableIntakeCompositionFixture({
		coordinator: fakeCoordinator,
		source: source(),
	});
	const closed = await composition.closeAndWait();
	assertClosed(closed);
	assert.equal(closed.uncertain, true);
	assert.equal(composition.status().phase, "CLOSED");
	assert.equal(composition.status().uncertain, true);
});

test("shutdown during receive waits for the source and preserves an uncertain message", async () => {
	let release;
	let started;
	const entered = new Promise((resolve) => {
		started = resolve;
	});
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const heldSource = Object.freeze({
		async receive() {
			started();
			await gate;
			return { Messages: [{ Body: envelope() }] };
		},
		async closeAndWait() {
			release();
			return Object.freeze({
				closed: true,
				uncertain: true,
				clean: false,
				deletePermitted: false,
			});
		},
	});
	const f = fixture();
	const composition = createClosedDurableIntakeCompositionFixture({
		coordinator: f.coordinator,
		source: heldSource,
	});
	try {
		const pending = composition.pollOnce();
		await entered;
		const closing = composition.closeAndWait();
		await assert.rejects(pending, /requires reconciliation/);
		const closed = await closing;
		assertClosed(closed);
		assert.equal(closed.uncertain, true);
		assert.equal(composition.status().uncertain, true);
	} finally {
		await composition.closeAndWait();
		await f.close();
	}
});

test("configuration and receipt handles fail before a transport disposition can escape", async () => {
	const f = fixture();
	let reads = 0;
	assert.throws(
		() =>
			createClosedDurableIntakeCompositionFixture({
				coordinator: f.coordinator,
				source: source(),
				extra: true,
			}),
		/unavailable/,
	);
	assert.throws(
		() =>
			createClosedDurableIntakeCompositionFixture({
				get coordinator() {
					reads += 1;
					return f.coordinator;
				},
				source: source(),
			}),
		/unavailable/,
	);
	assert.equal(reads, 0);
	assert.throws(
		() =>
			createClosedDurableIntakeCompositionFixture(
				new Proxy({ coordinator: f.coordinator, source: source() }, {}),
			),
		/unavailable/,
	);

	const composition = createClosedDurableIntakeCompositionFixture({
		coordinator: f.coordinator,
		source: source({
			Messages: [{ Body: envelope(), ReceiptHandle: "must-not-cross" }],
		}),
	});
	try {
		await assert.rejects(composition.pollOnce(), /requires reconciliation/);
		assertClosed(composition.status());
		assert.equal(composition.status().uncertain, true);
	} finally {
		await composition.closeAndWait();
		await f.close();
	}
});

test("fixture issuer is unavailable in production and Lambda contexts", async () => {
	const f = fixture();
	try {
		process.env.NODE_ENV = "production";
		assert.throws(
			() =>
				createClosedDurableIntakeCompositionFixture({
					coordinator: f.coordinator,
					source: source(),
				}),
			/unavailable/,
		);
		process.env.NODE_ENV = "test";
		process.env.AWS_LAMBDA_FUNCTION_NAME = "fixture";
		assert.throws(
			() =>
				createClosedDurableIntakeCompositionFixture({
					coordinator: f.coordinator,
					source: source(),
				}),
			/unavailable/,
		);
	} finally {
		delete process.env.AWS_LAMBDA_FUNCTION_NAME;
		process.env.NODE_ENV = "test";
		await f.close();
	}
});

test("closed composition source contains no transport disposition or HTTP success primitive", () => {
	const sourceText = readFileSync(
		new URL(
			"../server/intake/closed-durable-intake-composition.mjs",
			import.meta.url,
		),
		"utf8",
	);
	for (const forbidden of [
		"DeleteMessage",
		"DeleteMessageCommand",
		"ReceiptHandle",
		"statusCode: 2",
		"httpAcknowledgementPermitted: true",
		"deletePermitted: true",
	]) {
		assert.equal(sourceText.includes(forbidden), false, forbidden);
	}
});
