// Test fixture only. It supplies process-local fake locks and fake authority;
// it is not a receiver, a filesystem security boundary or an operational root.
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createNonceAllocator } from "../../server/intake/envelope.mjs";
import { createBarrieredIntake, createRecoveryBarrier } from "../../server/intake/recovery-barrier.mjs";
import { createUnsubscribeReplay } from "../../server/intake/replay.mjs";
import { createSpoolStore } from "../../server/intake/spool-store.mjs";

// Every input is a bounded synthetic selector. There is intentionally no path,
// callback, database, secret, authority, SQL or arbitrary payload input.
export function createSyntheticIntakeFacade(...args) {
  if (args.length !== 0) throw new Error("invalid fixture configuration");
  const directory = mkdtempSync(join(tmpdir(), "posta-facade-fixture-"));
  chmodSync(directory, 0o700);
  let spoolDb;
  let mainDb;
  let closed = false;
  let globalHeld = false;
  let identityHeld = false;
  const payloadKey = randomBytes(32);
  const dedupKey = randomBytes(32);
  const installationId = randomUUID();
  const tenantId = randomUUID();
  const storeId = randomUUID();
  const generationId = randomUUID();
  const policyVersion = "fixture-policy";
  const clock = { now: () => new Date("2026-11-05T12:00:00Z") };
  const withIdentityLock = (_identity, operation) => {
    if (!globalHeld || identityHeld || closed) throw new Error("fixture lock unavailable");
    identityHeld = true;
    try { return operation(); } finally { identityHeld = false; }
  };
  const withGlobalLock = (operation) => {
    if (globalHeld || closed) throw new Error("fixture lock unavailable");
    globalHeld = true;
    try { return operation(); } finally { globalHeld = false; }
  };
  let api;
  try {
    const spoolPath = join(directory, "spool.sqlite");
    const mainPath = join(directory, "main.sqlite");
    writeFileSync(spoolPath, "", { mode: 0o600, flag: "wx" });
    writeFileSync(mainPath, "", { mode: 0o600, flag: "wx" });
    spoolDb = new DatabaseSync(spoolPath);
    mainDb = new DatabaseSync(mainPath);
    createNonceAllocator(spoolDb).initialize({ installationId, purpose: "payload", epochId: "fixture-epoch", prefix: randomBytes(4) });
    mainDb.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,email TEXT,status TEXT); CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER); CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,PRIMARY KEY(tenant,email)); CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,current INTEGER,PRIMARY KEY(tenant,contact,epoch_id,purpose_id)); CREATE TABLE intake_replay_effects(installation TEXT,tenant TEXT,epoch_id TEXT,purpose_id TEXT,PRIMARY KEY(installation,tenant,epoch_id,purpose_id)); CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT,PRIMARY KEY(installation,intent_id));");
    mainDb.prepare("INSERT INTO jobs VALUES(?,?,?,?,?)").run("fixture-job", tenantId, "fixture-contact", "fixture@example.invalid", "queued");
    mainDb.prepare("INSERT INTO contacts VALUES(?,?,?,?,?)").run("fixture-contact", tenantId, "fixture@example.invalid", "subscribed", 1);
    mainDb.prepare("INSERT INTO intake_subscription_epochs VALUES(?,?,?,?,?)").run(tenantId, "fixture-contact", "fixture-subscription", "fixture-purpose", 1);
    mainDb.exec("CREATE TABLE intake_job_consent(job TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,created TEXT); CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT)");
    mainDb.prepare("INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)").run("fixture-job", tenantId, "fixture-contact", "fixture-subscription", "fixture-purpose", "fixture");
    const keys = {
      activeWrite(_id, purpose) { return { key: purpose === "payload" ? payloadKey : dedupKey, keyId: `fixture-${purpose}`, epochId: "fixture-epoch", proof: "fixture" }; },
      readById(_id, purpose) { return { key: purpose === "payload" ? payloadKey : dedupKey }; },
    };
    const store = createSpoolStore({ db: spoolDb, installationId, tenantId, generationId, policyVersion, maxRecords: 16, maxPayloadBytes: 2048, clock, keyProvider: keys, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock });
    const barrier = createRecoveryBarrier({ db: spoolDb, installationId, storeId, storeGeneration: generationId, policyVersion, clock, withGlobalLock, fencingVerifier: { verify: () => ({ valid: globalHeld, lockHeld: globalHeld, fenceGeneration: "fixture-fence" }) } });
    const replayer = createUnsubscribeReplay({ spoolDb, mainDb, spoolStore: store, installationId, tenantId, policyVersion, policy: { allowCurrent: true, allowHistorical: false }, clock, withIdentityLock });
    api = createBarrieredIntake({ barrier, spoolStore: store, replayer, proof: "fixture-only" });
  } catch (error) {
    try { spoolDb?.close(); } finally { try { mainDb?.close(); } finally { payloadKey.fill(0); dedupKey.fill(0); rmSync(directory, { recursive: true, force: true }); } }
    throw error;
  }
  function requireOpen() { if (closed) throw new Error("fixture closed"); }
  return Object.freeze({
    persist(...values) {
      requireOpen();
      if (values.length !== 2 || !Number.isSafeInteger(values[0]) || values[0] < 1 || values[0] > 32 || !["known", "missing"].includes(values[1])) throw new Error("invalid synthetic intent");
      const [selector, referenceKind] = values;
      const reference = { version: 2, installationId, tenantId, jobId: referenceKind === "known" ? "fixture-job" : "missing-job", contactId: "fixture-contact", email: "fixture@example.invalid", subscriptionEpochId: "fixture-subscription", purposeId: "fixture-purpose", consentSnapshot: [{ epochId: "fixture-subscription", purposeId: "fixture-purpose", active: true }] };
      const plaintext = Buffer.from(JSON.stringify(reference));
      const verifiedDigest = createHash("sha256").update(plaintext).digest();
      return api.persist({ kind: "unsubscribe", deliveryFields: [`fixture-token-${selector}`], verifiedDigest, plaintext });
    },
    replay(...values) {
      requireOpen();
      if (values.length !== 1 || typeof values[0] !== "string" || !/^[0-9a-f-]{36}$/.test(values[0])) throw new Error("invalid synthetic intent");
      return api.replay(values[0]);
    },
    inspect(...values) {
      requireOpen();
      if (values.length !== 0) throw new Error("invalid fixture operation");
      return api.inspectPresentEnvelopes();
    },
    close(...values) {
      if (values.length !== 0) throw new Error("invalid fixture operation");
      if (closed) return;
      closed = true;
      try { spoolDb.close(); } finally { try { mainDb.close(); } finally { payloadKey.fill(0); dedupKey.fill(0); rmSync(directory, { recursive: true, force: true }); } }
    },
  });
}
