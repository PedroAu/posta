import test from "node:test";
import assert from "node:assert/strict";
import { createHash, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createNonceAllocator } from "../server/intake/envelope.mjs";
import { createSpoolStore } from "../server/intake/spool-store.mjs";
import { createSnsReplay } from "../server/intake/sns-replay.mjs";
import { createSnsVerifier, snsStringToSign, InvalidSnsMessageError, recordSesEvent } from "../server/ses-events.mjs";
import { createStore } from "../server/db.mjs";

function fixture(maxPayloadBytes = 4096) {
  const fixtureDir = mkdtempSync(join(tmpdir(), "posta-sns-fixture-"));
  const spoolDb = new DatabaseSync(join(fixtureDir, "spool.sqlite"));
  const mainDb = new DatabaseSync(join(fixtureDir, "main.sqlite"));
  createNonceAllocator(spoolDb).initialize({ installationId: "i", purpose: "payload", epochId: "e", prefix: Buffer.from([1, 2, 3, 4]) });
  const keyProvider = { activeWrite(_i, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2), keyId: purpose, epochId: "e", proof: "test" }; }, readById(_i, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2) }; } };
  const clock = { now: () => new Date("2026-11-05T12:00:00.000Z") };
  const lock = (_identity, run) => run();
  const spoolStore = createSpoolStore({ db: spoolDb, installationId: "i", tenantId: "t", generationId: "g", policyVersion: "p", maxRecords: 30, maxPayloadBytes, clock, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock: lock });
  mainDb.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,email TEXT,status TEXT,mode TEXT,provider_id TEXT); CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER); CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,PRIMARY KEY(tenant,email)); CREATE TABLE job_feedback(job TEXT PRIMARY KEY,status TEXT,created TEXT); CREATE TABLE provider_events(id TEXT PRIMARY KEY,provider_id TEXT,type TEXT,created TEXT); CREATE TABLE sns_event_identities(topic_arn TEXT,message_id TEXT,digest_version INTEGER,digest BLOB,mapping_digest BLOB,PRIMARY KEY(topic_arn,message_id)); CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT,PRIMARY KEY(installation,intent_id)); INSERT INTO jobs VALUES('sent','t','c','person@example.invalid','accepted','ses','provider'); INSERT INTO jobs VALUES('pending','t','c','person@example.invalid','queued','ses',NULL); INSERT INTO contacts VALUES('c','t','person@example.invalid','subscribed',1)");
  let counter = 0;
  const persist = (type, options = {}) => {
    const event = { eventType: type, mail: { messageId: "provider" }, ...(type === "Delivery" ? { delivery: { recipients: options.recipients ?? ["person@example.invalid"] } } : type === "Bounce" ? { bounce: { bounceType: options.bounceType ?? "Permanent", bouncedRecipients: (options.recipients ?? ["person@example.invalid"]).map((emailAddress) => ({ emailAddress })) } } : { complaint: { complainedRecipients: (options.recipients ?? ["person@example.invalid"]).map((emailAddress) => ({ emailAddress })) } }) };
    const envelope = { Type: "Notification", Message: JSON.stringify(event), MessageId: `sns-${++counter}`, Timestamp: "2026-11-05T12:00:00.000Z", TopicArn: "arn:aws:sns:us-east-2:123456789012:fixture", SignatureVersion: "2", Signature: "fixture", SigningCertURL: "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem" };
    options.prepare?.(envelope);
    const plaintext = Buffer.from(JSON.stringify({ version: 1, envelope }));
    const id = spoolStore.persist({ kind: "sns", deliveryFields: [envelope.TopicArn, envelope.MessageId], verifiedDigest: createHash("sha256").update(plaintext).digest(), plaintext }).id;
    return { id, envelope };
  };
  const make = (verifySns = async () => {}, withIdentityLock = lock, withReplayAttempt) => createSnsReplay({ spoolDb, mainDb, spoolStore, installationId: "i", tenantId: "t", policyVersion: "p", clock, verifySns, withIdentityLock, withReplayAttempt });
  return { spoolDb, mainDb, spoolStore, persist, make, close() { spoolDb.close(); mainDb.close(); rmSync(fixtureDir, { recursive: true, force: true }); } };
}

