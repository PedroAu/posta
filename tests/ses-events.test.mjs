import test from "node:test";
import assert from "node:assert/strict";
import { sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSnsVerifier,
  snsStringToSign,
  recordSesEvent,
  InvalidSnsMessageError,
  InvalidSesEventError,
} from "../server/ses-events.mjs";
import { createEmailProvider, publicHttps } from "../server/provider.mjs";
import { createStore } from "../server/db.mjs";
import { SNS_IDENTITY_SCHEMA_SQL } from "../server/migrations/0003-sns-event-identity.mjs";

const topicArn = "arn:aws:sns:us-east-2:123456789012:posta-ses-events";
const certUrl =
  "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-test.pem";
const folder = mkdtempSync(join(tmpdir(), "posta-sns-signature-"));
// Ephemeral test-only certificate; no AWS credential or real signing key is used.
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    join(folder, "key.pem"),
    "-out",
    join(folder, "cert.pem"),
    "-days",
    "1",
    "-subj",
    "/CN=sns.amazonaws.com",
  ],
  { stdio: "ignore" },
);
const cert = readFileSync(join(folder, "cert.pem")),
  key = readFileSync(join(folder, "key.pem"));
rmSync(folder, { recursive: true });
function envelope(type = "Notification", version = "2") {
  const message = {
    Type: type,
    MessageId: "sns-fixture-id",
    Timestamp: new Date().toISOString(),
    TopicArn: topicArn,
    Message: '{"eventType":"Delivery"}',
    Subject: "SES event",
    SignatureVersion: version,
    SigningCertURL: certUrl,
    ...(type === "SubscriptionConfirmation"
      ? {
          SubscribeURL:
            "https://sns.us-east-2.amazonaws.com/?Action=ConfirmSubscription",
          Token: "test-only-token",
        }
      : {}),
  };
  message.Signature = sign(
    version === "2" ? "RSA-SHA256" : "RSA-SHA1",
    Buffer.from(snsStringToSign(message)),
    key,
  ).toString("base64");
  return message;
}
function verifier() {
  return createSnsVerifier({
    topicArn,
    region: "us-east-2",
    fetchCertificate: async () => new Response(cert),
  });
}

