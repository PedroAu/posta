import assert from "node:assert/strict";
import { randomBytes, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { once } from "node:events";
import { createNonceAllocator } from "../server/intake/envelope.mjs";
import { createSpoolStore } from "../server/intake/spool-store.mjs";
import { createIntakeCoordinatorCore } from "../server/intake/coordinator-core.mjs";
import { createExperimentalIntakeServer, createIntakeServer } from "../server/intake/receiver.mjs";
import { createSnsVerifier, InvalidSnsMessageError, snsStringToSign } from "../server/ses-events.mjs";
import { createExperimentalSnsDlqIngress } from "../server/intake/sns-dlq-ingress.mjs";
import { createExperimentalSqsDlqPoller } from "../server/intake/sqs-dlq-poller.mjs";

function fixture(overrides = {}, maxPayloadBytes = 262144) {
  const db = new DatabaseSync(":memory:");
  const payloadKey = randomBytes(32);
  const dedupKey = randomBytes(32);
  createNonceAllocator(db).initialize({ installationId: "fixture-install", purpose: "payload", epochId: "fixture-epoch", prefix: randomBytes(4) });
  let held = false;
  let fenceValid = true;
  const barrier = { withAttempt(_context, fn) {
    if (held) throw new Error("busy");
    held = true;
    try { return fn({ assertFence() { if (!held || !fenceValid) throw new Error("fence unavailable"); } }); }
    finally { held = false; }
  } };
  const keyProvider = {
    activeWrite(_installation, purpose) { return { key: purpose === "payload" ? payloadKey : dedupKey, keyId: purpose, epochId: "fixture-epoch", proof: "fixture" }; },
    readById(_installation, purpose) { return { key: purpose === "payload" ? payloadKey : dedupKey }; },
  };
  const spoolStore = createSpoolStore({ db, installationId: "fixture-install", tenantId: "fixture-tenant", generationId: "fixture-generation", policyVersion: "fixture-policy", maxRecords: 20, maxPayloadBytes, clock: { now: () => new Date("2026-11-05T12:00:00.000Z") }, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock(_id, callback) { if (!held) throw new Error("lock unavailable"); return callback(); } });
  const coordinator = createIntakeCoordinatorCore({ barrier, spoolStore, proof: "fixture", resolveToken(token) { if (token !== "secret-token") throw new Error("unknown token"); return { deliveryId: "fixture-recipient-purpose", reference: Buffer.from('{"fixture":"protected-recipient"}') }; }, verifySns: async () => {}, ...overrides });
  return { db, coordinator, setFence(value) { fenceValid = value; }, close() { coordinator.close(); db.close(); payloadKey.fill(0); dedupKey.fill(0); } };
}

const sns = () => ({ Type: "Notification", Message: '{"fixture":"sensitive"}', MessageId: "fixture-message", Timestamp: "2026-11-05T12:00:00.000Z", TopicArn: "arn:aws:sns:us-east-2:123456789012:fixture", SignatureVersion: "2", Signature: "fixture-signature", SigningCertURL: "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem" });

test("large SNS message survives HTTP envelope parsing and encrypted persistence without acknowledgement", async () => {
  const f = fixture({}, 2 * 1024 * 1024);
  const server = createExperimentalIntakeServer({ headersTimeoutMs: 2000, bodyTimeoutMs: 2000, coordinator: f.coordinator });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const message = JSON.stringify({ eventType: "Delivery", mail: { messageId: "fixture" }, delivery: { recipients: ["fixture@example.invalid"] }, padding: "x".repeat(262000) });
    const body = JSON.stringify({ ...sns(), Message: message });
    assert.ok(Buffer.byteLength(message) <= 262144);
    assert.ok(Buffer.byteLength(body) > 262144);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/webhooks/ses`, { method: "POST", headers: { "content-type": "text/plain" }, body });
    assert.equal(response.status, 503);
    assert.equal(f.db.prepare("SELECT count(*) n FROM intake_spool_intents WHERE kind='sns'").get().n, 1);
    await assert.rejects(f.coordinator.submitSns({ ...sns(), Message: "x".repeat(262145) }));
    assert.equal(f.db.prepare("SELECT count(*) n FROM intake_spool_intents").get().n, 1);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); f.close(); }
});

test("large signed SNS envelope passes the SQS boundary and is persisted without deletion", async () => {
  const f = fixture({}, 2 * 1024 * 1024);
  try {
    const key = readFileSync(new URL('./fixtures/sns-synthetic-cert/key.pem', import.meta.url));
    const cert = readFileSync(new URL('./fixtures/sns-synthetic-cert/cert.pem', import.meta.url));
    const message = JSON.stringify({ eventType: 'Delivery', mail: { messageId: 'fixture' }, delivery: { recipients: ['fixture@example.invalid'] }, padding: 'x'.repeat(262000) });
    const envelope = { ...sns(), Message: message, Timestamp: new Date().toISOString() };
    envelope.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(envelope)), key).toString('base64');
    const body = JSON.stringify(envelope);
    assert.ok(Buffer.byteLength(message) <= 262144);
    assert.ok(Buffer.byteLength(body) > 262144);
    const ingress = createExperimentalSnsDlqIngress({ topicArn: envelope.TopicArn, region: 'us-east-2', fetchCertificate: async () => new Response(cert), coordinator: { async submitSns(value) { return { ...(await f.coordinator.submitSns(value)), clean: false }; } } });
    const poller = createExperimentalSqsDlqPoller({ receive: async () => ({ Messages: [{ Body: body }] }), ingress });
    assert.deepEqual(await poller.pollOnce(), { status: 'persisted', clean: false, deletePermitted: false });
    assert.equal(f.db.prepare("SELECT count(*) n FROM intake_spool_intents WHERE kind='sns'").get().n, 1);
  } finally { f.close(); }
});

test('Lambda transition during SNS certificate fetch stops before persistence', async () => {
  const prior = process.env.AWS_LAMBDA_FUNCTION_NAME;
  let submissions = 0;
  try {
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    const key = readFileSync(new URL('./fixtures/sns-synthetic-cert/key.pem', import.meta.url));
    const cert = readFileSync(new URL('./fixtures/sns-synthetic-cert/cert.pem', import.meta.url));
    const envelope = { ...sns(), Timestamp: new Date().toISOString() };
    envelope.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(envelope)), key).toString('base64');
    const ingress = createExperimentalSnsDlqIngress({ topicArn: envelope.TopicArn, region: 'us-east-2', fetchCertificate: async () => { process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic'; return new Response(cert); }, coordinator: { async submitSns() { submissions++; return { status: 'persisted', clean: false, httpAcknowledgementPermitted: false }; } } });
    await assert.rejects(ingress.submitBody(Buffer.from(JSON.stringify(envelope))), /reconciliation/);
    assert.equal(submissions, 0);
    assert.throws(() => createExperimentalSnsDlqIngress({ topicArn: envelope.TopicArn, region: 'us-east-2', coordinator: { async submitSns() {} } }), /unavailable/);
  } finally { if (prior === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME; else process.env.AWS_LAMBDA_FUNCTION_NAME = prior; }
});

test("coordinator persists and deduplicates resolved references without exposing HTTP receipt or token", () => {
  const f = fixture();
  try {
    assert.deepEqual(f.coordinator.submitUnsubscribe("secret-token"), { status: "persisted", httpAcknowledgementPermitted: false });
    assert.deepEqual(f.coordinator.submitUnsubscribe("secret-token"), { status: "duplicate", httpAcknowledgementPermitted: false });
    assert.throws(() => f.coordinator.submitUnsubscribe("unknown-token"));
    const rows = f.db.prepare("SELECT ciphertext FROM intake_spool_intents").all();
    assert.equal(rows.length, 1);
    assert.equal(Buffer.from(rows[0].ciphertext).includes(Buffer.from("protected-recipient")), false);
    assert.equal(Buffer.from(rows[0].ciphertext).includes(Buffer.from("secret-token")), false);
  } finally { f.close(); }
});

test("SNS persists exact verified evidence and quarantines changed content for same identity", async () => {
  const f = fixture();
  try {
    const input = sns();
    assert.deepEqual(await f.coordinator.submitSns(input), { status: "persisted", httpAcknowledgementPermitted: false });
    assert.deepEqual(await f.coordinator.submitSns(input), { status: "duplicate", httpAcknowledgementPermitted: false });
    await assert.rejects(f.coordinator.submitSns({ ...input, Message: '{"fixture":"changed"}' }));
    assert.equal(f.db.prepare("SELECT state FROM intake_spool_intents").get().state, "quarantine");
  } finally { f.close(); }
});

test("SNS authentication is required and input cannot change during verification", async () => {
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  let verified;
  const f = fixture({ verifySns: async (message) => { verified = message; await waiting; } });
  try {
    const input = sns();
    const pending = f.coordinator.submitSns(input);
    input.Message = "mutated";
    input.MessageId = "other-message";
    release();
    await pending;
    assert.equal(verified.Message, '{"fixture":"sensitive"}');
    assert.equal(verified.MessageId, "fixture-message");
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 1);
  } finally { f.close(); }
  const rejected = fixture({ verifySns: async () => { throw new Error("invalid signature"); } });
  try { await assert.rejects(rejected.coordinator.submitSns(sns())); assert.equal(rejected.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 0); }
  finally { rejected.close(); }
});

test("SNS intake rejects any verifier result other than the documented undefined success", async () => {
  for (const result of [false, true, null, 0, "ok", { valid: true }]) {
    for (const asynchronous of [false, true]) {
      const verifySns = asynchronous ? async () => result : () => result;
      const f = fixture({ verifySns });
      try {
        await assert.rejects(f.coordinator.submitSns(sns()));
        assert.equal(f.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 0);
      } finally { f.close(); }
    }
  }
});

test("SNS verification with RSA v1/v2 gates the same encrypted spool", async () => {
  const directory = mkdtempSync(join(tmpdir(), "posta-coordinator-sns-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem"), "-days", "1", "-subj", "/CN=sns.amazonaws.com"], { stdio: "ignore" });
    const key = readFileSync(join(directory, "key.pem"));
    const cert = readFileSync(join(directory, "cert.pem"));
    const verifySns = createSnsVerifier({ topicArn: sns().TopicArn, region: "us-east-2", fetchCertificate: async () => new Response(cert) });
    const f = fixture({ verifySns });
    try {
      for (const version of ["1", "2"]) {
        const input = { ...sns(), MessageId: `fixture-message-${version}`, SignatureVersion: version, Subject: "" };
        input.Signature = sign(version === "2" ? "RSA-SHA256" : "RSA-SHA1", Buffer.from(snsStringToSign(input)), key).toString("base64");
        assert.equal((await f.coordinator.submitSns(input)).status, "persisted");
        await assert.rejects(f.coordinator.submitSns({ ...input, Message: "tampered" }));
      }
      assert.equal(f.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 2);
    } finally { f.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("invalid or asynchronous token lookup and closed coordinator never accept work", async () => {
  const f = fixture({ resolveToken: async () => ({ deliveryId: "fake", reference: Buffer.from("x") }) });
  try {
    assert.throws(() => f.coordinator.submitUnsubscribe("secret-token"));
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 0);
    f.coordinator.close();
    assert.throws(() => f.coordinator.submitUnsubscribe("secret-token"));
    await assert.rejects(f.coordinator.submitSns(sns()));
  } finally { f.close(); }
});

test("missing or revoked fence prevents an acceptance result", () => {
  const f = fixture();
  try {
    f.setFence(false);
    assert.throws(() => f.coordinator.submitUnsubscribe("secret-token"));
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 0);
  } finally { f.close(); }
});

test("experimental HTTP connects validation and real spool but never returns acceptance", async () => {
  const f = fixture();
  const server = createExperimentalIntakeServer({ headersTimeoutMs: 1000, bodyTimeoutMs: 1000, coordinator: f.coordinator });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const click = await fetch(`${base}/u/secret-token/one-click`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
    assert.equal(click.status, 503);
    assert.equal((await click.text()).includes("secret-token"), false);
    const retry = await fetch(`${base}/u/secret-token/one-click`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
    assert.equal(retry.status, 503);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 1);
    const event = await fetch(`${base}/webhooks/ses`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(sns()) });
    assert.equal(event.status, 503);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 2);
    const malformed = await fetch(`${base}/webhooks/ses`, { method: "POST", headers: { "content-type": "text/plain" }, body: '{"Type":"Notification","Type":"Other"}' });
    assert.equal(malformed.status, 400);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 2);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    f.close();
  }
});

test("manual POST accepts only the existing empty form before coordinator mutation", async () => {
  const f = fixture();
  const server = createExperimentalIntakeServer({ headersTimeoutMs: 1000, bodyTimeoutMs: 1000, coordinator: f.coordinator });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/u/secret-token`;
  try {
    for (const [headers, body] of [
      [{ "content-type": "application/json" }, '{"unexpected":true}'],
      [{ "content-type": "application/json" }, ""],
      [{ "content-type": "application/x-www-form-urlencoded" }, "unexpected=true"],
      [{ "content-type": "text/plain" }, "anything"],
    ]) {
      const response = await fetch(url, { method: "POST", headers, body });
      assert.equal(response.status, 400);
      assert.equal(f.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 0);
    }
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "" });
    assert.equal(response.status, 503);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 1);
    const retry = await fetch(url, { method: "POST" });
    assert.equal(retry.status, 503);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    f.close();
  }
});

