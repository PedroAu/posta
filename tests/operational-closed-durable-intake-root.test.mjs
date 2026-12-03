import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import * as production from "../server/intake/operational-closed-durable-intake-root.mjs";
import {
	closedUnverifiedRecoveryFixture,
	createOperationalClosedDurableIntakeRootFixture,
} from "./helpers/operational-closed-durable-intake-root-fixture.mjs";
import { createOperationalPreservingSqsSourceFixture } from "./helpers/operational-preserving-sqs-source-fixture.mjs";
import { privateIntakeFixture } from "./helpers/private-intake-fixture.mjs";

const previousNodeEnv = process.env.NODE_ENV;
const previousTestSlice = process.env.POSTA_TEST_SLICE;
process.env.NODE_ENV = "test";
process.env.POSTA_TEST_SLICE = "1";
test.after(() => {
	if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = previousNodeEnv;
	if (previousTestSlice === undefined) delete process.env.POSTA_TEST_SLICE;
	else process.env.POSTA_TEST_SLICE = previousTestSlice;
});

const envelope = (message = '{"fixture":true}') =>
	JSON.stringify({
		Type: "Notification",
		Message: message,
		MessageId: "operational-root-fixture-message",
		Timestamp: "2026-11-05T12:00:00.000Z",
		TopicArn: "arn:aws:sns:us-east-2:123456789012:fixture",
		SignatureVersion: "2",
		Signature: "fixture-signature",
		SigningCertURL:
			"https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem",
	});

