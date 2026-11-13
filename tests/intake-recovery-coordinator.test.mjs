import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createNonceAllocator } from "../server/intake/envelope.mjs";
import { createRecoveryCoordinator } from "../server/intake/recovery-coordinator.mjs";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "posta-recovery-core-"));
  const spoolPath = join(dir, "spool.sqlite");
  let spoolDb = new DatabaseSync(spoolPath);
  const mainDb = new DatabaseSync(join(dir, "main.sqlite"));
  const payloadKey = randomBytes(32);
  const dedupKey = randomBytes(32);
  const clock = { now: () => new Date("2026-11-05T12:00:00.000Z") };
  let held = false;
  let fence = true;
  let attemptCount = 0;
  const barrier = { withAttempt(_context, operation) {
    if (held || !fence) throw new Error("fence unavailable");
    held = true;
    attemptCount++;
    try { return operation({ assertFence() { if (!held || !fence) throw new Error("fence unavailable"); } }); }
    finally { held = false; }
  } };
  const withIdentityLock = (_id, operation) => { if (!held) throw new Error("global lock unavailable"); return operation(); };
  const keyProvider = {
    activeWrite(_id, purpose) { return { key: purpose === "payload" ? payloadKey : dedupKey, keyId: purpose, epochId: "e", proof: "fixture" }; },
    readById(_id, purpose) { return { key: purpose === "payload" ? payloadKey : dedupKey }; },
  };
  const attestationVerifier = { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) };
  mainDb.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,email TEXT,status TEXT,mode TEXT,provider_id TEXT); CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER); CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,PRIMARY KEY(tenant,email)); CREATE TABLE job_feedback(job TEXT PRIMARY KEY,status TEXT,created TEXT); CREATE TABLE provider_events(id TEXT PRIMARY KEY,provider_id TEXT,type TEXT,created TEXT); CREATE TABLE sns_event_identities(topic_arn TEXT,message_id TEXT,digest_version INTEGER,digest BLOB,mapping_digest BLOB,PRIMARY KEY(topic_arn,message_id)); CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,current INTEGER,PRIMARY KEY(tenant,contact,epoch_id,purpose_id)); CREATE TABLE intake_replay_effects(installation TEXT,tenant TEXT,epoch_id TEXT,purpose_id TEXT,PRIMARY KEY(installation,tenant,epoch_id,purpose_id)); CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT,PRIMARY KEY(installation,intent_id)); INSERT INTO jobs VALUES('sent','t','c','person@example.invalid','accepted','ses','provider'); INSERT INTO jobs VALUES('queued','t','c','person@example.invalid','queued','ses',NULL); INSERT INTO contacts VALUES('c','t','person@example.invalid','subscribed',1); INSERT INTO intake_subscription_epochs VALUES('t','c','epoch','purpose',1)");
  mainDb.exec("CREATE TABLE intake_job_consent(job TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,created TEXT); CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT); INSERT INTO intake_job_consent VALUES('sent','t','c','epoch','purpose','fixture')");
  const ref = Buffer.from(JSON.stringify({ version: 2, installationId: "i", tenantId: "t", jobId: "sent", contactId: "c", email: "person@example.invalid", subscriptionEpochId: "epoch", purposeId: "purpose", consentSnapshot: [{ epochId: "epoch", purposeId: "purpose", active: true }] }));
  let verify = async () => {};
  const makeCoordinator = () => createRecoveryCoordinator({ spoolDb, mainDb, barrier, proof: "fixture", installationId: "i", tenantId: "t", generationId: "g", policyVersion: "p", maxRecords: 20, maxPayloadBytes: 4096, keyProvider, attestationVerifier, policy: { allowCurrent: true, allowHistorical: false }, clock, resolveToken: (token) => { if (token !== "fixture-token") throw new Error("unknown"); return { deliveryId: "delivery", reference: ref }; }, verifySns: (...args) => verify(...args), withIdentityLock });
  let coordinator = makeCoordinator();
  // Fixture provisioning only; a real nonce epoch requires its own attested,
  // guarded administrative workflow, which this composition does not offer.
  createNonceAllocator(spoolDb).initialize({ installationId: "i", purpose: "payload", epochId: "e", prefix: randomBytes(4) });
  return { get spoolDb() { return spoolDb; }, mainDb, get coordinator() { return coordinator; }, get attempts() { return attemptCount; }, setFence(value) { fence = value; }, setVerify(value) { verify = value; }, reopenSpool() { coordinator.close(); spoolDb.close(); spoolDb = new DatabaseSync(spoolPath); coordinator = makeCoordinator(); }, close() { coordinator.close(); spoolDb.close(); mainDb.close(); payloadKey.fill(0); dedupKey.fill(0); rmSync(dir, { recursive: true, force: true }); } };
}