test("SNS invalid verification returns 403 and transient failure or confirmation returns 503 without mutation", async () => {
  let mode = "invalid";
  let calls = 0;
  const f = fixture({ verifySns: async () => {
    calls++;
    if (mode === "invalid") throw new InvalidSnsMessageError("invalid synthetic signature");
    throw new Error("synthetic certificate unavailable");
  } });
  const server = createExperimentalIntakeServer({ headersTimeoutMs: 1000, bodyTimeoutMs: 1000, coordinator: f.coordinator });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/webhooks/ses`;
  try {
    const send = (body) => fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(body) });
    assert.equal((await send(sns())).status, 403);
    mode = "unavailable";
    assert.equal((await send(sns())).status, 503);
    assert.equal((await send({ ...sns(), Type: "SubscriptionConfirmation", SubscribeURL: "https://example.invalid/" })).status, 503);
    assert.equal(calls, 2);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM intake_spool_intents").get().n, 0);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    f.close();
  }
});

test("public closed receiver ignores injected coordinator configuration", async () => {
  let invoked = false;
  const server = createIntakeServer({ headersTimeoutMs: 1000, bodyTimeoutMs: 1000, coordinator: { submitUnsubscribe() { invoked = true; } } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/u/secret-token`, { method: "POST" });
    assert.equal(response.status, 503);
    assert.equal(invoked, false);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
