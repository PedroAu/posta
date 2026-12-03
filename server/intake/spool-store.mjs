// Private persistence primitive for Story 0.5. Not connected to HTTP or a worker.
// Callers are trusted composition code, responsible for private filesystem access,
// a cross-process identity lock and an external attestation authority.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createNonceAllocator, frame, openEnvelope, sealEnvelope } from "./envelope.mjs";
import { runIntakeTransaction } from "./transaction-runner.mjs";

function required(value) {
  if (typeof value !== "string" || !value || Buffer.byteLength(value) > 1024) throw new Error("invalid configuration");
  return value;
}

function keyMaterial(value) {
  if (!(value instanceof Uint8Array) || value.byteLength !== 32) throw new Error("key unavailable");
  return Buffer.from(value);
}

function mac(key, fields) {
  return createHmac("sha256", key).update(frame(fields)).digest();
}

function equals(a, b) {
  return a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && timingSafeEqual(a, b);
}

function syncResult(result) {
  if (result && typeof result.then === "function") throw new Error("async dependency not supported");
  return result;
}

/** Creates a private spool primitive on a trusted, already opened SQLite connection.
 * This does not attest filesystem fencing or implement replay: it must not be used
 * for live ingress until the complete Story 0.5 has been independently reviewed.
 */
