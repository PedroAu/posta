import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import { createClosedDurableIntakeCompositionFixture } from "../server/intake/closed-durable-intake-composition.mjs";
import * as production from "../server/intake/operational-preserving-sqs-source.mjs";
import {
	assertOperationalSqsSdkResponse,
	operationalPreservingSqsAnchorProtocol,
	parseOperationalPreservingSqsAnchor,
	projectOperationalPreservingSqsMessages,
	readOperationalSqsAttributes,
} from "../server/intake/operational-preserving-sqs-source-engine.mjs";
import {
	createOperationalPreservingSqsSourceFixture,
	operationalPreservingSqsAnchor,
} from "./helpers/operational-preserving-sqs-source-fixture.mjs";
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

const receiveOptions = Object.freeze({
	maxNumberOfMessages: 1,
	waitTimeSeconds: 0,
	visibilityTimeout: 30,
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
	assert.equal(value.sourceCoverageVerified, false);
	for (const gate of gateNames) assert.equal(value[gate], false, gate);
}

const envelope = JSON.stringify({
	Type: "Notification",
	Message: '{"fixture":true}',
	MessageId: "operational-source-fixture-message",
	Timestamp: "2026-11-05T12:00:00.000Z",
	TopicArn: "arn:aws:sns:us-east-2:123456789012:fixture",
	SignatureVersion: "2",
	Signature: "fixture-signature",
	SigningCertURL:
		"https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem",
});

test("operational source verifies the queue around receive and exposes only Body", async () => {
	const fixture = createOperationalPreservingSqsSourceFixture({
		bodies: ['{"fixture":true}'],
	});
	const result = await fixture.source.receive(receiveOptions);
	assert.deepEqual(result, { Messages: [{ Body: '{"fixture":true}' }] });
	assert.deepEqual(Reflect.ownKeys(result.Messages[0]), ["Body"]);
	assert.deepEqual(fixture.status().actions, [
		"AmazonSQS.GetQueueAttributes",
		"AmazonSQS.ReceiveMessage",
		"AmazonSQS.GetQueueAttributes",
	]);
	assert.deepEqual(
		new Set(fixture.status().hosts),
		new Set(["sqs.us-east-2.amazonaws.com"]),
	);
	assertClosed(fixture.source.status());
	const closed = await fixture.source.closeAndWait();
	assertClosed(closed);
	assert.equal(closed.uncertain, false);
	assert.equal(fixture.status().destroyed, 1);
});

test("preserving source composes with durable SNS persistence without deletion", async () => {
	const transport = createOperationalPreservingSqsSourceFixture({
		bodies: [envelope],
	});
	const intake = privateIntakeFixture();
	const composition = createClosedDurableIntakeCompositionFixture({
		coordinator: intake.coordinator,
		source: transport.source,
	});
	try {
		const outcome = await composition.pollOnce();
		assert.equal(outcome.status, "persisted");
		assert.equal(outcome.persistenceConfirmed, true);
		assert.equal(outcome.deletePermitted, false);
		assert.equal(outcome.reconciliationRequired, true);
		assert.deepEqual(transport.status().actions, [
			"AmazonSQS.GetQueueAttributes",
			"AmazonSQS.ReceiveMessage",
			"AmazonSQS.GetQueueAttributes",
		]);
		const closed = await composition.closeAndWait();
		assert.equal(closed.uncertain, false);
		assert.equal(closed.deletePermitted, false);
	} finally {
		await composition.closeAndWait();
		await intake.close();
	}
});

test("queue identity drift after receive preserves the message and latches uncertainty", async () => {
	const fixture = createOperationalPreservingSqsSourceFixture({
		bodies: ["sensitive"],
		driftAfterReceive: true,
	});
	await assert.rejects(
		fixture.source.receive(receiveOptions),
		/requires reconciliation/,
	);
	assert.equal(fixture.source.status().uncertain, true);
	const closed = await fixture.source.closeAndWait();
	assertClosed(closed);
	assert.equal(closed.uncertain, true);
});

test("shutdown waits for a noncooperative receive and remains uncertain", async () => {
	const fixture = createOperationalPreservingSqsSourceFixture({
		bodies: ["sensitive"],
		holdReceive: true,
	});
	const receiving = fixture.source.receive(receiveOptions);
	while (!fixture.status().actions.includes("AmazonSQS.ReceiveMessage")) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	let settled = false;
	const closing = fixture.source.closeAndWait().then((value) => {
		settled = true;
		return value;
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(settled, false);
	fixture.releaseReceive();
	await assert.rejects(receiving, /requires reconciliation/);
	const closed = await closing;
	assertClosed(closed);
	assert.equal(closed.uncertain, true);
});

test("shutdown is bounded and retains the client when an SDK request never settles", async () => {
	const fixture = createOperationalPreservingSqsSourceFixture({
		bodies: ["sensitive"],
		drainTimeoutMs: 60,
		neverResolve: true,
	});
	const receiving = fixture.source.receive(receiveOptions);
	const rejected = assert.rejects(receiving, /requires reconciliation/);
	while (!fixture.status().actions.includes("AmazonSQS.ReceiveMessage")) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	const startedAt = Date.now();
	const closed = await fixture.source.closeAndWait();
	const elapsed = Date.now() - startedAt;
	await rejected;
	assertClosed(closed);
	assert.equal(closed.uncertain, true);
	assert.equal(closed.drainPending, true);
	assert.equal(closed.clientRetained, true);
	assert.ok(elapsed >= 40 && elapsed < 1_000, `elapsed=${elapsed}`);
	assert.equal(fixture.status().destroyed, 0);
	assert.equal(fixture.source.status().phase, "DRAIN_PENDING");
	assert.equal(fixture.source.status().drainPending, true);
	assert.equal(await fixture.source.closeAndWait(), closed);
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.equal(fixture.status().destroyed, 0);
});

test("late SDK settlement replaces the retained snapshot with terminal close state", async () => {
	const fixture = createOperationalPreservingSqsSourceFixture({
		bodies: ["sensitive"],
		drainTimeoutMs: 60,
		holdReceive: true,
	});
	const receiving = fixture.source.receive(receiveOptions);
	const rejected = assert.rejects(receiving, /requires reconciliation/);
	while (!fixture.status().actions.includes("AmazonSQS.ReceiveMessage")) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	const first = await fixture.source.closeAndWait();
	await rejected;
	assert.equal(first.drainPending, true);
	assert.equal(first.clientRetained, true);
	assert.equal(fixture.status().destroyed, 0);
	fixture.releaseReceive();
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (fixture.status().destroyed === 1) break;
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert.equal(fixture.status().destroyed, 1);
	assert.equal(fixture.source.status().drainPending, false);
	assert.equal(fixture.source.status().clientRetained, false);
	const second = await fixture.source.closeAndWait();
	const third = await fixture.source.closeAndWait();
	assert.equal(second.drainPending, false);
	assert.equal(second.clientRetained, false);
	assert.equal(second, third);
	assert.notEqual(first, second);
});

test("terminal close remains coherent after irrelevant runtime drift", async () => {
	const fixture = createOperationalPreservingSqsSourceFixture();
	const first = await fixture.source.closeAndWait();
	assert.equal(first.uncertain, false);
	assert.equal(first.drainPending, false);
	assert.equal(first.clientRetained, false);
	fixture.driftRuntime();
	const status = fixture.source.status();
	assert.equal(status.phase, "CLOSED");
	assert.equal(status.uncertain, false);
	assert.equal(status.drainPending, false);
	assert.equal(status.clientRetained, false);
	const second = await fixture.source.closeAndWait();
	assert.equal(second, first);
	assert.equal(second.uncertain, false);
});

test("runtime drift fails closed before another SDK operation", async () => {
	const fixture = createOperationalPreservingSqsSourceFixture();
	fixture.driftRuntime();
	assert.throws(() => fixture.source.receive(receiveOptions), /unavailable/);
	assert.equal(fixture.source.status().uncertain, true);
	const closed = await fixture.source.closeAndWait();
	assert.equal(closed.uncertain, true);
});

test("runtime drift during receive and invalid provider metadata require reconciliation", async () => {
	const held = createOperationalPreservingSqsSourceFixture({
		bodies: ["sensitive"],
		holdReceive: true,
	});
	const receiving = held.source.receive(receiveOptions);
	while (!held.status().actions.includes("AmazonSQS.ReceiveMessage")) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	held.driftRuntime();
	held.releaseReceive();
	await assert.rejects(receiving, /requires reconciliation/);
	assert.equal((await held.source.closeAndWait()).uncertain, true);

	const invalid = createOperationalPreservingSqsSourceFixture({
		bodies: ["sensitive"],
		invalidHttpStatus: true,
	});
	await assert.rejects(
		invalid.source.receive(receiveOptions),
		/requires reconciliation/,
	);
	assert.equal((await invalid.source.closeAndWait()).uncertain, true);
});

test("anchor is canonical, complete and fixed at fourteen days", () => {
	const anchor = operationalPreservingSqsAnchor();
	const bytes = Buffer.from(`${JSON.stringify(anchor)}\n`);
	assert.deepEqual(parseOperationalPreservingSqsAnchor(bytes), anchor);
	for (const mutation of [
		{ retentionSeconds: "3600" },
		{ queueUrl: `${anchor.queueUrl}/other` },
		{ queueArn: `${anchor.queueArn}-other` },
		{ protocol: `${operationalPreservingSqsAnchorProtocol}-other` },
	]) {
		assert.throws(
			() =>
				parseOperationalPreservingSqsAnchor(
					Buffer.from(`${JSON.stringify({ ...anchor, ...mutation })}\n`),
				),
			/unavailable/,
		);
	}
	assert.throws(
		() =>
			parseOperationalPreservingSqsAnchor(
				Buffer.from(
					`{\"account\":\"${anchor.account}\",\"account\":\"${anchor.account}\"}\n`,
				),
			),
		/unavailable/,
	);
	const reordered = Object.fromEntries(Object.entries(anchor).reverse());
	assert.throws(
		() =>
			parseOperationalPreservingSqsAnchor(
				Buffer.from(`${JSON.stringify(reordered)}\n`),
			),
		/unavailable/,
	);
});

test("message projection rejects accessors, proxies, extras and oversized bodies", () => {
	let getterTouched = false;
	const accessor = Object.create(null);
	Object.defineProperty(accessor, "Body", {
		enumerable: true,
		get() {
			getterTouched = true;
			return "sensitive";
		},
	});
	Object.defineProperty(accessor, "ReceiptHandle", {
		enumerable: true,
		get() {
			getterTouched = true;
			return "private";
		},
	});
	for (const message of [
		accessor,
		new Proxy({ Body: "sensitive" }, {}),
		{ Body: "sensitive", Unexpected: true },
		{ Body: "x".repeat(262_145) },
	]) {
		assert.throws(
			() =>
				projectOperationalPreservingSqsMessages({
					$metadata: { httpStatusCode: 200 },
					Messages: [message],
				}),
			/unavailable/,
		);
	}
	assert.equal(getterTouched, false);
	let responseGetterTouched = false;
	const responseWithAccessor = {};
	Object.defineProperty(responseWithAccessor, "Messages", {
		enumerable: true,
		get() {
			responseGetterTouched = true;
			return [];
		},
	});
	assert.throws(
		() => projectOperationalPreservingSqsMessages(responseWithAccessor),
		/unavailable/,
	);
	assert.equal(responseGetterTouched, false);
	const projected = projectOperationalPreservingSqsMessages({
		$metadata: { httpStatusCode: 200 },
		Messages: [
			{
				Body: "accepted",
				ReceiptHandle: "private",
				MessageId: "provider",
			},
		],
	});
	assert.deepEqual(projected, [{ Body: "accepted" }]);
});

test("SDK metadata and queue attributes are snapshotted without accessors", () => {
	let touched = false;
	const metadataAccessor = {};
	Object.defineProperty(metadataAccessor, "httpStatusCode", {
		enumerable: true,
		get() {
			touched = true;
			return 200;
		},
	});
	assert.throws(
		() => assertOperationalSqsSdkResponse({ $metadata: metadataAccessor }),
		/unavailable/,
	);
	const responseAccessor = {};
	Object.defineProperty(responseAccessor, "$metadata", {
		enumerable: true,
		get() {
			touched = true;
			return { httpStatusCode: 200 };
		},
	});
	assert.throws(
		() => assertOperationalSqsSdkResponse(responseAccessor),
		/unavailable/,
	);
	const attributesAccessor = {
		CreatedTimestamp: "1796140800",
		KmsMasterKeyId: "kms",
		MessageRetentionPeriod: "1209600",
	};
	Object.defineProperty(attributesAccessor, "QueueArn", {
		enumerable: true,
		get() {
			touched = true;
			return "queue";
		},
	});
	assert.throws(
		() =>
			readOperationalSqsAttributes({
				$metadata: { httpStatusCode: 200 },
				Attributes: attributesAccessor,
			}),
		/unavailable/,
	);
	assert.throws(
		() =>
			readOperationalSqsAttributes({
				$metadata: { httpStatusCode: 200 },
				Attributes: new Proxy({}, {}),
			}),
		/unavailable/,
	);
	assert.equal(touched, false);
	assert.deepEqual(
		readOperationalSqsAttributes({
			$metadata: { httpStatusCode: 200 },
			Attributes: {
				CreatedTimestamp: "1796140800",
				KmsMasterKeyId: "kms",
				MessageRetentionPeriod: "1209600",
				QueueArn: "queue",
			},
		}),
		{
			CreatedTimestamp: "1796140800",
			KmsMasterKeyId: "kms",
			MessageRetentionPeriod: "1209600",
			QueueArn: "queue",
		},
	);
});

test("production facade is zero-argument, closed in tests and has no deletion surface", () => {
	assert.deepEqual(Object.keys(production), [
		"createOperationalPreservingSqsSource",
	]);
	assert.equal(production.createOperationalPreservingSqsSource.length, 0);
	assert.throws(
		() => production.createOperationalPreservingSqsSource(),
		/unavailable/,
	);
	const productionSource = readFileSync(
		new URL(
			"../server/intake/operational-preserving-sqs-source.mjs",
			import.meta.url,
		),
		"utf8",
	);
	const engineSource = readFileSync(
		new URL(
			"../server/intake/operational-preserving-sqs-source-engine.mjs",
			import.meta.url,
		),
		"utf8",
	);
	assert.doesNotMatch(
		`${productionSource}\n${engineSource}`,
		/DeleteMessageCommand/,
	);
	assert.doesNotMatch(productionSource, /testRequestHandler|requestHandler/);
	assert.match(productionSource, /fromInstanceMetadata/);
	assert.match(productionSource, /credentials: fromInstanceMetadata/);
	assert.match(productionSource, /timeout: 1_000/);
	assert.match(productionSource, /maxRetries: 0/);
	assert.match(productionSource, /ec2MetadataV1Disabled: true/);
	assert.match(productionSource, /profile: IMDS_PROFILE/);
	assert.match(productionSource, /AWS_CONFIG_FILE === "\/dev\/null"/);
	assert.match(
		productionSource,
		/AWS_SHARED_CREDENTIALS_FILE === "\/dev\/null"/,
	);
	assert.match(productionSource, /AWS_EC2_METADATA_SERVICE_ENDPOINT/);
	assert.match(
		productionSource,
		/if \(!operationalRuntime\(\)\) throw unavailable\(\);\n\s*const anchor = loadAnchorCredential\(\);/,
	);
	assert.match(
		productionSource,
		/\/run\/credentials\/\$\{UNIT\}\/\$\{CREDENTIAL\}/,
	);
	assert.match(productionSource, /fstatSync\(descriptor, \{ bigint: true \}\)/);
	assert.match(productionSource, /mtimeNs/);
	assert.match(productionSource, /ctimeNs/);
	assert.equal(
		dirname(new URL(import.meta.url).pathname).endsWith("/tests"),
		true,
	);
});

test("loopback IMDS endpoint override is refused before operational construction", () => {
	const names = [
		"NODE_ENV",
		"AWS_LAMBDA_FUNCTION_NAME",
		"AWS_CONFIG_FILE",
		"AWS_SHARED_CREDENTIALS_FILE",
		"AWS_PROFILE",
		"AWS_DEFAULT_PROFILE",
		"AWS_EC2_METADATA_SERVICE_ENDPOINT",
		"AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE",
		"AWS_EC2_METADATA_DISABLED",
		"AWS_EC2_METADATA_V1_DISABLED",
		"AWS_ENDPOINT_URL",
		"AWS_ENDPOINT_URL_SQS",
		"AWS_SDK_LOAD_CONFIG",
	];
	const saved = new Map(names.map((name) => [name, process.env[name]]));
	try {
		for (const name of names) delete process.env[name];
		process.env.NODE_ENV = "production";
		process.env.AWS_CONFIG_FILE = "/dev/null";
		process.env.AWS_SHARED_CREDENTIALS_FILE = "/dev/null";
		process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT = "http://127.0.0.1:9";
		assert.throws(
			() => production.createOperationalPreservingSqsSource(),
			/unavailable/,
		);
	} finally {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});
