import { publishedJobsSource } from "../published-job-visibility.mjs";
// Internal SNS replay primitive. This is not an operational coordinator, HTTP
// receipt, trusted certificate archive, filesystem fence, or permission to send.
// A trusted composition must supply a verifier that revalidates the original
// signed evidence, distinct databases, and an exclusive cross-process lock.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { z } from "zod";
import { runIntakeTransaction } from "./transaction-runner.mjs";
import { createAsyncReplayControl } from "./async-replay-control.mjs";
import { parseStrictJson } from "./strict-json.mjs";
import { InvalidSnsMessageError } from "../ses-events.mjs";
import { recordCandidateSuppressionCause } from "./suppression-provenance-candidate.mjs";
import { ensureReplaySuppression } from "./ensure-suppression.mjs";
import { consistentSesJobTag } from "../ses-event-job-tag.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest();
const text = (value) => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 1024;
const same = (a, b) => a instanceof Uint8Array && b instanceof Uint8Array && Buffer.from(a).equals(Buffer.from(b));
const schema = z.object({
  eventType: z.string().optional(), notificationType: z.string().optional(),
  mail: z.object({ messageId: z.string().min(1).max(200), tags: z.record(z.string(), z.array(z.string())).optional() }),
  delivery: z.object({ recipients: z.array(z.email()).max(100).optional() }).optional(),
  bounce: z.object({ bounceType: z.string(), bouncedRecipients: z.array(z.object({ emailAddress: z.email().optional() })).max(100).optional() }).optional(),
  complaint: z.object({ complainedRecipients: z.array(z.object({ emailAddress: z.email().optional() })).max(100).optional() }).optional(),
});

function decode(bytes) {
  try {
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const evidence = JSON.parse(source);
    // Coordinator writes this canonical wrapper. This also rejects duplicate
    // object keys or modified serialization before signature revalidation.
    if (JSON.stringify(evidence) !== source || !evidence || evidence.version !== 1 || Object.keys(evidence).length !== 2 || !evidence.envelope || typeof evidence.envelope !== "object" || Array.isArray(evidence.envelope)) return null;
    const envelope = evidence.envelope;
    const keys = ["Type", "Message", "MessageId", "Timestamp", "TopicArn", "SignatureVersion", "Signature", "SigningCertURL"];
    if (Object.hasOwn(envelope, "Subject")) keys.push("Subject");
    if (Object.keys(envelope).length !== keys.length || keys.some((key) => typeof envelope[key] !== "string" || (key !== "Subject" && !envelope[key])) || envelope.Type !== "Notification" || !["1", "2"].includes(envelope.SignatureVersion)) return null;
    const parsed = schema.safeParse(parseStrictJson(Buffer.from(envelope.Message)));
    if (!parsed.success) return null;
    const event = parsed.data;
    if (event.eventType && event.notificationType && event.eventType !== event.notificationType) return null;
    const type = event.eventType || event.notificationType;
    if (!["Delivery", "Bounce", "Complaint"].includes(type) || (type === "Delivery" && !event.delivery) || (type === "Bounce" && !event.bounce) || (type === "Complaint" && !event.complaint)) return null;
    // An unknown or undetermined bounce cannot be classified safely as a
    // temporary failure. Retain it for reconciliation instead of consuming it.
    if (type === "Bounce" && !["Permanent", "Transient"].includes(event.bounce.bounceType)) return null;
    const recipients = type === "Delivery" ? event.delivery.recipients : type === "Bounce" ? event.bounce.bouncedRecipients?.map((entry) => entry.emailAddress) : event.complaint.complainedRecipients?.map((entry) => entry.emailAddress);
    if (!recipients?.length || recipients.some((address) => !address)) return null;
    return { envelope: Object.freeze(envelope), event, type, emails: [...new Set(recipients.map((address) => address.toLowerCase()))] };
  } catch { return null; }
}

function correlate(candidates, emails, tenantId) {
  const jobs = [];
  let missing = false;
  for (const email of emails) {
    const matching = candidates.filter(job => typeof job.email === "string" && job.email.toLowerCase() === email);
    if (!matching.length) { missing = true; continue; }
    if (matching.length !== 1 || matching[0].tenant !== tenantId) return { status: "ambiguous" };
    jobs.push(matching[0]);
  }
  return missing ? { status: "missing" } : { status: "matched", jobs };
}