function sns(messageId = "sns-message") {
  return { Type: "Notification", Message: JSON.stringify({ eventType: "Complaint", mail: { messageId: "provider" }, complaint: { complainedRecipients: [{ emailAddress: "person@example.invalid" }] } }), MessageId: messageId, Timestamp: "2026-11-05T12:00:00.000Z", TopicArn: "arn:aws:sns:us-east-2:123456789012:fixture", SignatureVersion: "2", Signature: "fixture", SigningCertURL: "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem" };
}

test("one composition applies unsubscribe and SNS under the barrier without granting ACK or clean", async () => {
  const f = fixture();
  try {
    assert.deepEqual(f.coordinator.submitUnsubscribe("fixture-token"), { status: "persisted", httpAcknowledgementPermitted: false });
    assert.equal((await f.coordinator.submitSns(sns())).status, "persisted");
    const rows = f.spoolDb.prepare("SELECT id,kind FROM intake_spool_intents ORDER BY kind").all();
    for (const row of rows) {
      assert.deepEqual(await f.coordinator.replay(row.id), { status: "applied", clean: false, httpAcknowledgementPermitted: false });
      assert.equal((await f.coordinator.replay(row.id)).status, "already-applied");
    }
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 2);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 1);
    assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='queued'").get().status, "suppressed");
    assert.deepEqual(f.coordinator.inspectPresentEnvelopes(), { presentEnvelopesAuthenticated: true, clean: false });
    assert.deepEqual(f.coordinator.status(), { clean: false, httpAcknowledgementPermitted: false });
    assert.ok(f.attempts >= 7);
  } finally { f.close(); }
});

test("failure after main commit is retried via the marker without duplicating the effect", async () => {
  const f = fixture();
  try {
    await f.coordinator.submitSns(sns());
    const id = f.spoolDb.prepare("SELECT id FROM intake_spool_intents").get().id;
    f.spoolDb.exec("CREATE TRIGGER fixture_reject_applied BEFORE UPDATE OF state ON intake_spool_intents WHEN NEW.state='applied' BEGIN SELECT RAISE(ABORT,'fixture'); END");
    await assert.rejects(f.coordinator.replay(id), /spool update failed/);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 1);
    f.spoolDb.exec("DROP TRIGGER fixture_reject_applied");
    f.reopenSpool();
    assert.equal((await f.coordinator.replay(id)).status, "already-applied");
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 1);
  } finally { f.close(); }
});

test("quarantine, fence loss and closure during asynchronous SNS verification fail closed", async () => {
  const f = fixture();
  try {
    await f.coordinator.submitSns(sns());
    const id = f.spoolDb.prepare("SELECT id FROM intake_spool_intents").get().id;
    f.setVerify(async () => false);
    assert.equal((await f.coordinator.replay(id)).status, "quarantine");
    await assert.rejects(f.coordinator.replay(id));
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 0);
    f.setFence(false);
    assert.throws(() => f.coordinator.submitUnsubscribe("fixture-token"));
    f.setFence(true);
    let unblock;
    const wait = new Promise((resolve) => { unblock = resolve; });
    f.setVerify(async () => wait);
    const submission = f.coordinator.submitSns(sns("later"));
    f.coordinator.close();
    unblock();
    await assert.rejects(submission, /closed|unavailable/);
    assert.equal(f.spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 1);
  } finally { f.close(); }
});