export function createSpoolStore({ db, installationId, tenantId, generationId, policyVersion, maxRecords, maxPayloadBytes, clock, keyProvider, attestationVerifier, withIdentityLock, transactionRunner, asyncTransactionRunner, withAsyncIdentityLock, schemaMode = "legacy" }) {
  for (const value of [installationId, tenantId, generationId, policyVersion]) required(value);
  if (!db || db.isTransaction !== false || !Number.isSafeInteger(maxRecords) || maxRecords < 1 || !Number.isSafeInteger(maxPayloadBytes) || maxPayloadBytes < 1 || typeof clock?.now !== "function" || typeof keyProvider?.activeWrite !== "function" || typeof keyProvider?.readById !== "function" || typeof attestationVerifier?.verifyWrite !== "function" || typeof withIdentityLock !== "function") throw new Error("invalid configuration");
  if (!["legacy", "managed", "ordered-candidate"].includes(schemaMode)) throw new Error("invalid schema mode");
  if (schemaMode === "legacy") {
  db.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS intake_spool_intents (id TEXT PRIMARY KEY, installation TEXT NOT NULL, tenant TEXT NOT NULL, generation TEXT NOT NULL, kind TEXT NOT NULL, policy TEXT NOT NULL, delivery BLOB NOT NULL UNIQUE, digest BLOB NOT NULL, key_id TEXT NOT NULL, epoch_id TEXT NOT NULL, nonce BLOB NOT NULL, ciphertext BLOB NOT NULL, tag BLOB NOT NULL, created_at TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','applied','quarantine'))); CREATE TABLE IF NOT EXISTS intake_spool_conflicts (delivery BLOB PRIMARY KEY, detected_at TEXT NOT NULL);");
  db.exec("CREATE TABLE IF NOT EXISTS intake_dedup_key_guards (installation TEXT PRIMARY KEY, key_id TEXT NOT NULL, epoch_id TEXT NOT NULL, verifier BLOB NOT NULL CHECK(length(verifier)=32), identity_version INTEGER NOT NULL CHECK(identity_version=2))");
  db.exec("CREATE TABLE IF NOT EXISTS intake_material_guards (installation TEXT NOT NULL, purpose TEXT NOT NULL, key_id TEXT NOT NULL, epoch_id TEXT NOT NULL, verifier BLOB NOT NULL CHECK(length(verifier)=32), PRIMARY KEY(installation,purpose,key_id,epoch_id), UNIQUE(installation,verifier))");
  // Cover the installation-wide historical binding check; this is an
  // optimization only, not evidence that the store is fenced or authentic.
  db.exec("CREATE INDEX IF NOT EXISTS intake_intents_key_history_idx ON intake_spool_intents(installation,key_id,epoch_id)");
  // Legacy state with one key ID assigned to multiple epochs is ambiguous.
  // Never silently select a winner or rewrite existing guards.  An additional
  // unique index serializes the invariant across independent connections.
  try {
    if (db.prepare("SELECT 1 FROM intake_material_guards GROUP BY installation,purpose,key_id HAVING COUNT(*) > 1 LIMIT 1").get()) {
      throw new Error("ambiguous key id state requires migration");
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS intake_material_guard_key_id_uniq ON intake_material_guards(installation,purpose,key_id)");
    const index = db.prepare("PRAGMA index_list(intake_material_guards)").all().find((row) => row.name === "intake_material_guard_key_id_uniq");
    const columns = db.prepare("PRAGMA index_xinfo(intake_material_guard_key_id_uniq)").all().filter((row) => row.key === 1);
    if (!index || index.unique !== 1 || index.partial !== 0 || columns.map((row) => row.name).join(",") !== "installation,purpose,key_id" || columns.some((row) => row.coll !== "BINARY")) throw new Error("key id invariant unavailable");
  } catch (error) {
    if (error.message === "ambiguous key id state requires migration") throw error;
    throw new Error("key id invariant unavailable");
  }
  }
  const allocator = createNonceAllocator(db, transactionRunner, schemaMode === 'ordered-candidate' ? 'managed' : schemaMode);
  const transact = (operation) => runIntakeTransaction(db, transactionRunner, operation);
  let poisoned = false;
  let asyncBusy = false;
  function now() {
    const value = clock.now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error("clock unavailable");
    return value.toISOString();
  }
  function active(purpose, context) {
    let item;
    try { item = syncResult(keyProvider.activeWrite(installationId, purpose)); } catch { throw new Error("key unavailable"); }
    const key = keyMaterial(item?.key);
    required(item?.keyId); required(item?.epochId);
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(item.keyId) || !item.proof) throw new Error("key unavailable");
    // This is a high-entropy key commitment, not an attestation by itself. The
    // independent verifier must bind the exact commitment to its signed proof.
    const commitment = mac(key, ["posta/key-material-commitment/v1", installationId]);
    let attestation;
    try { attestation = syncResult(attestationVerifier.verifyWrite({ installationId, purpose, keyId: item.keyId, epochId: item.epochId, materialCommitment: Buffer.from(commitment), proof: item.proof, operationContext: context })); } catch { throw new Error("attestation unavailable"); }
    if (attestation?.valid !== true || attestation?.materialUnique !== true || !(attestation?.continuity === true || attestation?.epochFresh === true) || !equals(attestation.materialCommitment, commitment)) throw new Error("attestation unavailable");
    return { ...item, key, commitment };
  }
  // Must be called under the caller's SQLite transaction. Verifies the
  // available historical key material against guards, not envelope integrity,
  // external continuity, or fencing of non-cooperating writers.
  function assertHistoricalBindingsInTransaction(transactionDb = db) {
    const rows = transactionDb.prepare("SELECT DISTINCT i.key_id,i.epoch_id,g.verifier FROM intake_spool_intents AS i LEFT JOIN intake_material_guards AS g ON g.installation=i.installation AND g.purpose='payload' AND g.key_id=i.key_id AND g.epoch_id=i.epoch_id WHERE i.installation=?").all(installationId);
    for (const row of rows) {
      if (!row.verifier) throw new Error("legacy payload key state requires migration");
      let key;
      try {
        key = keyMaterial(syncResult(keyProvider.readById(installationId, "payload", row.key_id, row.epoch_id))?.key);
        if (!equals(row.verifier, mac(key, ["posta/key-material-commitment/v1", installationId]))) throw new Error("historical key integrity unavailable");
      } catch { throw new Error("historical key integrity unavailable"); }
      finally { key?.fill(0); }
    }
  }
  function assertActiveBindingsInTransaction(dedup, payload, transactionDb = db) {
    for (const [purpose, item] of [["dedup", dedup], ["payload", payload]]) {
      const guard = transactionDb.prepare("SELECT epoch_id,verifier FROM intake_material_guards WHERE installation=? AND purpose=? AND key_id=?").get(installationId, purpose, item.keyId);
      if (!guard || guard.epoch_id !== item.epochId || !equals(guard.verifier, item.commitment)) throw new Error("key material binding unavailable");
    }
    assertDedupKeyInTransaction(dedup, transactionDb);
  }
  function bindMaterialKeys(dedup, payload, transactionDb = db) {
    if (equals(dedup.key, payload.key)) throw new Error("key separation required");
      assertDedupKeyInTransaction(dedup, transactionDb);
      assertHistoricalBindingsInTransaction(transactionDb);
      const find = transactionDb.prepare("SELECT purpose,key_id,epoch_id,verifier FROM intake_material_guards WHERE installation=? AND purpose=? AND key_id=?");
      const collision = transactionDb.prepare("SELECT purpose,key_id,epoch_id FROM intake_material_guards WHERE installation=? AND verifier=?");
      const insert = transactionDb.prepare("INSERT INTO intake_material_guards(installation,purpose,key_id,epoch_id,verifier) VALUES(?,?,?,?,?)");
      for (const [purpose, item] of [["dedup", dedup], ["payload", payload]]) {
        const existing = find.get(installationId, purpose, item.keyId);
        if (existing) {
          if (existing.epoch_id !== item.epochId) throw new Error("key id epoch reuse forbidden");
          if (!equals(existing.verifier, item.commitment)) throw new Error(purpose === "dedup" ? "dedup rotation requires migration" : "key material continuity unavailable");
          continue;
        }
        const claimed = collision.get(installationId, item.commitment);
        if (claimed) throw new Error(purpose === "dedup" ? "dedup rotation requires migration" : "key material reuse forbidden");
        insert.run(installationId, purpose, item.keyId, item.epochId, item.commitment);
      }
  }
  function assertMaterialKeys(dedup, payload) {
    if (equals(dedup.key, payload.key)) throw new Error("key separation required");
    try {
      transact(() => bindMaterialKeys(dedup, payload));
    } catch (error) {
      if (["dedup rotation requires migration", "legacy dedup state requires migration", "key material continuity unavailable", "key material reuse forbidden", "key id epoch reuse forbidden", "legacy payload key state requires migration", "historical key integrity unavailable"].includes(error.message)) throw error;
      poisoned = true;
      throw new Error("key material binding unavailable");
    }
  }
  function assertReadMaterial(installation, keyId, epochId, key) {
    const guard = db.prepare("SELECT verifier FROM intake_material_guards WHERE installation=? AND purpose='payload' AND key_id=? AND epoch_id=?").get(installation, keyId, epochId);
    const commitment = mac(key, ["posta/key-material-commitment/v1", installation]);
    if (!guard || !equals(guard.verifier, commitment)) throw new Error("key unavailable");
  }
  function locked(identity, action) {
    let calls = 0;
    let active = true;
    try {
      const value = syncResult(withIdentityLock(identity, () => {
        if (!active || ++calls !== 1) { poisoned = true; throw new Error("identity lock unavailable"); }
        return action();
      }));
      if (calls !== 1) { poisoned = true; throw new Error("identity lock unavailable"); }
      return value;
    } finally {
      active = false;
    }
  }
  // A dedup key may not change until a separately reviewed dual-read migration
  // exists. Keep an installation-scoped verifier so restarts and simultaneous
  // writers cannot silently start a second identity space.
  function assertDedupKeyInTransaction(item, transactionDb = db) {
    const verifier = mac(item.key, ["posta/dedup-key-verifier/v1", installationId]);
    const guard = transactionDb.prepare("SELECT key_id,epoch_id,verifier,identity_version FROM intake_dedup_key_guards WHERE installation=?").get(installationId);
    if (!guard) {
      // A spool created before this guard cannot prove its key or identity format.
      if (transactionDb.prepare("SELECT 1 FROM intake_spool_intents WHERE installation=? LIMIT 1").get(installationId) || transactionDb.prepare("SELECT 1 FROM intake_spool_conflicts LIMIT 1").get()) throw new Error("legacy dedup state requires migration");
      transactionDb.prepare("INSERT INTO intake_dedup_key_guards VALUES(?,?,?,?,2)").run(installationId, item.keyId, item.epochId, verifier);
    } else if (guard.key_id !== item.keyId || guard.epoch_id !== item.epochId || guard.identity_version !== 2 || !equals(guard.verifier, verifier)) {
      throw new Error("dedup rotation requires migration");
    }
  }
  function quarantine(delivery, timestamp) {
    try {
      transact(() => {
      db.prepare("INSERT OR IGNORE INTO intake_spool_conflicts(delivery,detected_at) VALUES (?,?)").run(delivery, timestamp);
      db.prepare("UPDATE intake_spool_intents SET state='quarantine' WHERE delivery=?").run(delivery);
      });
    } catch { poisoned = true; throw new Error("spool write failed"); }
  }
  function persist({ kind, deliveryFields, verifiedDigest, plaintext }) {
    if (schemaMode === 'ordered-candidate') throw new Error('async spool unavailable');
    if (poisoned || asyncBusy) throw new Error("spool requires reconciliation");
    // The primitive never owns a transaction opened by its caller.  Failing
    // before key binding also avoids modifying any independent transaction.
    if (db.isTransaction !== false) throw new Error("spool transaction unavailable");
    required(kind);
    if (!['sns', 'unsubscribe'].includes(kind)) throw new Error("invalid intent");
    if (!Array.isArray(deliveryFields) || !deliveryFields.length || !deliveryFields.every((x) => typeof x === "string" && x.length) || !(verifiedDigest instanceof Uint8Array) || verifiedDigest.length !== 32 || !(plaintext instanceof Uint8Array) || plaintext.byteLength > maxPayloadBytes) throw new Error("invalid intent");
    if (deliveryFields.length !== (kind === "sns" ? 2 : 1)) throw new Error("invalid intent");
    const timestamp = now();
    // Attest both keys before reserving any nonce or modifying the spool.
    const dedup = active("dedup", "persist");
    const payloadKey = active("payload", "persist");
    assertMaterialKeys(dedup, payloadKey);
    // SNS identity is installation/topic/message across subtypes and tenants;
    // a conflicting tenant must quarantine it. Unsubscribe identities belong
    // to the tenant and token; different kinds never share a namespace.
    const identityScope = kind === "sns"
      ? ["posta/sns-delivery/v2", installationId, ...deliveryFields]
      : ["posta/tenant-delivery/v2", installationId, tenantId, kind, ...deliveryFields];
    const delivery = mac(dedup.key, identityScope);
    const digest = mac(dedup.key, ["posta/verified-digest/v2", installationId, Buffer.from(verifiedDigest).toString("hex")]);
    return locked(delivery.toString("hex"), () => {
      // Recheck under the identity lock before even confirming a duplicate.
      try {
        transact(() => {
        assertHistoricalBindingsInTransaction();
        assertActiveBindingsInTransaction(dedup, payloadKey);
        });
      } catch {
        poisoned = true;
        throw new Error("spool requires reconciliation");
      }
      const previous = db.prepare("SELECT id,tenant,digest,state FROM intake_spool_intents WHERE delivery=?").get(delivery);
      const conflict = db.prepare("SELECT 1 FROM intake_spool_conflicts WHERE delivery=?").get(delivery);
      if (conflict) throw new Error("identity quarantined");
      if (previous) {
        // Replay may quarantine an otherwise authentic envelope without creating
        // a conflict row. Never acknowledge that blocked identity as a normal
        // duplicate; unknown state also fails closed. The caller's identity lock
        // must serialize this check with replay and its quarantine transition.
        if (previous.state !== "pending" && previous.state !== "applied") throw new Error("identity quarantined");
        if (previous.tenant === tenantId && equals(previous.digest, digest)) {
          try { read(previous.id); } catch { quarantine(delivery, timestamp); throw new Error("identity quarantined"); }
          return { status: "duplicate", id: previous.id };
        }
        quarantine(delivery, timestamp);
        return { status: "conflict" };
      }
      let nonce;
      try {
        nonce = allocator.reserve({ installationId, purpose: "payload", epochId: payloadKey.epochId });
      } catch {
        poisoned = true;
        throw new Error("nonce reservation requires reconciliation");
      }
      const id = randomUUID();
      const meta = { installationId, tenantId, generationId, intentId: id, kind, keyId: payloadKey.keyId, policyVersion };
      const envelope = sealEnvelope({ meta, plaintext, key: payloadKey.key, nonce });
      try {
        transact(() => {
        // Recheck after nonce reservation and hold SQLite's write exclusion
        // until insert commit; a consumed nonce is never rolled back or reused.
        assertHistoricalBindingsInTransaction();
        assertActiveBindingsInTransaction(dedup, payloadKey);
        const count = db.prepare("SELECT COUNT(*) AS count FROM intake_spool_intents").get().count;
        if (count >= maxRecords) throw new Error("capacity exhausted");
        db.prepare("INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(id, installationId, tenantId, generationId, kind, policyVersion, delivery, digest, payloadKey.keyId, payloadKey.epochId, nonce, envelope.ciphertext, envelope.tag, timestamp, "pending");
        });
      } catch { poisoned = true; throw new Error("spool write failed"); }
      return { status: "persisted", id };
    });
  }
  // Internal async path for a trusted coordinator. Each SQLite transaction is
  // delegated separately and awaited: in particular nonce confirmation must
  // complete before any encryption occurs. The executor and lock are private
  // composition dependencies, not supplied by an HTTP request. A returned
  // status is NOT an HTTP receipt or proof of external authority/fencing.
  async function persistAsync({ kind, deliveryFields, verifiedDigest, plaintext }) {
    if (poisoned || asyncBusy || db.isTransaction !== false) throw new Error("spool requires reconciliation");
    if (typeof asyncTransactionRunner !== "function" || typeof withAsyncIdentityLock !== "function") throw new Error("async spool unavailable");
    required(kind);
    if (!['sns', 'unsubscribe'].includes(kind) || !Array.isArray(deliveryFields) || deliveryFields.length !== (kind === "sns" ? 2 : 1) || !deliveryFields.every((x) => typeof x === "string" && x.length) || !(verifiedDigest instanceof Uint8Array) || verifiedDigest.length !== 32 || !(plaintext instanceof Uint8Array) || plaintext.byteLength > maxPayloadBytes) throw new Error("invalid intent");
    // Do not retain mutable HTTP buffers or arrays across asynchronous work.
    const fields = [...deliveryFields];
    const inputDigest = Buffer.from(verifiedDigest);
    const inputPlaintext = Buffer.from(plaintext);
    const timestamp = now();
    const dedup = active("dedup", "persist");
    const payloadKey = active("payload", "persist");
    asyncBusy = true;
    let open = true;
    // markUncertain may be called while an external confirmation or lock is
    // pending. The in-flight request must observe it before every later effect
    // and before reporting a result, not merely on entry to persistAsync.
    const assertLive = () => {
      if (!open || poisoned) throw new Error("spool requires reconciliation");
    };
    const run = async (phase, action, assertHeld = () => {}) => {
      assertLive();
      if (db.isTransaction !== false) throw new Error("async spool unavailable");
      let calls = 0;
      let accepting = true;
      let transactionValue;
      try {
        assertHeld();
        assertLive();
        const outcome = await asyncTransactionRunner({ db, phase }, (transactionDb) => {
          assertLive();
          if (!accepting || ++calls !== 1 || db.isTransaction !== true || !transactionDb || transactionDb.isTransaction !== true || typeof transactionDb.prepare !== "function") throw new Error("async transaction unavailable");
          assertHeld();
          assertLive();
          transactionValue = action(transactionDb);
          if (transactionValue && typeof transactionValue.then === "function") throw new Error("async transaction unavailable");
          assertHeld();
          assertLive();
          return transactionValue;
        });
        accepting = false;
        assertLive();
        assertHeld();
        assertLive();
        if (calls !== 1 || db.isTransaction !== false || !outcome || outcome.confirmed !== true || outcome.value !== transactionValue) throw new Error("async transaction unavailable");
        assertLive();
        return transactionValue;
      } catch {
        poisoned = true;
        throw new Error("spool requires reconciliation");
      } finally { accepting = false; }
    };
    try {
      await run("binding", (transactionDb) => bindMaterialKeys(dedup, payloadKey, transactionDb));
      assertLive();
      const identityScope = kind === "sns" ? ["posta/sns-delivery/v2", installationId, ...fields] : ["posta/tenant-delivery/v2", installationId, tenantId, kind, ...fields];
      const delivery = mac(dedup.key, identityScope);
      const digest = mac(dedup.key, ["posta/verified-digest/v2", installationId, inputDigest.toString("hex")]);
      let lockCalls = 0;
      let acceptingLock = true;
      let completedLock = false;
      let expectedLockResult;
      const lockWork = [];
      try {
        const execute = async (capability) => {
          assertLive();
          if (!acceptingLock || ++lockCalls !== 1 || typeof capability?.assertHeld !== "function") throw new Error("identity lock unavailable");
          const assertHeld = () => {
            assertLive();
            if (!acceptingLock || capability.assertHeld() !== true) throw new Error("identity lock unavailable");
            assertLive();
          };
          assertHeld();
          await run("binding-check", (transactionDb) => { assertHistoricalBindingsInTransaction(transactionDb); assertActiveBindingsInTransaction(dedup, payloadKey, transactionDb); }, assertHeld);
          assertHeld();
          const previous = db.prepare("SELECT id,tenant,digest,state FROM intake_spool_intents WHERE delivery=?").get(delivery);
          const conflict = db.prepare("SELECT 1 FROM intake_spool_conflicts WHERE delivery=?").get(delivery);
          if (conflict || (previous && previous.state !== "pending" && previous.state !== "applied")) throw new Error("identity quarantined");
          if (previous) {
            if (previous.tenant === tenantId && equals(previous.digest, digest)) {
              try { read(previous.id); }
              catch {
                await run("quarantine", (transactionDb) => { transactionDb.prepare("INSERT OR IGNORE INTO intake_spool_conflicts(delivery,detected_at) VALUES (?,?)").run(delivery, timestamp); transactionDb.prepare("UPDATE intake_spool_intents SET state='quarantine' WHERE delivery=?").run(delivery); }, assertHeld);
                throw new Error("identity quarantined");
              }
              assertHeld();
              completedLock = true;
              return (expectedLockResult = { status: "duplicate", id: previous.id });
            }
            await run("conflict", (transactionDb) => { transactionDb.prepare("INSERT OR IGNORE INTO intake_spool_conflicts(delivery,detected_at) VALUES (?,?)").run(delivery, timestamp); transactionDb.prepare("UPDATE intake_spool_intents SET state='quarantine' WHERE delivery=?").run(delivery); }, assertHeld);
            completedLock = true;
            return (expectedLockResult = { status: "conflict" });
          }
          // The executor must confirm the nonce reservation externally before
          // resolving. A failed/uncertain reservation never reaches encryption.
          const nonce = await run("nonce", (transactionDb) => allocator.reserveInTransaction({ installationId, purpose: "payload", epochId: payloadKey.epochId }, transactionDb), assertHeld);
          assertHeld();
          const id = randomUUID();
          const meta = { installationId, tenantId, generationId, intentId: id, kind, keyId: payloadKey.keyId, policyVersion };
          const envelope = sealEnvelope({ meta, plaintext: inputPlaintext, key: payloadKey.key, nonce });
          await run("intent", (transactionDb) => {
            assertHistoricalBindingsInTransaction(transactionDb);
            assertActiveBindingsInTransaction(dedup, payloadKey, transactionDb);
            if (transactionDb.prepare("SELECT COUNT(*) AS count FROM intake_spool_intents").get().count >= maxRecords) throw new Error("capacity exhausted");
            transactionDb.prepare("INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(id, installationId, tenantId, generationId, kind, policyVersion, delivery, digest, payloadKey.keyId, payloadKey.epochId, nonce, envelope.ciphertext, envelope.tag, timestamp, "pending");
            if (schemaMode === 'ordered-candidate') {
              const last=transactionDb.prepare("SELECT COALESCE(MAX(sequence),0) AS last FROM intake_candidate_receipt_order").get().last;
              if (!Number.isSafeInteger(last) || last<0 || last>=Number.MAX_SAFE_INTEGER) throw new Error('sequence unavailable');
              transactionDb.prepare("INSERT INTO intake_candidate_receipt_order(sequence,intent_id) VALUES(?,?)").run(last+1,id);
            }
          }, assertHeld);
          assertHeld();
          completedLock = true;
          return (expectedLockResult = { status: "persisted", id });
        };
        const value = await withAsyncIdentityLock(delivery.toString("hex"), (capability) => {
          const pending = execute(capability);
          lockWork.push(pending);
          // An invalid lock implementation may ignore the returned promise.
          // Consume its rejection while `open`/`acceptingLock` prevent later
          // callbacks from mutating after the outer operation has failed.
          pending.catch(() => {});
          return pending;
        });
        assertLive();
        if (lockCalls !== 1 || !completedLock || value !== expectedLockResult) throw new Error("identity lock unavailable");
        assertLive();
        return value;
      } catch (error) {
        // A lock or executor may fail after committing an intermediate step.
        // Do not permit another write until the trusted coordinator reconciles.
        poisoned = true;
        throw error;
      } finally {
        acceptingLock = false;
        // Do not release the connection or erase key material while a broken
        // lock has left callback work running in the background.
        await Promise.allSettled(lockWork);
      }
    } finally {
      open = false;
      asyncBusy = false;
      inputPlaintext.fill(0);
      dedup.key.fill(0);
      payloadKey.key.fill(0);
    }
  }
  function read(id) {
    required(id);
    const row = db.prepare("SELECT * FROM intake_spool_intents WHERE id=? AND installation=? AND tenant=?").get(id, installationId, tenantId);
    if (!row) throw new Error("intent unavailable");
    let key;
    try { key = keyMaterial(syncResult(keyProvider.readById(installationId, "payload", row.key_id, row.epoch_id))?.key); } catch { throw new Error("key unavailable"); }
    try {
      assertReadMaterial(installationId, row.key_id, row.epoch_id, key);
      const meta = { installationId, tenantId, generationId: row.generation, intentId: row.id, kind: row.kind, keyId: row.key_id, policyVersion: row.policy };
      return openEnvelope({ meta, ciphertext: row.ciphertext, tag: row.tag, nonce: row.nonce, key });
    } finally { key.fill(0); }
  }
  // Recompute the protected SNS delivery identity and digest from the exact
  // authenticated evidence before replay. This verifies only the present row;
  // it does not attest state, completeness, authority, or filesystem fencing.
  function verifySnsBinding(id, topicArn, messageId, verifiedDigest) {
    if (poisoned || ![id, topicArn, messageId].every((item) => typeof item === "string" && item.length > 0 && Buffer.byteLength(item) <= 1024) || !(verifiedDigest instanceof Uint8Array) || verifiedDigest.length !== 32) throw new Error("identity unavailable");
    const row = db.prepare("SELECT kind,delivery,digest FROM intake_spool_intents WHERE id=? AND installation=? AND tenant=?").get(id, installationId, tenantId);
    const guard = db.prepare("SELECT key_id,epoch_id,verifier,identity_version FROM intake_dedup_key_guards WHERE installation=?").get(installationId);
    if (!row || row.kind !== "sns" || !guard || guard.identity_version !== 2) throw new Error("identity unavailable");
    let key;
    try { key = keyMaterial(syncResult(keyProvider.readById(installationId, "dedup", guard.key_id, guard.epoch_id))?.key); } catch { throw new Error("key unavailable"); }
    try {
      if (!equals(guard.verifier, mac(key, ["posta/dedup-key-verifier/v1", installationId]))) throw new Error("key unavailable");
      const identity = mac(key, ["posta/sns-delivery/v2", installationId, topicArn, messageId]);
      const digest = mac(key, ["posta/verified-digest/v2", installationId, Buffer.from(verifiedDigest).toString("hex")]);
      if (!equals(row.delivery, identity) || !equals(row.digest, digest)) throw new Error("identity unavailable");
      return true;
    } finally { key.fill(0); }
  }
  function status() {
    // This partial primitive has no durable, independently fenced recovery
    // checkpoint. A failed commit can leave no on-disk evidence, so scanning
    // persisted rows cannot establish that another process or a prior process
    // had no uncertain operation. Never grant a clean/cutover signal here.
    return { clean: false };
  }
  // Authenticates only envelopes still present in one SQLite snapshot. It does
  // not authenticate ledger state/delivery/digest, prove missing rows, source
  // coverage or filesystem fencing, and never authorizes an ACK or cutover.
  function inspectPresentEnvelopes({ assertFence = () => {} } = {}) {
    if (poisoned || db.isTransaction !== false) return { presentEnvelopesAuthenticated: false, clean: false };
    let started = false;
    try {
      if (typeof assertFence !== "function") throw new Error("fencing unavailable");
      syncResult(assertFence());
      db.exec("BEGIN IMMEDIATE");
      started = true;
      const rows = db.prepare("SELECT * FROM intake_spool_intents").all();
      for (const row of rows) {
        syncResult(assertFence());
        const item = syncResult(keyProvider.readById(row.installation, "payload", row.key_id, row.epoch_id));
        const key = keyMaterial(item?.key);
        try {
          assertReadMaterial(row.installation, row.key_id, row.epoch_id, key);
          const meta = { installationId: row.installation, tenantId: row.tenant, generationId: row.generation, intentId: row.id, kind: row.kind, keyId: row.key_id, policyVersion: row.policy };
          openEnvelope({ meta, ciphertext: row.ciphertext, tag: row.tag, nonce: row.nonce, key });
        } finally { key.fill(0); }
      }
      // These checks only detect the failures exercised by the caller. They
      // cannot establish an irrevocable fence over the SQLite commit itself.
      syncResult(assertFence());
      db.exec("COMMIT");
      started = false;
      return { presentEnvelopesAuthenticated: true, clean: false };
    } catch {
      if (started) { try { db.exec("ROLLBACK"); } catch {} }
      return { presentEnvelopesAuthenticated: false, clean: false };
    }
  }
  // A failed quarantine write leaves on-disk state uncertain. This instance
  // must not report clean or accept more writes until explicit reconciliation.
  function markUncertain() { poisoned = true; }
  return Object.freeze({ persist, persistAsync, read, verifySnsBinding, status, inspectPresentEnvelopes, markUncertain });
}
