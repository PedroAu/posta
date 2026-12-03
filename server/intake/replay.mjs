import { publishedJobsSource } from "../published-job-visibility.mjs";
// Internal Story 0.5 replay primitive. Not wired to HTTP, workers or a real key provider.
// The caller is trusted composition code and must attest the two database identities,
// the cross-process identity lock and the historical subscription-epoch schema.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { runIntakeTransaction } from "./transaction-runner.mjs";
import { createAsyncReplayControl } from "./async-replay-control.mjs";
import { planUnsubscribeScope } from "./unsubscribe-scope-plan.mjs";
import { recordCandidateSuppressionCause } from "./suppression-provenance-candidate.mjs";
import { ensureReplaySuppression } from "./ensure-suppression.mjs";

const text = (value) => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 1024;
const sha = (bytes) => createHash("sha256").update(bytes).digest();
function epochText(type, bytes) {
  if (type !== 'text' || !(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > 128 || bytes.includes(0)) throw new Error('epoch unavailable');
  const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!Buffer.from(value, 'utf8').equals(Buffer.from(bytes))) throw new Error('epoch unavailable');
  return value;
}

function parseReference(bytes, installationId, tenantId) {
  let value;
  try {
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    value = JSON.parse(source);
    // Strict canonical encoding rejects duplicate keys, whitespace and alternative encodings.
    if (JSON.stringify(value) !== source) return null;
  } catch { return null; }
  const keys = ["version", "installationId", "tenantId", "jobId", "contactId", "email", "subscriptionEpochId", "purposeId"];
  if (!value || Array.isArray(value) || typeof value !== "object" || ![1, 2].includes(value.version)) return null;
  const expected = value.version === 2 ? [...keys, "consentSnapshot"] : keys;
  if (Object.keys(value).length !== expected.length || expected.some((key) => !Object.hasOwn(value, key)) || value.installationId !== installationId || value.tenantId !== tenantId || keys.slice(3).some((key) => !text(value[key]))) return null;
  if (value.version === 2) {
    try {
      planUnsubscribeScope(value.consentSnapshot, value.consentSnapshot);
      if (!value.consentSnapshot.some(row => row.epochId === value.subscriptionEpochId && row.purposeId === value.purposeId)) return null;
    } catch { return null; }
  }
  return value;
}

/** Trusted internal composition only. No adapter receives a DB, SQL or transaction callback.
 * The main DB must already have the reviewed epoch, effect and marker schemas; this
 * primitive neither creates nor migrates operational tables. No live ingress is enabled.
 */