test("SNS replay applies a large bounded message and remains idempotent", async () => {
  const f = fixture(2 * 1024 * 1024);
  try {
    const { id, envelope } = f.persist('Complaint', { prepare(value) { const event = JSON.parse(value.Message); event.padding = 'x'.repeat(261950); value.Message = JSON.stringify(event); } });
    assert.ok(Buffer.byteLength(envelope.Message) <= 262144);
    assert.ok(Buffer.byteLength(JSON.stringify({ version: 1, envelope })) > 262144);
    assert.equal((await f.make().replay(id)).status, 'applied');
    assert.equal((await f.make().replay(id)).status, 'already-applied');
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 1);
    assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='pending'").get().status, 'suppressed');
  } finally { f.close(); }
});

test("current HTTP identity and spool replay reconcile in either order", async () => {
  for (const first of ['http', 'spool']) {
    const f = fixture();
    let store;
    try {
      const { id, envelope } = f.persist('Complaint');
      store = createStore(f.mainDb.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file);
      const replay = f.make();
      if (first === 'http') {
        assert.deepEqual(recordSesEvent(store, envelope), { duplicate: false, processed: 1 });
        assert.deepEqual(await replay.replay(id), { status: 'applied' });
      } else {
        assert.deepEqual(await replay.replay(id), { status: 'applied' });
        assert.deepEqual(recordSesEvent(store, envelope), { duplicate: true, processed: 1 });
      }
      assert.deepEqual(await replay.replay(id), { status: 'already-applied' });
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM sns_event_identities').get().n, 1);
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 1);
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 1);
      assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='pending'").get().status, 'suppressed');
      assert.deepEqual(recordSesEvent(store, { ...envelope, Subject: 'changed' }), { retry: true });
    } finally { store?.db.close(); f.close(); }
  }
});

test("legacy SNS marker without signed digest remains quarantined on replay", async () => {
  const f = fixture();
  try {
    const { id, envelope } = f.persist('Complaint');
    f.mainDb.prepare('INSERT INTO provider_events VALUES(?,?,?,?)').run(envelope.MessageId, 'provider', 'Complaint', envelope.Timestamp);
    assert.deepEqual(await f.make().replay(id), { status: 'quarantine' });
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM sns_event_identities').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
  } finally { f.close(); }
});

test("SNS replay never executes a retained or repeated global-attempt callback", async () => {
  const f = fixture();
  try {
    const first = f.persist("Complaint");
    let retained;
    const deferred = f.make(undefined, undefined, (operation) => { retained = operation; return undefined; });
    await assert.rejects(deferred.replay(first.id), /replay attempt unavailable/);
    assert.throws(() => retained(), /replay attempt unavailable/);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 0);
    const repeated = f.make(undefined, undefined, (operation) => { operation(); return operation(); });
    await assert.rejects(repeated.replay(first.id), /replay attempt unavailable/);
    // The first callback may already have committed; do not claim rollback.
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 1);
    assert.equal((await f.make().replay(first.id)).status, "already-applied");
  } finally { f.close(); }
});

test("SNS replay distinguishes delivery, transient bounce, permanent bounce and complaint", async () => {
  for (const [type, bounceType, expected, suppressed] of [["Delivery", undefined, "delivered", false], ["Bounce", "Transient", "bounced", false], ["Bounce", "Permanent", "bounced", true], ["Complaint", undefined, "complained", true]]) {
    const f = fixture();
    try {
      const { id } = f.persist(type, { bounceType });
      assert.deepEqual(await f.make().replay(id), { status: "applied" });
      assert.deepEqual(await f.make().replay(id), { status: "already-applied" });
      assert.equal(f.mainDb.prepare("SELECT status FROM job_feedback WHERE job='sent'").get().status, expected);
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, Number(suppressed));
      assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='pending'").get().status, suppressed ? "suppressed" : "queued");
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 1);
      assert.equal(f.spoolDb.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(id).state, "applied");
    } finally { f.close(); }
  }
});

test("SNS complaint suppresses the current contact and pending job with different address casing", async () => {
  const f = fixture();
  try {
    f.mainDb.exec("UPDATE contacts SET email='PERSON@example.invalid'; UPDATE jobs SET email='PERSON@example.invalid' WHERE id='pending'");
    const { id } = f.persist('Complaint');
    assert.deepEqual(await f.make().replay(id), { status: 'applied' });
    assert.equal(f.mainDb.prepare('SELECT status FROM contacts').get().status, 'unsubscribed');
    assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='pending'").get().status, 'suppressed');
    assert.equal((await f.make().replay(id)).status, 'already-applied');
  } finally { f.close(); }
});

