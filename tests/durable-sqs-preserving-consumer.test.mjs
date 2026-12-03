import assert from "node:assert/strict";
import test from "node:test";
import { createDurableSnsIngress } from "../server/intake/durable-sns-ingress.mjs";
import { createDurableSqsPreservingConsumer } from "../server/intake/durable-sqs-preserving-consumer.mjs";
import { privateIntakeFixture as fixture } from "./helpers/private-intake-fixture.mjs";

const event = (message = '{"fixture":"sensitive"}') =>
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
      return {
        closed: true,
        uncertain: false,
        clean: false,
        deletePermitted: false,
      };
    },
  });
}

test("consumer configuration rejects extras, accessors and proxies before transport use", () => {
  let reads = 0;
  const transport = source();
  const ingress = Object.freeze({ submitBody() {} });
  assert.throws(
    () =>
      createDurableSqsPreservingConsumer({
        source: transport,
        ingress,
        extra: true,
      }),
    /durable SQS disposition unavailable/,
  );
  assert.throws(
    () =>
      createDurableSqsPreservingConsumer({
        get source() {
          reads += 1;
          return transport;
        },
        ingress,
      }),
    /durable SQS disposition unavailable/,
  );
  assert.equal(reads, 0);
  assert.throws(
    () =>
      createDurableSqsPreservingConsumer(
        new Proxy({ source: transport, ingress }, {}),
      ),
    /durable SQS disposition unavailable/,
  );
});

test("SQS processing persists and preserves the provider message across restart", async () => {
  const f = fixture();
  const ingress = createDurableSnsIngress({ coordinator: f.coordinator });
  const first = createDurableSqsPreservingConsumer({
    source: source({ Messages: [{ Body: event() }] }),
    ingress,
  });
  try {
    assert.deepEqual(await first.pollOnce(), {
      status: "persisted",
      persistenceConfirmed: true,
      authorityAndFenceConfirmedAtCommit: true,
      authorityAndFenceCurrent: false,
      recoveryValidated: false,
      disposition: "preserved",
      clean: false,
      deletePermitted: false,
    });
    assert.equal(first.status().phase, "PRESERVED_RECOVERY_BLOCKED");
    assert.equal((await first.closeAndWait()).uncertain, false);

    const restarted = createDurableSqsPreservingConsumer({
      source: source({ Messages: [{ Body: event() }] }),
      ingress,
    });
    try {
      assert.deepEqual(await restarted.pollOnce(), {
        status: "duplicate",
        persistenceConfirmed: true,
        authorityAndFenceConfirmedAtCommit: true,
        authorityAndFenceCurrent: false,
        recoveryValidated: false,
        disposition: "preserved",
        clean: false,
        deletePermitted: false,
      });
    } finally {
      await restarted.closeAndWait();
    }
  } finally {
    ingress.close();
    await f.close();
  }
});

test("processing conflict is quarantined separately and never becomes transport deletion", async () => {
  const f = fixture();
  const ingress = createDurableSnsIngress({ coordinator: f.coordinator });
  const first = createDurableSqsPreservingConsumer({
    source: source({ Messages: [{ Body: event('{"version":1}') }] }),
    ingress,
  });
  let conflicting;
  try {
    await first.pollOnce();
    assert.throws(() => first.pollOnce(), /durable SQS disposition unavailable/);
    await first.closeAndWait();
    conflicting = createDurableSqsPreservingConsumer({
      source: source({ Messages: [{ Body: event('{"version":2}') }] }),
      ingress,
    });
    await assert.rejects(
      conflicting.pollOnce(),
      /durable SQS disposition requires reconciliation/,
    );
    assert.deepEqual(conflicting.status(), {
      phase: "PROCESSING_BLOCKED",
      closed: false,
      uncertain: true,
      clean: false,
      deletePermitted: false,
    });
  } finally {
    await first.closeAndWait();
    if (conflicting) await conflicting.closeAndWait();
    ingress.close();
    await f.close();
  }
});

test("a fake persistence result and an exposed receipt handle both fail closed", async () => {
  const fakeIngress = Object.freeze({
    async submitBody() {
      return Object.freeze({
        status: "persisted",
        persistenceConfirmed: true,
        recoveryValidated: false,
        deletePermitted: false,
      });
    },
  });
  const fakeConsumer = createDurableSqsPreservingConsumer({
    source: source({ Messages: [{ Body: event() }] }),
    ingress: fakeIngress,
  });
  await assert.rejects(fakeConsumer.pollOnce(), /requires reconciliation/);
  assert.equal(fakeConsumer.status().deletePermitted, false);
  await fakeConsumer.closeAndWait();

  const f = fixture();
  const ingress = createDurableSnsIngress({ coordinator: f.coordinator });
  const exposed = createDurableSqsPreservingConsumer({
    source: source({
      Messages: [{ Body: event(), ReceiptHandle: "must-remain-private" }],
    }),
    ingress,
  });
  try {
    await assert.rejects(exposed.pollOnce(), /requires reconciliation/);
    assert.equal(exposed.status().deletePermitted, false);
  } finally {
    await exposed.closeAndWait();
    ingress.close();
    await f.close();
  }
});

test("shutdown during receive preserves the source and reports uncertainty", async () => {
  let release;
  let started;
  const receiving = new Promise((resolve) => {
    started = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const heldSource = Object.freeze({
    async receive() {
      started();
      await gate;
      return { Messages: [{ Body: event() }] };
    },
    async closeAndWait() {
      release();
      return {
        closed: true,
        uncertain: true,
        clean: false,
        deletePermitted: false,
      };
    },
  });
  const f = fixture();
  const ingress = createDurableSnsIngress({ coordinator: f.coordinator });
  const consumer = createDurableSqsPreservingConsumer({
    source: heldSource,
    ingress,
  });
  try {
    const pending = consumer.pollOnce();
    await receiving;
    const closed = consumer.closeAndWait();
    await assert.rejects(pending, /requires reconciliation/);
    assert.deepEqual(await closed, {
      closed: true,
      uncertain: true,
      clean: false,
      deletePermitted: false,
    });
  } finally {
    ingress.close();
    await f.close();
  }
});