export function createUnsubscribeReplay({ spoolDb, mainDb, spoolStore, installationId, tenantId, policyVersion, policy, clock, withIdentityLock, transactionRunner, mainTransactionRunner, spoolTransactionRunner, withAsyncIdentityLock, candidateProvenance = false }) {
  if (typeof candidateProvenance !== 'boolean' || (candidateProvenance && process.env.NODE_ENV === 'production')) throw new Error('invalid replay configuration');
  if (!spoolDb || !mainDb || spoolDb === mainDb || spoolDb.isTransaction !== false || mainDb.isTransaction !== false || !text(installationId) || !text(tenantId) || !text(policyVersion) || typeof spoolStore?.read !== "function" || typeof policy?.allowCurrent !== "boolean" || typeof policy?.allowHistorical !== "boolean" || typeof clock?.now !== "function" || typeof withIdentityLock !== "function") throw new Error("invalid replay configuration");
  try {
    const spoolFiles = spoolDb.prepare("PRAGMA database_list").all();
    const mainFiles = mainDb.prepare("PRAGMA database_list").all();
    if (spoolFiles.some((row) => !["main", "temp"].includes(row.name)) || mainFiles.some((row) => !["main", "temp"].includes(row.name))) throw new Error("attached database");
    const spoolPath = spoolFiles.find((row) => row.name === "main")?.file;
    const mainPath = mainFiles.find((row) => row.name === "main")?.file;
    if (!spoolPath || !mainPath) throw new Error("unprovable database identity");
    {
      const a = statSync(spoolPath);
      const b = statSync(mainPath);
      if (a.dev === b.dev && a.ino === b.ino) throw new Error("shared database");
    }
  } catch { throw new Error("invalid replay configuration"); }
  const policySnapshot = Object.freeze({ allowCurrent: policy.allowCurrent, allowHistorical: policy.allowHistorical });
  const query = (id) => spoolDb.prepare("SELECT id,installation,tenant,kind,policy,delivery,state FROM intake_spool_intents WHERE id=? AND installation=? AND tenant=?").get(id, installationId, tenantId);
  function applyMain(tx, intentId, ref, digest, timestamp) {
        const previous = tx.prepare("SELECT payload_digest FROM intake_replay_applied WHERE installation=? AND intent_id=?").get(installationId, intentId);
        if (previous && !Buffer.from(previous.payload_digest).equals(digest)) return "quarantine";
        if (!previous) {
          // Version 1 has no receipt-time consent snapshot. It cannot tell a
          // grant that preceded the request from one that followed it. Preserve
          // the intent for reconciliation instead of revoking by guesswork.
          if (ref.version !== 2) return "quarantine";
          const historical = tx.prepare(`SELECT j.id AS job_id,typeof(j.contact) AS contact_type,CAST(j.contact AS BLOB) AS contact_bytes,typeof(j.email) AS email_type,CAST(j.email AS BLOB) AS email_bytes,e.epoch_id,e.purpose_id,e.current FROM ${publishedJobsSource(tx)} j JOIN intake_job_consent b ON b.job=j.id AND b.tenant=j.tenant AND b.contact=j.contact JOIN intake_subscription_epochs e ON e.tenant=b.tenant AND e.contact=b.contact AND e.epoch_id=b.epoch_id AND e.purpose_id=b.purpose_id WHERE e.epoch_id=? AND e.purpose_id=? AND j.id=? AND j.tenant=?`).get(ref.subscriptionEpochId, ref.purposeId, ref.jobId, tenantId);
          const expectedEmail = Buffer.from(ref.email, 'utf8');
          const expectedContact = Buffer.from(ref.contactId, 'utf8');
          if (expectedContact.toString('utf8') !== ref.contactId || ref.contactId.includes('\0') || expectedEmail.toString('utf8') !== ref.email || ref.email.includes('\0') || !historical || historical.contact_type !== 'text' || !(historical.contact_bytes instanceof Uint8Array) || !Buffer.from(historical.contact_bytes).equals(expectedContact) || historical.email_type !== 'text' || !(historical.email_bytes instanceof Uint8Array) || !Buffer.from(historical.email_bytes).equals(expectedEmail)) return "quarantine";
          if (historical.current !== 0 && historical.current !== 1) return "quarantine";
          if (!(historical.current === 1 ? policySnapshot.allowCurrent : policySnapshot.allowHistorical)) return "quarantine";
          // The persisted epoch protects the contact's identity against deletion
          // and replacement. A changed address cannot establish who controls an
          // old address and therefore requires manual reconciliation.
          const person = tx.prepare("SELECT typeof(email) AS email_type,CAST(email AS BLOB) AS email_bytes FROM contacts WHERE tenant=? AND id=?").get(tenantId, ref.contactId);
          if (!person || person.email_type !== 'text' || !(person.email_bytes instanceof Uint8Array) || !Buffer.from(person.email_bytes).equals(expectedEmail)) return "quarantine";
          const owners = tx.prepare("SELECT id FROM contacts WHERE tenant=? AND email=? COLLATE NOCASE LIMIT 2").all(tenantId, ref.email);
          if (owners.length !== 1 || owners[0].id !== ref.contactId) return "quarantine";
          const rawHistory = tx.prepare("SELECT typeof(epoch_id) AS epoch_type,CAST(epoch_id AS BLOB) AS epoch_bytes,typeof(purpose_id) AS purpose_type,CAST(purpose_id AS BLOB) AS purpose_bytes,current FROM intake_subscription_epochs WHERE tenant=? AND contact=? LIMIT 129").all(tenantId, ref.contactId);
          if (rawHistory.length > 128) return "quarantine";
          let history;
          try { history = rawHistory.map(row => ({ epoch_id: epochText(row.epoch_type, row.epoch_bytes), purpose_id: epochText(row.purpose_type, row.purpose_bytes), current: row.current })); }
          catch { return "quarantine"; }
          const activeEpochs = history.filter(row => row.current === 1);
          if (ref.version === 2) {
            if (history.some(row => row.current !== 0 && row.current !== 1)) return "quarantine";
            let plan;
            try { plan = planUnsubscribeScope(ref.consentSnapshot, history.map(row => ({ epochId: row.epoch_id, purposeId: row.purpose_id, active: row.current === 1 }))); }
            catch { return "quarantine"; }
            // Global address suppression cannot safely apply to earlier epochs
            // without affecting a later grant. Preserve all state for review.
            if (plan.laterActive.length || plan.revoke.length !== activeEpochs.length) return "quarantine";
          }
          const revoked = tx.prepare("UPDATE intake_subscription_epochs SET current=0 WHERE tenant=? AND contact=? AND current=1").run(tenantId, ref.contactId);
          if (revoked.changes !== activeEpochs.length) throw new Error("epoch changed");
          for (const epoch of activeEpochs) {
            const auditId = sha(Buffer.from(JSON.stringify([installationId,intentId,tenantId,ref.contactId,epoch.epoch_id,epoch.purpose_id]))).toString("hex");
            tx.prepare("INSERT INTO intake_consent_audit VALUES(?,?,?,?,?,?,?,?,?)").run(auditId, tenantId, ref.contactId, epoch.epoch_id, epoch.purpose_id, "system.unsubscribe", "revoke", `unsubscribe:${digest.toString("hex")}`, timestamp.toISOString());
            tx.prepare("INSERT OR IGNORE INTO intake_replay_effects(installation,tenant,epoch_id,purpose_id) VALUES(?,?,?,?)").run(installationId, tenantId, epoch.epoch_id, epoch.purpose_id);
          }
          tx.prepare("INSERT OR IGNORE INTO intake_replay_effects(installation,tenant,epoch_id,purpose_id) VALUES(?,?,?,?)").run(installationId, tenantId, ref.subscriptionEpochId, ref.purposeId);
          // Different historical jobs for one epoch may carry different addresses.
          // Keep the effect identity unique while suppressing each verified address.
          const suppressionCreated = ensureReplaySuppression(tx, tenantId, ref.email, timestamp.toISOString());
          if (candidateProvenance) recordCandidateSuppressionCause(tx, { tenant: tenantId, email: ref.email, sourceRef: sha(Buffer.from(JSON.stringify(['posta/suppression/unsubscribe/v1', installationId, intentId]))).toString('hex'), cause: 'unsubscribe', observedAt: timestamp.toISOString(), suppressionCreated });
          tx.prepare("UPDATE contacts SET status='unsubscribed' WHERE tenant=? AND id=? AND email=?").run(tenantId, ref.contactId, ref.email);
          // The immutable consent binding establishes the contact identity.
          // Block its other queued jobs too, even if they retain an older
          // address; do not add a suppression for an unverified old address.
          tx.prepare("UPDATE jobs SET status='suppressed' WHERE tenant=? AND (email=? COLLATE NOCASE OR contact=?) AND status IN ('queued','staged')").run(tenantId, ref.email, ref.contactId);
          tx.prepare("INSERT INTO intake_replay_applied(installation,intent_id,payload_digest,applied_at) VALUES(?,?,?,?)").run(installationId, intentId, digest, timestamp.toISOString());
        }
        return previous ? "already-applied" : "applied";
  }
  function quarantine(id) {
    try {
      runIntakeTransaction(spoolDb, transactionRunner, () => {
      const result = spoolDb.prepare("UPDATE intake_spool_intents SET state='quarantine' WHERE id=? AND installation=? AND tenant=? AND state IN ('pending','applied')").run(id, installationId, tenantId);
      if (result.changes !== 1) throw new Error("intent unavailable");
      });
    }
    catch {
      spoolStore.markUncertain?.();
      throw new Error("spool update failed");
    }
    return { status: "quarantine" };
  }
  function run(intentId) {
    if (!text(intentId)) throw new Error("intent unavailable");
    if (spoolDb.isTransaction !== false || mainDb.isTransaction !== false) throw new Error("replay transaction unavailable");
    const first = query(intentId);
    if (!first || !(first.delivery instanceof Uint8Array) || first.delivery.length !== 32) throw new Error("intent unavailable");
    let calls = 0;
    let active = true;
    try {
    const result = withIdentityLock(Buffer.from(first.delivery).toString("hex"), () => {
      if (!active || ++calls !== 1) { spoolStore.markUncertain?.(); throw new Error("identity lock unavailable"); }
      if (spoolDb.isTransaction !== false || mainDb.isTransaction !== false) throw new Error("replay transaction unavailable");
      const row = query(intentId);
      if (!row || !Buffer.from(row.delivery).equals(Buffer.from(first.delivery)) || row.state === "quarantine" || spoolDb.prepare("SELECT 1 FROM intake_spool_conflicts WHERE delivery=?").get(row.delivery)) throw new Error("identity quarantined");
      if (row.kind !== "unsubscribe" || row.policy !== policyVersion) return quarantine(intentId);
      let bytes;
      // Authenticate before beginning the principal transaction. A bad tag,
      // ciphertext, metadata or unavailable historical key must never leave a
      // pending or previously applied intent falsely reported as clean.
      try { bytes = spoolStore.read(intentId); }
      catch { return quarantine(intentId); }
      if (!(bytes instanceof Uint8Array)) return quarantine(intentId);
      const ref = parseReference(bytes, installationId, tenantId);
      if (!ref) return quarantine(intentId);
      const timestamp = clock.now();
      if (!(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime())) throw new Error("clock unavailable");
      const digest = sha(bytes);
      let resolution;
      try {
        resolution = runIntakeTransaction(mainDb, transactionRunner, () => {
        // An applied spool without its principal marker can indicate a partial
        // restore. Never reconstruct the effect against newer subscriptions.
        if (row.state === "applied" && !mainDb.prepare("SELECT payload_digest FROM intake_replay_applied WHERE installation=? AND intent_id=?").get(installationId, intentId)) return "quarantine";
        return applyMain(mainDb, intentId, ref, digest, timestamp);
        });
      } catch {
        throw new Error("main replay failed");
      }
      if (resolution === "quarantine") return quarantine(intentId);
      // This is intentionally a separate commit. A failure is retried through the
      // marker above, never by assuming atomicity between two SQLite WAL files.
      try {
        runIntakeTransaction(spoolDb, transactionRunner, () => {
        const changed = spoolDb.prepare("UPDATE intake_spool_intents SET state='applied' WHERE id=? AND installation=? AND tenant=? AND state IN ('pending','applied')").run(intentId, installationId, tenantId);
        if (changed.changes !== 1) throw new Error("intent unavailable");
        });
      } catch { throw new Error("spool update failed"); }
      return { status: resolution };
    });
    if (result && typeof result.then === "function") throw new Error("async identity lock unsupported");
    if (calls !== 1) throw new Error("identity lock unavailable");
    return result;
    } finally { active = false; }
  }
  const control = createAsyncReplayControl({ spoolDb, mainDb, spoolStore, mainTransactionRunner, spoolTransactionRunner, withAsyncIdentityLock });
  async function replayAsync(intentId) {
    if (!text(intentId) || spoolDb.isTransaction !== false || mainDb.isTransaction !== false) throw new Error("replay unavailable");
    const first = query(intentId);
    if (!first || !(first.delivery instanceof Uint8Array) || first.delivery.length !== 32) throw new Error("intent unavailable");
    return control.lock(Buffer.from(first.delivery).toString("hex"), async ({ run: commit, assertHeld }) => {
      const row = query(intentId);
      if (!row || !Buffer.from(row.delivery).equals(Buffer.from(first.delivery)) || !["pending", "applied"].includes(row.state) || spoolDb.prepare("SELECT 1 FROM intake_spool_conflicts WHERE delivery=?").get(row.delivery)) throw new Error("identity quarantined");
      const quarantineAsync = async () => {
        await commit(spoolDb, "replay-quarantine", tx => {
          if (tx.prepare("UPDATE intake_spool_intents SET state='quarantine' WHERE id=? AND installation=? AND tenant=? AND state IN ('pending','applied')").run(intentId, installationId, tenantId).changes !== 1) throw new Error("intent unavailable");
        });
        return { status: "quarantine" };
      };
      if (row.kind !== "unsubscribe" || row.policy !== policyVersion) return quarantineAsync();
      let plaintext;
      try { plaintext = spoolStore.read(intentId); } catch { return quarantineAsync(); }
      if (!(plaintext instanceof Uint8Array)) return quarantineAsync();
      const bytes = Buffer.from(plaintext);
      const ref = parseReference(bytes, installationId, tenantId);
      if (!ref) return quarantineAsync();
      const timestamp = clock.now();
      if (!(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime())) throw new Error("clock unavailable");
      const digest = sha(bytes);
      const result = await commit(mainDb, "replay-main", tx => {
        assertHeld();
        const current = query(intentId);
        if (!current || !Buffer.from(current.delivery).equals(Buffer.from(first.delivery)) || current.state !== row.state || current.kind !== row.kind || current.policy !== row.policy || spoolDb.prepare("SELECT 1 FROM intake_spool_conflicts WHERE delivery=?").get(current.delivery)) throw new Error("identity changed");
        const currentPlaintext = spoolStore.read(intentId);
        if (!(currentPlaintext instanceof Uint8Array) || !Buffer.from(currentPlaintext).equals(bytes)) throw new Error("identity changed");
        // Never reconstruct a missing main marker from an already applied spool.
        if (row.state === "applied" && !tx.prepare("SELECT payload_digest FROM intake_replay_applied WHERE installation=? AND intent_id=?").get(installationId, intentId)) return "quarantine";
        return applyMain(tx, intentId, ref, digest, timestamp);
      });
      if (result === "quarantine") return quarantineAsync();
      await commit(spoolDb, "replay-spool", tx => {
        if (tx.prepare("UPDATE intake_spool_intents SET state='applied' WHERE id=? AND installation=? AND tenant=? AND state IN ('pending','applied')").run(intentId, installationId, tenantId).changes !== 1) throw new Error("intent unavailable");
      });
      return { status: result };
    });
  }
  return Object.freeze({ replay: run, replayAsync });
}