test("SNS replay recusa endereço de job com bytes ocultos após NUL", async () => {
  const f = fixture();
  try {
    const { id } = f.persist('Complaint');
    f.mainDb.prepare("UPDATE jobs SET email=CAST(? AS TEXT) WHERE id='sent'").run(Buffer.concat([Buffer.from('person@example.invalid'), Buffer.from([0]), Buffer.from('unexpected')]));
    assert.deepEqual(await f.make().replay(id), { status: 'quarantine' });
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM job_feedback').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
  } finally { f.close(); }
});

test("SNS replay põe em quarentena endereço histórico com UTF-8 inválido", async () => {
  const f = fixture();
  try {
    const { id } = f.persist('Bounce');
    f.mainDb.prepare("UPDATE jobs SET email=CAST(? AS TEXT) WHERE id='sent'").run(Buffer.concat([Buffer.from('person@example.invalid'), Buffer.from([0xff])]));
    assert.deepEqual(await f.make().replay(id), { status: 'quarantine' });
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
  } finally { f.close(); }
});

test("SNS replay recusa tenant com bytes ocultos após NUL", async () => {
  const f = fixture();
  try {
    const { id } = f.persist('Complaint');
    f.mainDb.prepare("UPDATE jobs SET tenant=CAST(? AS TEXT) WHERE id='sent'").run(Buffer.from([0x74, 0x00, 0x78]));
    assert.deepEqual(await f.make().replay(id), { status: 'quarantine' });
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
  } finally { f.close(); }
});

test("SNS replay recusa identificador de job com bytes ocultos após NUL", async () => {
  const f = fixture();
  try {
    const { id } = f.persist('Complaint');
    f.mainDb.prepare("UPDATE jobs SET id=CAST(? AS TEXT) WHERE id='sent'").run(Buffer.concat([Buffer.from('sent'), Buffer.from([0, 0x78])]));
    assert.deepEqual(await f.make().replay(id), { status: 'quarantine' });
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM job_feedback').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
  } finally { f.close(); }
});

test("SNS event remains pending until provider ID can be correlated", async () => {
  const f = fixture();
  try {
    f.mainDb.prepare("UPDATE jobs SET provider_id=NULL WHERE id='sent'").run();
    const { id } = f.persist('Complaint');
    assert.deepEqual(await f.make().replay(id), { status: 'deferred', reason: 'provider_mapping_unavailable' });
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(id).state, 'pending');
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    f.mainDb.prepare("UPDATE jobs SET provider_id='provider' WHERE id='sent'").run();
    assert.deepEqual(await f.make().replay(id), { status: 'applied' });
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 1);
  } finally { f.close(); }
});

test('SNS job tag cannot resolve an unknown provider ID or contradict its mapping', async () => {
  for (const scenario of ['matching', 'contradictory', 'multiple', 'unknown-provider']) {
    const f = fixture();
    let store;
    try {
      const { id, envelope } = f.persist('Complaint', { prepare(value) {
        const event = JSON.parse(value.Message);
        event.mail.tags = { posta_job: scenario === 'contradictory' ? ['pending'] : scenario === 'multiple' ? ['sent', 'pending'] : ['sent'] };
        value.Message = JSON.stringify(event);
      } });
      if (scenario === 'unknown-provider') f.mainDb.prepare("UPDATE jobs SET provider_id=NULL WHERE id='sent'").run();
      const outcome = await f.make().replay(id);
      if (scenario === 'matching') {
        assert.equal(outcome.status, 'applied');
        assert.equal((await f.make().replay(id)).status, 'already-applied');
        store = createStore(f.mainDb.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file);
        assert.deepEqual(recordSesEvent(store, envelope), { duplicate: true, processed: 1 });
      } else {
        assert.equal(outcome.status, scenario === 'unknown-provider' ? 'deferred' : 'quarantine');
        assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
        assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
        store = createStore(f.mainDb.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file);
        assert.deepEqual(recordSesEvent(store, envelope), { retry: true });
      }
    } finally { store?.db.close(); f.close(); }
  }
});