test("SNS validates real RSA signatures for v1, v2 and subscription confirmations", async () => {
  const verify = verifier();
  for (const type of ["Notification", "SubscriptionConfirmation"])
    for (const version of ["1", "2"])
      await assert.doesNotReject(verify(envelope(type, version)));
});
test('SNS certificate response must contain exactly one canonical PEM certificate', async () => {
  const message = envelope();
  const verifyResponse = data => createSnsVerifier({ topicArn, region: 'us-east-2', fetchCertificate: async () => new Response(data) });
  await assert.doesNotReject(verifyResponse(cert.toString().replace(/\n/g, '\r\n'))(message));
  for (const data of [Buffer.concat([cert, cert]), Buffer.concat([cert, Buffer.from('unexpected')]), Buffer.concat([Buffer.from('unexpected\n'), cert]), Buffer.from([255, ...cert])]) {
    await assert.rejects(verifyResponse(data)(message), error => !(error instanceof InvalidSnsMessageError));
  }
});
test('SNS rejects a signing certificate whose identity does not match the regional signing name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-sns-name-'));
  try {
    const keyPath = join(dir, 'key.pem'), certPath = join(dir, 'cert.pem');
    writeFileSync(keyPath, key, { mode: 0o600 });
    for (const args of [
      ['-subj', '/CN=attacker.example'],
      ['-subj', '/CN=sns.amazonaws.com', '-addext', 'subjectAltName=DNS:attacker.example'],
    ]) {
      execFileSync('openssl', ['req', '-new', '-x509', '-key', keyPath, '-out', certPath, '-days', '1', ...args], { stdio: 'ignore' });
      const wrong = readFileSync(certPath);
      const verify = createSnsVerifier({ topicArn, region: 'us-east-2', fetchCertificate: async () => new Response(wrong) });
      await assert.rejects(verify(envelope()), error => !(error instanceof InvalidSnsMessageError) && /certificate identity/.test(error.message));
    }
  } finally { rmSync(dir, { recursive: true }); }
});
test('SNS uses the regional signing identity in regions that require it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-sns-regional-'));
  try {
    const keyPath = join(dir, 'key.pem'), certPath = join(dir, 'cert.pem');
    writeFileSync(keyPath, key, { mode: 0o600 });
    execFileSync('openssl', ['req', '-new', '-x509', '-key', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=sns-signing.eu-south-1.amazonaws.com'], { stdio: 'ignore' });
    const region = 'eu-south-1', regionalTopic = 'arn:aws:sns:eu-south-1:123456789012:fixture';
    const message = { ...envelope(), TopicArn: regionalTopic, SigningCertURL: 'https://sns.eu-south-1.amazonaws.com/SimpleNotificationService-fixture.pem' };
    message.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(message)), key).toString('base64');
    const verify = createSnsVerifier({ topicArn: regionalTopic, region, fetchCertificate: async () => new Response(readFileSync(certPath)) });
    await assert.doesNotReject(verify(message));
    const wrong = createSnsVerifier({ topicArn: regionalTopic, region, fetchCertificate: async () => new Response(cert) });
    await assert.rejects(wrong(message), /certificate identity/);
  } finally { rmSync(dir, { recursive: true }); }
});
test("SNS rejects tampered payloads, topics, algorithms and future timestamps", async () => {
  for (const patch of [
    { Message: "forged" },
    { TopicArn: "arn:aws:sns:us-east-2:123456789012:other" },
    { SignatureVersion: "9" },
    { Timestamp: new Date(Date.now() + 600000).toISOString() },
  ])
    await assert.rejects(verifier()({ ...envelope(), ...patch }));
});
test("SNS rejects ambiguous or oversized signature encoding before certificate fetch", async () => {
  let fetched = 0;
  const verify = createSnsVerifier({ topicArn, region: 'us-east-2', fetchCertificate: async () => { fetched++; return new Response(cert); } });
  const valid = envelope();
  for (const signature of [valid.Signature + '!!!', valid.Signature + '\n', valid.Signature + '=', 'a', 'A'.repeat(1372), '']) {
    await assert.rejects(verify({ ...valid, Signature: signature }), InvalidSnsMessageError);
  }
  assert.equal(fetched, 0);
  await assert.doesNotReject(verify(valid));
  assert.equal(fetched, 1);
});
test('SNS bounds concurrent certificate fetches and shares a request for the same URL', async () => {
  const pending = new Map();
  let calls = 0;
  const verify = createSnsVerifier({ topicArn, region: 'us-east-2', fetchCertificate: url => { calls++; return new Promise(resolve => pending.set(url, resolve)); } });
  const message = envelope();
  const input = index => ({ ...message, SigningCertURL: `https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture${index}.pem` });
  const first = Array.from({ length: 8 }, (_, index) => verify(input(index)));
  const shared = verify(input(0));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 8);
  await assert.rejects(verify(input(8)), error => !(error instanceof InvalidSnsMessageError) && /capacity/.test(error.message));
  for (const release of pending.values()) release(new Response(cert));
  await Promise.all([...first, shared]);
  const retry = verify(input(8));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 9);
  pending.get(input(8).SigningCertURL)(new Response(cert));
  await retry;
});
test('SNS releases a certificate fetch slot after failure', async () => {
  let calls = 0;
  const verify = createSnsVerifier({ topicArn, region: 'us-east-2', fetchCertificate: async () => { if (++calls === 1) throw new Error('synthetic failure'); return new Response(cert); } });
  await assert.rejects(verify(envelope()), /synthetic failure/);
  await assert.doesNotReject(verify(envelope()));
  assert.equal(calls, 2);
});
test("SNS defers a cached key mismatch and rechecks with freshly retrieved certificate", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-sns-replacement-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=sns.amazonaws.com'], { stdio: 'ignore' });
    const nextCert = readFileSync(join(dir, 'cert.pem')), nextKey = readFileSync(join(dir, 'key.pem'));
    let calls = 0, offline = false;
    const verify = createSnsVerifier({ topicArn, region: 'us-east-2', fetchCertificate: async () => { calls++; if (offline) throw new Error('synthetic unavailable'); return new Response(calls === 1 ? cert : nextCert); } });
    await verify(envelope());
    const updated = envelope();
    updated.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(updated)), nextKey).toString('base64');
    await assert.rejects(verify(updated), error => !(error instanceof InvalidSnsMessageError));
    assert.equal(calls, 1);
    offline = true;
    await assert.rejects(verify(updated), error => !(error instanceof InvalidSnsMessageError));
    offline = false;
    await assert.doesNotReject(verify(updated));
    assert.equal(calls, 3);
    const forged = { ...updated, Message: 'tampered' };
    await assert.rejects(verify(forged), error => !(error instanceof InvalidSnsMessageError));
    await assert.rejects(verify(forged), InvalidSnsMessageError);
    assert.equal(calls, 4);
  } finally { rmSync(dir, { recursive: true }); }
});
test("SNS rechecks a cached certificate if the system clock moves backward", async (t) => {
  const initial = Date.now();
  let now = initial, fetched = 0;
  t.mock.method(Date, 'now', () => now);
  const message = { ...envelope(), Timestamp: new Date(initial - 7200000).toISOString() };
  message.Signature = sign('RSA-SHA256', Buffer.from(snsStringToSign(message)), key).toString('base64');
  const verify = createSnsVerifier({ topicArn, region: 'us-east-2', fetchCertificate: async () => { fetched++; return new Response(cert); } });
  await verify(message);
  now = initial - 3600000;
  await assert.rejects(verify(message), /certificate/);
  assert.equal(fetched, 1);
});
test("SNS never fetches untrusted, redirected or oversized certificates", async () => {
  let fetched = 0;
  const verify = createSnsVerifier({
    topicArn,
    region: "us-east-2",
    fetchCertificate: async () => {
      fetched++;
      throw new Error("must not reach network");
    },
  });
  for (const url of [
    "http://sns.us-east-2.amazonaws.com/SimpleNotificationService-test.pem",
    "https://sns.us-east-2.amazonaws.com.attacker.example/SimpleNotificationService-test.pem",
    "https://127.0.0.1/cert.pem",
    "https://sns.us-east-2.amazonaws.com/other.pem",
    "https://user:pass@sns.us-east-2.amazonaws.com/SimpleNotificationService-test.pem",
  ])
    await assert.rejects(verify({ ...envelope(), SigningCertURL: url }));
  assert.equal(fetched, 0);
  const huge = createSnsVerifier({
    topicArn,
    region: "us-east-2",
    fetchCertificate: async (_url, options) => {
      assert.equal(options.redirect, "error");
      return new Response("x".repeat(20001));
    },
  });
  await assert.rejects(huge(envelope()), /too large/);
});
test("SNS differentiates invalid envelopes from unavailable configuration and certificate", async () => {
  let fetched = 0;
  const online = createSnsVerifier({ topicArn, region: "us-east-2", fetchCertificate: async () => { fetched++; throw new Error("synthetic network failure"); } });
  for (const message of [null, { ...envelope(), TopicArn: "arn:aws:sns:us-east-2:123456789012:other" }, { ...envelope(), SigningCertURL: "not a URL" }, { ...envelope(), Message: undefined }]) {
    await assert.rejects(online(message), InvalidSnsMessageError);
  }
  assert.equal(fetched, 0);
  await assert.rejects(online(envelope()), (error) => !(error instanceof InvalidSnsMessageError));
  const badConfig = createSnsVerifier({ topicArn: "invalid", region: "us-east-2", fetchCertificate: async () => { throw new Error("not called"); } });
  await assert.rejects(badConfig(envelope()), (error) => !(error instanceof InvalidSnsMessageError));
  await assert.rejects(verifier()({ ...envelope(), Message: "tampered" }), InvalidSnsMessageError);
  const store = createStore(":memory:");
  try {
    for (const input of ["{", JSON.stringify({ mail: {} })])
      assert.throws(() => recordSesEvent(store, { Message: input }), InvalidSesEventError);
  } finally { store.db.close(); }
});
test("public unsubscribe origin rejects local, IP and credential-bearing URLs", () => {
  for (const url of [
    "http://posta.example.com",
    "https://localhost",
    "https://127.0.0.1",
    "https://10.0.0.1",
    "https://[::1]",
    "https://posta.internal",
    "https://a:b@posta.example.com",
    "https://posta.example.com/?token=x",
  ])
    assert.equal(publicHttps(url), false, url);
  assert.equal(publicHttps("https://posta.rhcursos.com.br"), true);
});
test("unregistered SES identity preserves account diagnostics and blocks sending", async () => {
  const provider = createEmailProvider(
    {
      EMAIL_PROVIDER: "ses",
      AWS_REGION: "us-east-2",
      SEND_ENABLED: "true",
      VERIFIED_SENDER_EMAIL: "owner@example.com",
      SES_OWNER_EMAIL: "owner@example.com",
      APP_URL: "https://posta.example.com",
    },
    {
      sesClient: {
        async send(command) {
          if (command.constructor.name === "GetAccountCommand")
            return {
              SendingEnabled: true,
              ProductionAccessEnabled: true,
              SendQuota: {
                Max24HourSend: 200,
                SentLast24Hours: 0,
                MaxSendRate: 1,
              },
            };
          throw Object.assign(new Error("not found"), {
            name: "NotFoundException",
          });
        },
      },
    },
  );
  await provider.refresh();
  const status = provider.status({ email: "owner@example.com" });
  assert.equal(status.ready, false);
  assert.equal(status.diagnostics.account.remaining, 200);
  assert.equal(status.diagnostics.identity.verified, false);
});
test("SES feedback requires its type-specific object and handles redacted recipients without effects", () => {
  const store = createStore(":memory:");
  const wrap = (event) => ({ Type: "Notification", TopicArn: topicArn, Message: JSON.stringify(event), MessageId: "fake-event", Timestamp: new Date().toISOString() });
  try {
    for (const type of ["Delivery", "Bounce", "Complaint"]) {
      const base = { eventType: type, mail: { messageId: "fake-provider" } };
      assert.throws(() => recordSesEvent(store, wrap(base)), InvalidSesEventError);
    }
    for (const [type, object] of [["Delivery", { delivery: {} }], ["Bounce", { bounce: { bounceType: "Permanent", bouncedRecipients: [] } }], ["Complaint", { complaint: { complainedRecipients: [{}] } }]]) {
      assert.deepEqual(recordSesEvent(store, wrap({ eventType: type, mail: { messageId: "fake-provider" }, ...object })), { retry: true });
    }
    for (const eventType of ["Open", "toString", "__proto__", "future-provider-event"]) {
      assert.deepEqual(recordSesEvent(store, wrap({ eventType, mail: { messageId: "fake-provider" } })), { retry: true });
    }
    for (const bounceType of ["Undetermined", "unexpected", ""]) {
      assert.deepEqual(recordSesEvent(store, wrap({ eventType: "Bounce", mail: { messageId: "fake-provider" }, bounce: { bounceType, bouncedRecipients: [{ emailAddress: "person@example.invalid" }] } })), { retry: true });
    }
    assert.deepEqual(recordSesEvent(store, wrap({ eventType: "Delivery", notificationType: "Complaint", mail: { messageId: "fake-provider" }, delivery: { recipients: ["person@example.invalid"] } })), { retry: true });
    const duplicate = wrap({ eventType: "Delivery", mail: { messageId: "fake-provider" }, delivery: { recipients: ["person@example.invalid"] } });
    duplicate.Message = '{"eventType":"Delivery","eventType":"Complaint","mail":{"messageId":"fake-provider"},"delivery":{"recipients":["person@example.invalid"]}}';
    assert.deepEqual(recordSesEvent(store, duplicate), { retry: true });
    duplicate.Message = '{"eventType":"Delivery","mail":{"messageId":"first","messageId":"second"},"delivery":{"recipients":["person@example.invalid"]}}';
    assert.deepEqual(recordSesEvent(store, duplicate), { retry: true });
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM provider_events").get().n, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM suppressions").get().n, 0);
  } finally { store.db.close(); }
});
test("SES feedback waits for complete, unambiguous correlation before any effect", () => {
  const store = createStore(":memory:");
  const db = store.db;
  db.exec(SNS_IDENTITY_SCHEMA_SQL);
  const insertJob = db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created,provider_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const addJob = (id, tenant, email) => insertJob.run(id, tenant, "campaign", `contact-${id}`, email, "accepted", "ses", "html", "subject", "{}", "", `token-${id}`, "2026-01-01T00:00:00Z", "provider-1");
  const wrap = (recipients, messageId = "event-1") => ({ Type: "Notification", TopicArn: topicArn, MessageId: messageId, Timestamp: "2026-01-01T00:00:00Z", Message: JSON.stringify({ eventType: "Complaint", mail: { messageId: "provider-1" }, complaint: { complainedRecipients: recipients } }) });
  const counts = () => ({ events: db.prepare("SELECT COUNT(*) AS n FROM sns_event_identities").get().n, feedback: db.prepare("SELECT COUNT(*) AS n FROM job_feedback").get().n, suppressed: db.prepare("SELECT COUNT(*) AS n FROM suppressions").get().n });
  try {
    addJob("one", "tenant-1", "a@example.com");
    db.prepare("INSERT INTO job_feedback VALUES(?,?,?)").run("one", "unknown", "2026-01-01T00:00:00Z");
    assert.deepEqual(recordSesEvent(store, wrap([{ emailAddress: "a@example.com" }])), { retry: true });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sns_event_identities").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM suppressions").get().n, 0);
    db.prepare("DELETE FROM job_feedback WHERE job=?").run("one");
    const both = [{ emailAddress: "a@example.com" }, { emailAddress: "b@example.com" }];
    assert.deepEqual(recordSesEvent(store, wrap(both)), { retry: true });
    assert.deepEqual(recordSesEvent(store, wrap([{ emailAddress: "a@example.com" }, {}])), { retry: true });
    assert.deepEqual(counts(), { events: 0, feedback: 0, suppressed: 0 });
    addJob("two", "tenant-1", "b@example.com");
    assert.deepEqual(recordSesEvent(store, wrap(both)), { duplicate: false, processed: 2 });
    assert.deepEqual(counts(), { events: 1, feedback: 2, suppressed: 2 });
    assert.deepEqual(recordSesEvent(store, wrap(both)), { duplicate: true, processed: 2 });
    assert.deepEqual(recordSesEvent(store, wrap([{ emailAddress: "a@example.com" }])), { retry: true });
    assert.deepEqual(recordSesEvent(store, { ...wrap(both), Subject: "altered" }), { retry: true });
    db.prepare("UPDATE jobs SET tenant=? WHERE id=?").run("tenant-2", "two");
    assert.deepEqual(recordSesEvent(store, wrap(both)), { retry: true });
    db.prepare("UPDATE jobs SET tenant=? WHERE id=?").run("tenant-1", "two");
    // Same SNS MessageId in a different topic has a distinct identity.
    assert.deepEqual(recordSesEvent(store, { ...wrap(both), TopicArn: `${topicArn}-other` }), { duplicate: false, processed: 2 });
    assert.equal(counts().events, 2);
    db.prepare("INSERT INTO provider_events VALUES(?,?,?,?)").run("legacy", "provider-1", "Complaint", "2026-01-01T00:00:00Z");
    assert.deepEqual(recordSesEvent(store, wrap(both, "legacy")), { retry: true });
    addJob("three", "tenant-2", "a@example.com");
    assert.deepEqual(recordSesEvent(store, wrap([{ emailAddress: "a@example.com" }], "event-2")), { retry: true });
    assert.deepEqual(counts(), { events: 2, feedback: 2, suppressed: 2 });
  } finally { db.close(); }
});
test("SNS retry refuses swapped legacy job recipients and version 1 mapping", () => {
  const store = createStore(":memory:");
  const db = store.db;
  db.exec(SNS_IDENTITY_SCHEMA_SQL);
  const insertJob = db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created,provider_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const add = (id, tenant, email) => insertJob.run(id, tenant, `campaign-${id}`, `contact-${id}`, email, "accepted", "ses", "html", "subject", "{}", "", `token-${id}`, "2026-01-01T00:00:00Z", "provider-1");
  const message = { Type: "Notification", TopicArn: topicArn, MessageId: "event", Timestamp: "2026-01-01T00:00:00Z", Message: JSON.stringify({ eventType: "Complaint", mail: { messageId: "provider-1" }, complaint: { complainedRecipients: [{ emailAddress: "a@example.com" }, { emailAddress: "b@example.com" }] } }) };
  const effects = () => ({
    feedback: db.prepare("SELECT * FROM job_feedback ORDER BY job").all().map((row) => ({ ...row })),
    suppressions: db.prepare("SELECT * FROM suppressions ORDER BY tenant,email").all().map((row) => ({ ...row })),
    identities: db.prepare("SELECT topic_arn,message_id,digest_version,hex(digest) AS digest,hex(mapping_digest) AS mapping FROM sns_event_identities ORDER BY topic_arn,message_id").all().map((row) => ({ ...row })),
  });
  try {
    add("job-a", "tenant-a", "a@example.com");
    add("job-b", "tenant-b", "b@example.com");
    assert.deepEqual(recordSesEvent(store, message), { duplicate: false, processed: 2 });
    const before = effects();
    assert.equal(before.identities[0].digest_version, 2);
    db.prepare("UPDATE jobs SET email=? WHERE id=?").run("b@example.com", "job-a");
    db.prepare("UPDATE jobs SET email=? WHERE id=?").run("a@example.com", "job-b");
    assert.deepEqual(recordSesEvent(store, message), { retry: true });
    assert.deepEqual(effects(), before);
    db.prepare("UPDATE jobs SET email=? WHERE id=?").run("a@example.com", "job-a");
    db.prepare("UPDATE jobs SET email=? WHERE id=?").run("b@example.com", "job-b");
    db.prepare("INSERT INTO sns_event_identities VALUES(?,?,1,?,?)").run(topicArn, "legacy-v1", Buffer.alloc(32, 1), Buffer.alloc(32, 2));
    const withLegacy = effects();
    assert.deepEqual(recordSesEvent(store, { ...message, MessageId: "legacy-v1" }), { retry: true });
    assert.deepEqual(effects(), withLegacy);
  } finally { db.close(); }
});
test("SES feedback asks SNS to retry unsupported types and an early event", () => {
  const store = createStore(":memory:");
  try {
    assert.equal(
      recordSesEvent(store, {
        Message: JSON.stringify({
          eventType: "Open",
          mail: { messageId: "id" },
        }),
      }).retry,
      true,
    );
    store.db
      .prepare(
        "INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "job-1",
        "tenant-1",
        "campaign-1",
        "contact-1",
        "a@example.com",
        "processing",
        "ses",
        "html",
        "subject",
        "{}",
        "",
        "token",
        new Date().toISOString(),
      );
    const result = recordSesEvent(store, {
      Type: "Notification", TopicArn: topicArn, MessageId: "early", Timestamp: new Date().toISOString(),
      Message: JSON.stringify({
        eventType: "Delivery",
        mail: { messageId: "ses-id", tags: { posta_job: ["job-1"] } },
        delivery: { recipients: ["a@example.com"] },
      }),
    });
    assert.equal(result.retry, true);
    assert.equal(
      store.db.prepare("SELECT COUNT(*) AS n FROM provider_events").get().n,
      0,
    );
  } finally {
    store.db.close();
  }
});