const gateNames = Object.freeze([
	"iamPrincipalVerified",
	"credentialSourceVerified",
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
	assert.equal(value.reconciliationRequired, true);
	assert.equal(value.recoveryFixtureUnverified, true);
	assert.equal(value.recoveryAuthenticated, false);
	assert.equal(value.sourceCoverageVerified, false);
	assert.equal(value.replayCoverageVerified, false);
	for (const gate of gateNames) assert.equal(value[gate], false, gate);
}

function rootFixture(intake, source, recovery) {
	return createOperationalClosedDurableIntakeRootFixture({
		coordinator: intake.coordinator,
		recovery: recovery.recovery,
		source: source.source,
	});
}

test("single CLOSED root persists and preserves one provider message", async () => {
	const intake = privateIntakeFixture();
	const source = createOperationalPreservingSqsSourceFixture({
		bodies: [envelope()],
	});
	const recovery = closedUnverifiedRecoveryFixture();
	const fixture = rootFixture(intake, source, recovery);
	try {
		assertClosed(fixture.root.start());
		const outcome = await fixture.root.pollOnce();
		assertClosed(outcome);
		assert.equal(outcome.status, "persisted");
		assert.equal(outcome.disposition, "preserved");
		assert.equal(
			source.status().actions.includes("AmazonSQS.ReceiveMessage"),
			true,
		);
		assert.ok(recovery.status().inspections >= 3);
		const stopped = await fixture.root.closeAndWait();
		assertClosed(stopped);
		assert.equal(stopped.phase, "OPERATIONAL_INTAKE_CLOSED_STOPPED");
	} finally {
		await fixture.root.closeAndWait();
		await intake.close();
	}
});

test("restart observes duplicate without ACK or deletion", async () => {
	const firstIntake = privateIntakeFixture();
	const firstSource = createOperationalPreservingSqsSourceFixture({
		bodies: [envelope()],
	});
	const firstRecovery = closedUnverifiedRecoveryFixture();
	const first = rootFixture(firstIntake, firstSource, firstRecovery);
	let secondIntake;
	let second;
	try {
		first.root.start();
		assert.equal((await first.root.pollOnce()).status, "persisted");
		await first.root.closeAndWait();
		secondIntake = privateIntakeFixture(
			{},
			{ dir: dirname(firstIntake.spoolPath), genesis: firstIntake.genesis },
		);
		const secondSource = createOperationalPreservingSqsSourceFixture({
			bodies: [envelope()],
		});
		const secondRecovery = closedUnverifiedRecoveryFixture();
		second = rootFixture(secondIntake, secondSource, secondRecovery);
		second.root.start();
		const repeated = await second.root.pollOnce();
		assertClosed(repeated);
		assert.equal(repeated.status, "duplicate");
		assert.equal(repeated.deletePermitted, false);
	} finally {
		await first.root.closeAndWait();
		if (second) await second.root.closeAndWait();
		if (secondIntake) await secondIntake.close();
		await firstIntake.close();
	}
});

test("recovery loss before receive fails closed without touching SQS", async () => {
	const intake = privateIntakeFixture();
	const source = createOperationalPreservingSqsSourceFixture({
		bodies: [envelope()],
	});
	const recovery = closedUnverifiedRecoveryFixture();
	recovery.fail();
	const fixture = rootFixture(intake, source, recovery);
	try {
		assert.throws(() => fixture.root.start(), /unavailable/);
		assert.deepEqual(source.status().actions, []);
		assert.equal(fixture.root.status().uncertain, true);
	} finally {
		await fixture.root.closeAndWait();
		await intake.close();
	}
});

test("recovery loss after persistence preserves the message and latches uncertainty", async () => {
	const intake = privateIntakeFixture();
	const source = createOperationalPreservingSqsSourceFixture({
		bodies: [envelope()],
	});
	const recovery = closedUnverifiedRecoveryFixture({ failAtInspection: 3 });
	const fixture = rootFixture(intake, source, recovery);
	try {
		fixture.root.start();
		await assert.rejects(fixture.root.pollOnce(), /requires reconciliation/);
		assert.equal(
			source.status().actions.includes("AmazonSQS.ReceiveMessage"),
			true,
		);
		assert.equal(fixture.root.status().uncertain, true);
		assertClosed(await fixture.root.closeAndWait());
	} finally {
		await fixture.root.closeAndWait();
		await intake.close();
	}
});

test("runtime crash during receive closes with reconciliation required", async () => {
	const intake = privateIntakeFixture();
	const source = createOperationalPreservingSqsSourceFixture({
		bodies: [envelope()],
		holdReceive: true,
	});
	const recovery = closedUnverifiedRecoveryFixture();
	const fixture = rootFixture(intake, source, recovery);
	const currentSlice = process.env.POSTA_TEST_SLICE;
	try {
		fixture.root.start();
		const polling = fixture.root.pollOnce();
		while (!source.status().actions.includes("AmazonSQS.ReceiveMessage")) {
			await new Promise((resolve) => setImmediate(resolve));
		}
		process.env.POSTA_TEST_SLICE = "0";
		const closing = fixture.root.closeAndWait();
		source.releaseReceive();
		await assert.rejects(polling, /requires reconciliation/);
		const closed = await closing;
		assertClosed(closed);
		assert.equal(closed.uncertain, true);
	} finally {
		process.env.POSTA_TEST_SLICE = currentSlice;
		await fixture.root.closeAndWait();
		await intake.close();
	}
});

test("production root is zero-argument and cannot receive without an operational issuer", async () => {
	assert.deepEqual(Object.keys(production), [
		"createOperationalClosedDurableIntakeRoot",
	]);
	assert.equal(production.createOperationalClosedDurableIntakeRoot.length, 0);
	await assert.rejects(production.createOperationalClosedDurableIntakeRoot());
	const source = readFileSync(
		new URL(
			"../server/intake/operational-closed-durable-intake-root.mjs",
			import.meta.url,
		),
		"utf8",
	);
	assert.doesNotMatch(
		source,
		/ReceiveMessage|ReceiptHandle|DeleteMessage|submitSns|HTTP|2xx|sendEmail/i,
	);
	assert.match(source, /source\.closeAndWait\(\)/);
	assert.equal(
		existsSync(
			new URL(
				"../server/intake/operational-closed-durable-intake-root-engine.mjs",
				import.meta.url,
			),
		),
		false,
	);
});

test("test seam revalidates environment after construction", async () => {
	const intake = privateIntakeFixture();
	const source = createOperationalPreservingSqsSourceFixture({ bodies: [] });
	const recovery = closedUnverifiedRecoveryFixture();
	const fixture = rootFixture(intake, source, recovery);
	const current = process.env.NODE_ENV;
	try {
		process.env.NODE_ENV = "production";
		assert.throws(
			() => fixture.root.start(),
			/operational closed durable intake root unavailable/,
		);
		assert.throws(() => fixture.root.status(), /unavailable/);
		assert.deepEqual(source.status().actions, []);
		const closed = await fixture.root.closeAndWait();
		assert.equal(closed.uncertain, true);
	} finally {
		process.env.NODE_ENV = current;
		await fixture.root.closeAndWait();
		await intake.close();
	}
});

test("literal recovery snapshot cannot become a recovery capability", async () => {
	const intake = privateIntakeFixture();
	const source = createOperationalPreservingSqsSourceFixture({ bodies: [] });
	const fakeSnapshot = Object.freeze({
		recoveryValidated: false,
		sourceCoverageVerified: false,
		replayCoverageVerified: false,
	});
	try {
		assert.throws(
			() =>
				createOperationalClosedDurableIntakeRootFixture({
					coordinator: intake.coordinator,
					recovery: fakeSnapshot,
					source: source.source,
				}),
			/operational closed durable intake root unavailable/,
		);
		assert.deepEqual(source.status().actions, []);
	} finally {
		await source.source.closeAndWait();
		await intake.close();
	}
});