test('Delivery and Bounce handle matching, empty and repeated job tags consistently', async () => {
  for (const type of ['Delivery', 'Bounce']) {
    for (const tags of [['sent'], [], [''], ['sent', 'sent']]) {
      const f = fixture();
      let store;
      try {
        const { id, envelope } = f.persist(type, { prepare(value) {
          const event = JSON.parse(value.Message);
          event.mail.tags = { posta_job: tags };
          value.Message = JSON.stringify(event);
        } });
        const matching = tags.length === 1 && tags[0] === 'sent';
        assert.deepEqual(await f.make().replay(id), { status: matching ? 'applied' : 'quarantine' });
        const feedback = f.mainDb.prepare('SELECT job,status FROM job_feedback').all();
        assert.deepEqual(feedback.map(row => ({ ...row })), matching ? [{ job: 'sent', status: type === 'Delivery' ? 'delivered' : 'bounced' }] : []);
        assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, matching ? 1 : 0);
        assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, matching && type === 'Bounce' ? 1 : 0);
        store = createStore(f.mainDb.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file);
        assert.deepEqual(recordSesEvent(store, envelope), matching ? { duplicate: true, processed: 1 } : { retry: true });
      } finally { store?.db.close(); f.close(); }
    }
  }
});

test('a single job tag cannot claim a provider event mapped to multiple jobs', async () => {
  for (const type of ['Delivery', 'Bounce']) {
    const f = fixture();
    let store;
    try {
      f.mainDb.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?)').run('other', 't', 'other-contact', 'other@example.invalid', 'accepted', 'ses', 'provider');
      const { id, envelope } = f.persist(type, { recipients: ['person@example.invalid', 'other@example.invalid'], prepare(value) {
        const event = JSON.parse(value.Message);
        event.mail.tags = { posta_job: ['sent'] };
        value.Message = JSON.stringify(event);
      } });
      assert.deepEqual(await f.make().replay(id), { status: 'quarantine' });
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM sns_event_identities').get().n, 0);
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM job_feedback').get().n, 0);
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
      store = createStore(f.mainDb.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file);
      assert.deepEqual(recordSesEvent(store, envelope), { retry: true });
    } finally { store?.db.close(); f.close(); }
  }
});

test("SNS replay quarantines unclassified bounce types without consuming the event", async () => {
  for (const bounceType of ["Undetermined", "unexpected", ""]) {
    const f = fixture();
    try {
      const { id } = f.persist("Bounce", { bounceType });
      assert.deepEqual(await f.make().replay(id), { status: "quarantine" });
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM job_feedback").get().n, 0);
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 0);
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM sns_event_identities").get().n, 0);
      assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='pending'").get().status, "queued");
    } finally { f.close(); }
  }
});

test("SNS replay quarantines an unknown prior feedback status before changing main state", async () => {
  const f = fixture();
  try {
    f.mainDb.prepare("INSERT INTO job_feedback VALUES(?,?,?)").run("sent", "unknown", "2026-11-05T12:00:00.000Z");
    const { id } = f.persist("Complaint");
    assert.deepEqual(await f.make().replay(id), { status: "quarantine" });
    assert.equal(f.mainDb.prepare("SELECT status FROM job_feedback WHERE job='sent'").get().status, "unknown");
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 0);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM sns_event_identities").get().n, 0);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 0);
  } finally { f.close(); }
});

test("SNS replay reverifies signed evidence using RSA v1 and v2 without network", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-sns-replay-rsa-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=sns.amazonaws.com"], { stdio: "ignore" });
    const key = readFileSync(join(dir, "key.pem"));
    const cert = readFileSync(join(dir, "cert.pem"));
    for (const version of ["1", "2"]) {
      const f = fixture();
      try {
        const prepare = (envelope) => { envelope.SignatureVersion = version; envelope.Signature = sign(version === "2" ? "RSA-SHA256" : "RSA-SHA1", Buffer.from(snsStringToSign(envelope)), key).toString("base64"); };
        const valid = f.persist("Complaint", { prepare });
        const verify = createSnsVerifier({ topicArn: valid.envelope.TopicArn, region: "us-east-2", fetchCertificate: async () => new Response(cert) });
        assert.deepEqual(await f.make(verify).replay(valid.id), { status: "applied" });
        const invalid = f.persist("Complaint", { prepare: (envelope) => { prepare(envelope); envelope.Message += " "; } });
        assert.deepEqual(await f.make(verify).replay(invalid.id), { status: "deferred", reason: "verifier_unavailable" });
        assert.equal(f.spoolDb.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(invalid.id).state, "pending");
        assert.deepEqual(await f.make(verify).replay(invalid.id), { status: "quarantine" });
        assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 1);
      } finally { f.close(); }
    }
  } finally { rmSync(dir, { recursive: true }); }
});