test("loss observed inside each ingress transaction aborts its commit", async () => {
  const scenarios = [
    ["binding", "CREATE TRIGGER fixture_loss AFTER INSERT ON intake_material_guards BEGIN SELECT fixture_lose_fence(); END"],
    ["nonce", "CREATE TRIGGER fixture_loss AFTER UPDATE ON intake_nonce_epochs BEGIN SELECT fixture_lose_fence(); END"],
    ["intent", "CREATE TRIGGER fixture_loss AFTER INSERT ON intake_spool_intents BEGIN SELECT fixture_lose_fence(); END"],
  ];
  for (const [name, sql] of scenarios) {
    const f = fixture();
    try {
      f.spoolDb.function("fixture_lose_fence", () => { f.setFence(false); return 0; });
      f.spoolDb.exec(sql);
      assert.throws(() => f.coordinator.submitUnsubscribe("fixture-token"), undefined, name);
      assert.equal(f.spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 0, name);
      const count = f.spoolDb.prepare("SELECT counter FROM intake_nonce_epochs").get().counter;
      assert.equal(Buffer.from(count).readBigUInt64BE(), name === "intent" ? 1n : 0n, name);
      if (name === "binding") assert.equal(f.spoolDb.prepare("SELECT COUNT(*) n FROM intake_material_guards").get().n, 0);
    } finally { f.close(); }
  }
});

test("loss before replay commits blocks effects or preserves an already committed main effect", async () => {
  for (const kind of ["unsubscribe", "sns"]) {
    for (const boundary of ["main", "spool", "quarantine"]) {
      const f = fixture();
      try {
        if (kind === "unsubscribe") f.coordinator.submitUnsubscribe("fixture-token");
        else await f.coordinator.submitSns(sns());
        const id = f.spoolDb.prepare("SELECT id FROM intake_spool_intents").get().id;
        if (boundary === "quarantine") {
          if (kind === "unsubscribe") f.mainDb.exec("DELETE FROM intake_subscription_epochs");
          else f.setVerify(async () => false);
        }
        const db = boundary === "main" ? f.mainDb : f.spoolDb;
        db.function("fixture_lose_fence", () => { f.setFence(false); return 0; });
        if (boundary === "main") db.exec("CREATE TRIGGER fixture_loss AFTER INSERT ON intake_replay_applied BEGIN SELECT fixture_lose_fence(); END");
        else db.exec(`CREATE TRIGGER fixture_loss AFTER UPDATE OF state ON intake_spool_intents WHEN NEW.state='${boundary === "spool" ? "applied" : "quarantine"}' BEGIN SELECT fixture_lose_fence(); END`);
        await assert.rejects(f.coordinator.replay(id), undefined, `${kind} ${boundary}`);
        assert.equal(f.spoolDb.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(id).state, "pending", `${kind} ${boundary}`);
        assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, boundary === "spool" ? 1 : 0, `${kind} ${boundary}`);
        assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, boundary === "spool" ? 1 : 0, `${kind} ${boundary}`);
        if (boundary === "spool") {
          f.setFence(true);
          f.spoolDb.exec("DROP TRIGGER fixture_loss");
          f.reopenSpool();
          assert.equal((await f.coordinator.replay(id)).status, "already-applied");
        }
      } finally { f.close(); }
    }
  }
});

test("loss while recording an SNS identity conflict rolls back quarantine", async () => {
  const f = fixture();
  try {
    await f.coordinator.submitSns(sns());
    f.spoolDb.function("fixture_lose_fence", () => { f.setFence(false); return 0; });
    f.spoolDb.exec("CREATE TRIGGER fixture_loss AFTER INSERT ON intake_spool_conflicts BEGIN SELECT fixture_lose_fence(); END");
    await assert.rejects(f.coordinator.submitSns({ ...sns(), Message: "different fixture payload" }));
    assert.equal(f.spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_conflicts").get().n, 0);
    assert.equal(f.spoolDb.prepare("SELECT state FROM intake_spool_intents").get().state, "pending");
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 0);
  } finally { f.close(); }
});

test("loss after principal commit reports failure without claiming that committed effect rolled back", async () => {
  const f = fixture();
  try {
    await f.coordinator.submitSns(sns());
    const id = f.spoolDb.prepare("SELECT id FROM intake_spool_intents").get().id;
    const original = f.mainDb.exec.bind(f.mainDb);
    f.mainDb.exec = (sql) => {
      const result = original(sql);
      if (sql === "COMMIT") f.setFence(false);
      return result;
    };
    await assert.rejects(f.coordinator.replay(id));
    f.mainDb.exec = original;
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 1);
    assert.equal(f.spoolDb.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(id).state, "pending");
    f.setFence(true);
    assert.equal((await f.coordinator.replay(id)).status, "already-applied");
  } finally { f.close(); }
});