/** Revalidate signed evidence before taking the identity lock. Because that may
 * await certificate retrieval, read and compare the full authenticated spool
 * plaintext again while holding the lock before any transaction. */
export function createSnsReplay({ spoolDb, mainDb, spoolStore, installationId, tenantId, policyVersion, clock, verifySns, withIdentityLock, transactionRunner, withReplayAttempt, mainTransactionRunner, spoolTransactionRunner, withAsyncIdentityLock, candidateProvenance = false }) {
  if (typeof candidateProvenance !== 'boolean' || (candidateProvenance && process.env.NODE_ENV === 'production')) throw new Error('invalid replay configuration');
  if (!spoolDb || !mainDb || spoolDb === mainDb || spoolDb.isTransaction !== false || mainDb.isTransaction !== false || ![installationId, tenantId, policyVersion].every(text) || typeof spoolStore?.read !== "function" || typeof spoolStore?.verifySnsBinding !== "function" || typeof clock?.now !== "function" || typeof verifySns !== "function" || typeof withIdentityLock !== "function" || (withReplayAttempt !== undefined && typeof withReplayAttempt !== "function")) throw new Error("invalid replay configuration");
  try {
    const spoolFiles = spoolDb.prepare("PRAGMA database_list").all();
    const mainFiles = mainDb.prepare("PRAGMA database_list").all();
    if ([...spoolFiles, ...mainFiles].some((row) => !["main", "temp"].includes(row.name))) throw new Error("attached database");
    const a = spoolFiles.find((row) => row.name === "main")?.file;
    const b = mainFiles.find((row) => row.name === "main")?.file;
    if (!a || !b) throw new Error("unprovable database identity");
    { const x = statSync(a); const y = statSync(b); if (x.dev === y.dev && x.ino === y.ino) throw new Error("shared database"); }
  } catch { throw new Error("invalid replay configuration"); }
  const rowFor = (id) => spoolDb.prepare("SELECT id,installation,tenant,kind,policy,delivery,state FROM intake_spool_intents WHERE id=? AND installation=? AND tenant=?").get(id, installationId, tenantId);
  function applyMain(tx, id, row, decoded, payloadDigest, signedDigest, now) {
    const { envelope, event, type, emails } = decoded;
            const previous = tx.prepare("SELECT payload_digest FROM intake_replay_applied WHERE installation=? AND intent_id=?").get(installationId, id);
            if (previous && !same(previous.payload_digest, payloadDigest)) return "quarantine";
            // An applied spool row without a corresponding principal marker is
            // inconsistent, not permission to reconstruct missing history.
            if (row.state === "applied" && !previous) return "quarantine";
            const rawCandidates = tx.prepare(`SELECT typeof(id) AS id_type,CAST(id AS BLOB) AS id_bytes,typeof(tenant) AS tenant_type,CAST(tenant AS BLOB) AS tenant_bytes,typeof(email) AS email_type,CAST(email AS BLOB) AS email_bytes FROM ${publishedJobsSource(tx)} WHERE provider_id=? AND mode IN ('ses','ses-test')`).all(event.mail.messageId);
            const candidates = [];
            for (const candidate of rawCandidates) {
              const values = {};
              for (const field of ['id', 'tenant', 'email']) {
                const bytes = candidate[`${field}_bytes`];
                if (candidate[`${field}_type`] !== 'text' || !(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > 1024 || bytes.includes(0)) return "quarantine";
                try { values[field] = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
                catch { return "quarantine"; }
                if (!Buffer.from(values[field], 'utf8').equals(Buffer.from(bytes))) return "quarantine";
              }
              candidates.push(values);
            }
            const correlation = correlate(candidates, emails, tenantId);
            if (correlation.status === "ambiguous") return "quarantine";
            // A provider event may arrive before its message ID is committed.
            // Preserve a pending event for a later correlation; applied rows or
            // existing markers with missing mappings remain inconsistent.
            if (correlation.status === "missing") return previous || row.state !== "pending" ? "quarantine" : "deferred";
            const { jobs } = correlation;
            if (!consistentSesJobTag(event.mail.tags, jobs)) return "quarantine";
            const mapping = hash(Buffer.from(`posta/sns-job-mapping/v2\0${JSON.stringify(jobs.map((job) => JSON.stringify([job.email.toLowerCase(), job.tenant, job.id])).sort())}`));
            const severity = { delivered: 1, bounced: 2, complained: 3 };
            const feedback = new Map();
            for (const job of jobs) {
              const old = tx.prepare("SELECT status FROM job_feedback WHERE job=?").get(job.id);
              if (old && !Object.hasOwn(severity, old.status)) return "quarantine";
              feedback.set(job.id, old);
            }
            if (tx.prepare("SELECT 1 FROM provider_events WHERE id=?").get(envelope.MessageId)) return "quarantine";
            const identity = tx.prepare("SELECT digest_version,digest,mapping_digest FROM sns_event_identities WHERE topic_arn=? AND message_id=?").get(envelope.TopicArn, envelope.MessageId);
            if (identity && (identity.digest_version !== 2 || !same(identity.digest, signedDigest) || !same(identity.mapping_digest, mapping))) return "quarantine";
            if (previous && !identity) return "quarantine";
            if (!identity) tx.prepare("INSERT INTO sns_event_identities VALUES(?,?,2,?,?)").run(envelope.TopicArn, envelope.MessageId, signedDigest, mapping);
            if (!previous) {
              const status = { Delivery: "delivered", Bounce: "bounced", Complaint: "complained" }[type];
              for (const job of jobs) {
                const old = feedback.get(job.id);
                if (!old || severity[status] > severity[old.status]) tx.prepare("INSERT INTO job_feedback(job,status,created) VALUES(?,?,?) ON CONFLICT(job) DO UPDATE SET status=excluded.status,created=excluded.created").run(job.id, status, envelope.Timestamp);
                if (type === "Complaint" || (type === "Bounce" && event.bounce.bounceType === "Permanent")) {
                  const suppressionCreated = ensureReplaySuppression(tx, tenantId, job.email, now.toISOString());
                  if (candidateProvenance) recordCandidateSuppressionCause(tx, { tenant: tenantId, email: job.email, sourceRef: hash(Buffer.from(JSON.stringify(['posta/suppression/sns/v1', envelope.TopicArn, envelope.MessageId]))).toString('hex'), cause: type === 'Complaint' ? 'complaint' : 'hard_bounce', observedAt: new Date(envelope.Timestamp).toISOString(), suppressionCreated });
                  tx.prepare("UPDATE contacts SET status='unsubscribed' WHERE tenant=? AND email=? COLLATE NOCASE").run(tenantId, job.email);
                  tx.prepare("UPDATE jobs SET status='suppressed' WHERE tenant=? AND email=? COLLATE NOCASE AND status IN ('queued','staged')").run(tenantId, job.email);
                }
              }
              tx.prepare("INSERT INTO intake_replay_applied(installation,intent_id,payload_digest,applied_at) VALUES(?,?,?,?)").run(installationId, id, payloadDigest, now.toISOString());
            }
            return previous ? "already-applied" : "applied";
  }
  const quarantine = (id) => {
    try {
      runIntakeTransaction(spoolDb, transactionRunner, () => {
        if (spoolDb.prepare("UPDATE intake_spool_intents SET state='quarantine' WHERE id=? AND installation=? AND tenant=? AND state IN ('pending','applied')").run(id, installationId, tenantId).changes !== 1) throw new Error("intent unavailable");
      });
    } catch { spoolStore.markUncertain?.(); throw new Error("spool update failed"); }
    return { status: "quarantine" };
  };
  async function replay(id) {
    if (!text(id) || spoolDb.isTransaction !== false || mainDb.isTransaction !== false) throw new Error("replay unavailable");
    const first = rowFor(id);
    if (!first || !(first.delivery instanceof Uint8Array) || first.delivery.length !== 32 || first.state === "quarantine") throw new Error("intent unavailable");
    let original;
    let decoded;
    let verified = false, verifierUnavailable = false;
    try {
      original = Buffer.from(spoolStore.read(id));
      decoded = decode(original);
    } catch { /* Invalid or unreadable evidence is quarantined below. */ }
    if (decoded && first.kind === "sns" && first.policy === policyVersion) {
      try { verified = await verifySns(decoded.envelope) === undefined; }
      catch (error) { verifierUnavailable = !(error instanceof InvalidSnsMessageError); }
    }
    if (spoolDb.isTransaction !== false || mainDb.isTransaction !== false) throw new Error("replay unavailable");
    let active = true;
    let calls = 0;
    try {
      // Signature verification may await certificate I/O. Only after it has
      // completed do we enter the synchronous global attempt and identity
      // lock. Never pass an async callback through the synchronous barrier.
      const apply = () => withIdentityLock(Buffer.from(first.delivery).toString("hex"), () => {
        if (!active || ++calls !== 1) { spoolStore.markUncertain?.(); throw new Error("identity lock unavailable"); }
        if (spoolDb.isTransaction !== false || mainDb.isTransaction !== false) throw new Error("replay unavailable");
        const row = rowFor(id);
        if (!row || !same(row.delivery, first.delivery) || !["pending", "applied"].includes(row.state) || spoolDb.prepare("SELECT 1 FROM intake_spool_conflicts WHERE delivery=?").get(row.delivery)) throw new Error("identity quarantined");
        let current;
        try { current = spoolStore.read(id); } catch { return quarantine(id); }
        if (!decoded || row.kind !== "sns" || row.policy !== policyVersion || !same(original, current)) return quarantine(id);
        const { envelope } = decoded;
        try { if (spoolStore.verifySnsBinding(id, envelope.TopicArn, envelope.MessageId, hash(original)) !== true) return quarantine(id); }
        catch { return quarantine(id); }
        if (verifierUnavailable) return { status: "deferred", reason: "verifier_unavailable" };
        if (!verified) return quarantine(id);
        const now = clock.now();
        if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("clock unavailable");
        const payloadDigest = hash(original);
        const signedDigest = hash(Buffer.from(JSON.stringify(["posta/sns-event/v1", envelope.Type, envelope.TopicArn, envelope.MessageId, envelope.Timestamp, envelope.Subject !== undefined, envelope.Subject ?? null, envelope.Message])));
        let outcome;
        try {
          outcome = runIntakeTransaction(mainDb, transactionRunner, () => {
            return applyMain(mainDb, id, row, decoded, payloadDigest, signedDigest, now);
          });
        } catch { throw new Error("main replay failed"); }
        if (outcome === "quarantine") return quarantine(id);
        if (outcome === "deferred") return { status: "deferred", reason: "provider_mapping_unavailable" };
        try {
          runIntakeTransaction(spoolDb, transactionRunner, () => {
            if (spoolDb.prepare("UPDATE intake_spool_intents SET state='applied' WHERE id=? AND installation=? AND tenant=? AND state IN ('pending','applied')").run(id, installationId, tenantId).changes !== 1) throw new Error("intent unavailable");
          });
        } catch { throw new Error("spool update failed"); }
        return { status: outcome };
      });
      let attemptActive = true;
      let attempts = 0;
      let result;
      try {
        result = withReplayAttempt ? withReplayAttempt(() => {
          if (!attemptActive || ++attempts !== 1) throw new Error("replay attempt unavailable");
          return apply();
        }) : apply();
      } finally { attemptActive = false; }
      if (withReplayAttempt && attempts !== 1) throw new Error("replay attempt unavailable");
      if ((result && typeof result.then === "function") || calls !== 1) throw new Error("identity lock unavailable");
      return result;
    } finally { active = false; }
  }
  const control = createAsyncReplayControl({ spoolDb, mainDb, spoolStore, mainTransactionRunner, spoolTransactionRunner, withAsyncIdentityLock });
  async function replayAsync(id) {
    if (!text(id) || spoolDb.isTransaction !== false || mainDb.isTransaction !== false) throw new Error("replay unavailable");
    const first = rowFor(id);
    if (!first || !(first.delivery instanceof Uint8Array) || first.delivery.length !== 32 || first.state === "quarantine") throw new Error("intent unavailable");
    let original, decoded, verified = false, verifierUnavailable = false;
    try {
      original = Buffer.from(spoolStore.read(id));
      decoded = decode(original);
    } catch { /* Invalid or unreadable evidence is quarantined below. */ }
    if (decoded && first.kind === "sns" && first.policy === policyVersion) {
      try { verified = await verifySns(decoded.envelope) === undefined; }
      catch (error) { verifierUnavailable = !(error instanceof InvalidSnsMessageError); }
    }
    return control.lock(Buffer.from(first.delivery).toString("hex"), async ({ run: commit, assertHeld }) => {
      const row = rowFor(id);
      if (!row || !same(row.delivery, first.delivery) || !["pending", "applied"].includes(row.state) || spoolDb.prepare("SELECT 1 FROM intake_spool_conflicts WHERE delivery=?").get(row.delivery)) throw new Error("identity quarantined");
      const quarantineAsync = async () => {
        await commit(spoolDb, "replay-quarantine", tx => {
          if (tx.prepare("UPDATE intake_spool_intents SET state='quarantine' WHERE id=? AND installation=? AND tenant=? AND state IN ('pending','applied')").run(id, installationId, tenantId).changes !== 1) throw new Error("intent unavailable");
        });
        return { status: "quarantine" };
      };
      let current;
      try { current = spoolStore.read(id); } catch { return quarantineAsync(); }
      if (!decoded || row.kind !== "sns" || row.policy !== policyVersion || !same(original, current)) return quarantineAsync();
      const { envelope } = decoded;
      try { if (spoolStore.verifySnsBinding(id, envelope.TopicArn, envelope.MessageId, hash(original)) !== true) return quarantineAsync(); }
      catch { return quarantineAsync(); }
      if (verifierUnavailable) return { status: "deferred", reason: "verifier_unavailable" };
      if (!verified) return quarantineAsync();
      const now = clock.now();
      if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("clock unavailable");
      const payloadDigest = hash(original);
      const signedDigest = hash(Buffer.from(JSON.stringify(["posta/sns-event/v1", envelope.Type, envelope.TopicArn, envelope.MessageId, envelope.Timestamp, envelope.Subject !== undefined, envelope.Subject ?? null, envelope.Message])));
      // A read-only absence can only defer work, never authorize an effect or
      // acknowledgement. Avoid reserving a journal entry on every poll while
      // the provider ID has not appeared. The guarded transaction below still
      // revalidates all state before any future effect.
      assertHeld();
      const candidates = mainDb.prepare(`SELECT id,tenant,email FROM ${publishedJobsSource(mainDb)} WHERE provider_id=? AND mode IN ('ses','ses-test')`).all(decoded.event.mail.messageId);
      const prior = mainDb.prepare("SELECT 1 FROM intake_replay_applied WHERE installation=? AND intent_id=?").get(installationId, id);
      assertHeld();
      if (row.state === "pending" && !prior && correlate(candidates, decoded.emails, tenantId).status === "missing") return { status: "deferred", reason: "provider_mapping_unavailable" };
      const outcome = await commit(mainDb, "replay-main", tx => {
        assertHeld();
        const latest = rowFor(id);
        if (!latest || !same(latest.delivery, first.delivery) || latest.state !== row.state || latest.kind !== row.kind || latest.policy !== row.policy || spoolDb.prepare("SELECT 1 FROM intake_spool_conflicts WHERE delivery=?").get(latest.delivery)) throw new Error("identity changed");
        const latestPlaintext = spoolStore.read(id);
        if (!same(latestPlaintext, original) || spoolStore.verifySnsBinding(id, envelope.TopicArn, envelope.MessageId, payloadDigest) !== true) throw new Error("identity changed");
        return applyMain(tx, id, row, decoded, payloadDigest, signedDigest, now);
      });
      if (outcome === "quarantine") return quarantineAsync();
      if (outcome === "deferred") return { status: "deferred", reason: "provider_mapping_unavailable" };
      await commit(spoolDb, "replay-spool", tx => {
        if (tx.prepare("UPDATE intake_spool_intents SET state='applied' WHERE id=? AND installation=? AND tenant=? AND state IN ('pending','applied')").run(id, installationId, tenantId).changes !== 1) throw new Error("intent unavailable");
      });
      return { status: outcome };
    });
  }
  return Object.freeze({ replay, replayAsync });
}