test("unverified, redacted and ambiguous cross-tenant SNS events quarantine without effects", async () => {
  for (const scenario of ["signature", "redacted", "foreign", "ambiguous"]) {
    const f = fixture();
    try {
      const { id } = f.persist("Complaint", scenario === "redacted" ? { recipients: [] } : {});
      if (scenario === "foreign") f.mainDb.exec("UPDATE jobs SET tenant='foreign' WHERE id='sent'");
      if (scenario === "ambiguous") f.mainDb.exec("INSERT INTO jobs VALUES('other','foreign','c','person@example.invalid','accepted','ses','provider')");
      const verify = scenario === "signature" ? async () => { throw new InvalidSnsMessageError("invalid signature"); } : async () => {};
      assert.deepEqual(await f.make(verify).replay(id), { status: "quarantine" });
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 0);
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 0);
      assert.equal(f.spoolDb.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(id).state, "quarantine");
    } finally { f.close(); }
  }
});

test("temporary verifier failure leaves SNS evidence recoverable", async () => {
  const f = fixture();
  try {
    const { id } = f.persist('Complaint');
    const unavailable = f.make(async () => { throw new Error('certificate unavailable'); });
    assert.deepEqual(await unavailable.replay(id), { status: 'deferred', reason: 'verifier_unavailable' });
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(id).state, 'pending');
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.deepEqual(await f.make().replay(id), { status: 'applied' });
    assert.deepEqual(await unavailable.replay(id), { status: 'deferred', reason: 'verifier_unavailable' });
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(id).state, 'applied');
  } finally { f.close(); }
});

test("SNS replay rejects any verifier return other than the documented undefined success", async () => {
  for (const result of [false, true, null, 0, "ok", { valid: true }]) {
    for (const asynchronous of [false, true]) {
      const f = fixture();
      try {
        const { id } = f.persist("Complaint");
        const verify = asynchronous ? async () => result : () => result;
        assert.deepEqual(await f.make(verify).replay(id), { status: "quarantine" });
        assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 0);
        assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 0);
      } finally { f.close(); }
    }
  }
});

test("main failure rolls back all effects; spool failure recovers via the main marker", async () => {
  const f = fixture();
  try {
    const { id } = f.persist("Complaint");
    f.mainDb.exec("CREATE TRIGGER reject_marker BEFORE INSERT ON intake_replay_applied BEGIN SELECT RAISE(ABORT,'fixture'); END");
    await assert.rejects(f.make().replay(id), /main replay failed/);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 0);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM sns_event_identities").get().n, 0);
    f.mainDb.exec("DROP TRIGGER reject_marker");
    f.spoolDb.exec("CREATE TRIGGER reject_applied BEFORE UPDATE OF state ON intake_spool_intents WHEN NEW.state='applied' BEGIN SELECT RAISE(ABORT,'fixture'); END");
    await assert.rejects(f.make().replay(id), /spool update failed/);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 1);
    f.spoolDb.exec("DROP TRIGGER reject_applied");
    assert.deepEqual(await f.make().replay(id), { status: "already-applied" });
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 1);
  } finally { f.close(); }
});

test("replay rechecks evidence under identity lock after asynchronous signature verification", async () => {
  const f = fixture();
  try {
    const { id } = f.persist("Complaint");
    const lock = (_identity, callback) => {
      f.spoolDb.prepare("UPDATE intake_spool_intents SET tag=? WHERE id=?").run(Buffer.alloc(16), id);
      return callback();
    };
    assert.deepEqual(await f.make(async () => {}, lock).replay(id), { status: "quarantine" });
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 0);
  } finally { f.close(); }
});

test("SNS replay quarantines modified delivery identity or digest before applying effects", async () => {
  for (const column of ["delivery", "digest"]) {
    const f = fixture();
    try {
      const { id } = f.persist("Complaint");
      f.spoolDb.prepare(`UPDATE intake_spool_intents SET ${column}=? WHERE id=?`).run(Buffer.alloc(32, 44), id);
      assert.deepEqual(await f.make().replay(id), { status: "quarantine" });
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 0);
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 0);
    } finally { f.close(); }
  }
});

test("applied spool state without a principal marker is inconsistent and quarantined", async () => {
  const f = fixture();
  try {
    const { id } = f.persist("Complaint");
    f.spoolDb.prepare("UPDATE intake_spool_intents SET state='applied' WHERE id=?").run(id);
    assert.deepEqual(await f.make().replay(id), { status: "quarantine" });
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 0);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 0);
  } finally { f.close(); }
});
