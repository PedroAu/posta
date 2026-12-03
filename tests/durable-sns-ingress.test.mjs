import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createDurableSnsIngress } from "../server/intake/durable-sns-ingress.mjs";
import { privateIntakeFixture as fixture } from "./helpers/private-intake-fixture.mjs";

const sns = (message = '{"fixture":"sensitive"}') => ({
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

const body = (value) => Buffer.from(JSON.stringify(value));

test("durable SNS ingress accepts only a real confirmed coordinator result and keeps delete closed", async () => {
  const f = fixture();
  const ingress = createDurableSnsIngress({ coordinator: f.coordinator });
  try {
    assert.deepEqual(await ingress.submitBody(body(sns())), {
      kind: "sns",
      status: "persisted",
      persistenceConfirmed: true,
      authorityAndFenceConfirmedAtCommit: true,
      authorityAndFenceCurrent: false,
      recoveryValidated: false,
      clean: false,
      httpAcknowledgementPermitted: false,
      deletePermitted: false,
    });
    assert.deepEqual(await ingress.submitBody(body(sns())), {
      kind: "sns",
      status: "duplicate",
      persistenceConfirmed: true,
      authorityAndFenceConfirmedAtCommit: true,
      authorityAndFenceCurrent: false,
      recoveryValidated: false,
      clean: false,
      httpAcknowledgementPermitted: false,
      deletePermitted: false,
    });
  } finally {
    ingress.close();
    await f.close();
  }
});

test("a shape-compatible fake coordinator cannot mint durable persistence", async () => {
  const fake = Object.freeze({
    async submitSns() {
      return Object.freeze({
        status: "persisted",
        clean: false,
        httpAcknowledgementPermitted: false,
      });
    },
  });
  const ingress = createDurableSnsIngress({ coordinator: fake });
  await assert.rejects(
    ingress.submitBody(body(sns())),
    /durable SNS ingress requires reconciliation/,
  );
  assert.equal(ingress.status().deletePermitted, false);
});

test("ingress configuration rejects extras, accessors and proxies before coordinator use", () => {
  let reads = 0;
  const coordinator = Object.freeze({ submitSns() {} });
  assert.throws(
    () => createDurableSnsIngress({ coordinator, extra: true }),
    /durable SNS ingress unavailable/,
  );
  assert.throws(
    () =>
      createDurableSnsIngress({
        get coordinator() {
          reads += 1;
          return coordinator;
        },
      }),
    /durable SNS ingress unavailable/,
  );
  assert.equal(reads, 0);
  assert.throws(
    () => createDurableSnsIngress(new Proxy({ coordinator }, {})),
    /durable SNS ingress unavailable/,
  );
});

test("invalid signature and identity conflict preserve the source and keep processing quarantine separate", async () => {
  const invalid = fixture({
    verifySns: async () => {
      throw new Error("invalid signature");
    },
  });
  const invalidIngress = createDurableSnsIngress({
    coordinator: invalid.coordinator,
  });
  try {
    await assert.rejects(
      invalidIngress.submitBody(body(sns())),
      /requires reconciliation/,
    );
    const db = new DatabaseSync(invalid.spoolPath, { readOnly: true });
    try {
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM intake_spool_intents").get()
          .count,
        0,
      );
    } finally {
      db.close();
    }
  } finally {
    invalidIngress.close();
    await invalid.close();
  }

  const conflict = fixture();
  const conflictIngress = createDurableSnsIngress({
    coordinator: conflict.coordinator,
  });
  try {
    await conflictIngress.submitBody(body(sns('{"version":1}')));
    await assert.rejects(
      conflictIngress.submitBody(body(sns('{"version":2}'))),
      /requires reconciliation/,
    );
    const db = new DatabaseSync(conflict.spoolPath, { readOnly: true });
    try {
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM intake_spool_conflicts").get()
          .count,
        1,
      );
      assert.equal(
        db.prepare(
          "SELECT COUNT(*) AS count FROM intake_spool_intents WHERE state='quarantine'",
        ).get().count,
        1,
      );
    } finally {
      db.close();
    }
    assert.equal(conflictIngress.status().deletePermitted, false);
  } finally {
    conflictIngress.close();
    await conflict.close();
  }
});

test("shutdown after verification but before disposition preserves the committed source message", async () => {
  let verified;
  let release;
  const verificationStarted = new Promise((resolve) => {
    verified = resolve;
  });
  const verificationGate = new Promise((resolve) => {
    release = resolve;
  });
  const f = fixture({
    verifySns: async () => {
      verified();
      await verificationGate;
    },
  });
  const ingress = createDurableSnsIngress({ coordinator: f.coordinator });
  try {
    const pending = ingress.submitBody(body(sns()));
    await verificationStarted;
    ingress.close();
    release();
    await assert.rejects(pending, /requires reconciliation/);

    const db = new DatabaseSync(f.spoolPath, { readOnly: true });
    try {
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM intake_spool_intents").get()
          .count,
        1,
      );
    } finally {
      db.close();
    }
    assert.deepEqual(ingress.status(), {
      closed: true,
      busy: false,
      clean: false,
      deletePermitted: false,
    });
  } finally {
    await f.close();
  }
});
