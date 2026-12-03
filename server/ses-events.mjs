import { publishedJobsSource } from "./published-job-visibility.mjs";
import { createHash } from "node:crypto";
import { createSnsVerifierWithTransport, snsStringToSign } from "./sns-verifier-core.mjs";
export { InvalidSnsMessageError, snsStringToSign } from "./sns-verifier-core.mjs";
import { z } from "zod";
import { parseStrictJson } from "./intake/strict-json.mjs";
import { consistentSesJobTag } from "./ses-event-job-tag.mjs";

// Only errors that establish an invalid request are non-retryable. Network,
// certificate, configuration and unexpected failures remain retryable.
export class InvalidSesEventError extends Error {}

// Preserve the legacy public API and its TLS fetch default. The coordinator
// imports the transport-explicit core, never this module or its Zod graph.
export function createSnsVerifier({ topicArn, region, fetchCertificate = fetch }) {
  return createSnsVerifierWithTransport({ topicArn, region, fetchCertificate });
}

const eventSchema = z.object({
  eventType: z.string().optional(),
  notificationType: z.string().optional(),
  mail: z.object({
    messageId: z.string().min(1).max(200),
    tags: z.record(z.string(), z.array(z.string())).optional(),
  }),
  delivery: z.object({ recipients: z.array(z.email()).max(100).optional() }).optional(),
  bounce: z
    .object({
      bounceType: z.string(),
      bouncedRecipients: z
        .array(z.object({ emailAddress: z.email().optional() }))
        .max(100).optional(),
    })
    .optional(),
  complaint: z
    .object({
      complainedRecipients: z
        .array(z.object({ emailAddress: z.email().optional() }))
        .max(100).optional(),
    })
    .optional(),
});

export function recordSesEvent(store, message) {
  const { db } = store;
  let payload;
  try { payload = JSON.parse(message.Message); }
  catch { throw new InvalidSesEventError("Invalid SES event"); }
  // The signed Message must have one unambiguous JSON interpretation, just
  // as in durable replay. Preserve a retryable result for ambiguous evidence.
  if (typeof message.Message !== "string" || !message.Message.isWellFormed()) return { retry: true };
  try { payload = parseStrictJson(Buffer.from(message.Message)); }
  catch { return { retry: true }; }
  const parsed = eventSchema.safeParse(payload);
  if (!parsed.success) throw new InvalidSesEventError("Invalid SES event");
  const event = parsed.data;
  if (event.eventType && event.notificationType && event.eventType !== event.notificationType) return { retry: true };
  const type = event.eventType || event.notificationType;
  const statuses = {
    Delivery: "delivered",
    Bounce: "bounced",
    Complaint: "complained",
  };
  // Do not acknowledge unsupported provider events without durable evidence:
  // a newer SES type or configuration could otherwise disappear silently.
  if (!Object.hasOwn(statuses, type)) return { retry: true };
  const status = statuses[type];
  if ((type === "Delivery" && !event.delivery) || (type === "Bounce" && !event.bounce) || (type === "Complaint" && !event.complaint)) throw new InvalidSesEventError("Invalid SES event");
  if (type === "Bounce" && !["Permanent", "Transient"].includes(event.bounce.bounceType)) return { retry: true };
  if (message.Type !== "Notification" || typeof message.TopicArn !== "string" || !message.TopicArn || typeof message.MessageId !== "string" || !message.MessageId || typeof message.Timestamp !== "string") throw new InvalidSesEventError("Invalid SNS identity");
  // The verifier checks the SNS signature before this routine is called. Bind
  // exactly the signed Notification fields, including the original Message
  // string, not a re-serialized normalized SES object.
  snsStringToSign(message); // Confirm every signed field is a string.
  const digest = createHash("sha256").update(JSON.stringify([
    "posta/sns-event/v1", message.Type, message.TopicArn, message.MessageId,
    message.Timestamp, message.Subject !== undefined, message.Subject ?? null, message.Message,
  ])).digest();
  const recipients =
    (type === "Delivery"
      ? event.delivery?.recipients
      : type === "Bounce"
        ? event.bounce?.bouncedRecipients?.map((r) => r.emailAddress)
        : event.complaint?.complainedRecipients?.map((r) => r.emailAddress)) ||
    [];
  // A redacted or partially unknown recipient must not be treated as a
  // successfully processed event. A retryable HTTP status is only a
  // containment measure; it does not persist the event or guarantee retry.
  if (!recipients.length || recipients.some((email) => !email)) return { retry: true };
  const emails = [...new Set(recipients.map((email) => email.toLowerCase()))];
  db.exec("BEGIN IMMEDIATE");
  try {
    const candidates = db.prepare(`SELECT * FROM ${publishedJobsSource(db)} WHERE provider_id=? AND mode IN ('ses','ses-test')`).all(event.mail.messageId);
    const jobs = [];
    for (const email of emails) {
      const matches = candidates.filter((job) => job.email.toLowerCase() === email);
      // Multiple possible jobs, including across tenants, cannot be resolved
      // from the provider's message id and email alone.
      if (matches.length !== 1) { db.exec("ROLLBACK"); return { retry: true }; }
      jobs.push(matches[0]);
    }
    if (!consistentSesJobTag(event.mail.tags, jobs)) { db.exec("ROLLBACK"); return { retry: true }; }
    const severity = { delivered: 1, bounced: 2, complained: 3 };
    for (const job of jobs) {
      const previous = db.prepare("SELECT status FROM job_feedback WHERE job=?").get(job.id);
      if (previous && !Object.hasOwn(severity, previous.status)) { db.exec("ROLLBACK"); return { retry: true }; }
    }
    const mappingDigest = createHash("sha256").update("posta/sns-job-mapping/v2\0").update(JSON.stringify(jobs.map((job) => JSON.stringify([job.email.toLowerCase(), job.tenant, job.id])).sort())).digest();
    // A legacy marker contains neither topic nor digest. No retry can
    // retroactively establish what it meant; leave it unchanged and retry.
    if (db.prepare("SELECT 1 FROM provider_events WHERE id=?").get(message.MessageId)) {
      db.exec("ROLLBACK");
      return { retry: true };
    }
    const existing = db.prepare("SELECT digest_version,digest,mapping_digest FROM sns_event_identities WHERE topic_arn=? AND message_id=?").get(message.TopicArn, message.MessageId);
    // Version 1 did not bind each address to its tenant and job. Never
    // reinterpret or upgrade that existing identity from a later retry.
    if (existing && (existing.digest_version !== 2 || !Buffer.from(existing.digest).equals(digest) || !Buffer.from(existing.mapping_digest).equals(mappingDigest))) {
      db.exec("ROLLBACK");
      return { retry: true };
    }
    if (!existing) db.prepare("INSERT INTO sns_event_identities VALUES(?,?,2,?,?)").run(message.TopicArn, message.MessageId, digest, mappingDigest);
    // Reapply only when the complete signed notification and the exact
    // tenant/job mapping match an identity already committed in this schema.
    for (const job of jobs) {
        const previous = db
          .prepare("SELECT status FROM job_feedback WHERE job=?")
          .get(job.id);
        if (!previous || severity[status] > severity[previous.status])
          db.prepare(
            "INSERT INTO job_feedback(job,status,created) VALUES(?,?,?) ON CONFLICT(job) DO UPDATE SET status=excluded.status,created=excluded.created",
          ).run(job.id, status, message.Timestamp);
        if (
          type === "Complaint" ||
          (type === "Bounce" && event.bounce.bounceType === "Permanent")
        )
          store.suppress(job.tenant, job.email);
    }
    db.exec("COMMIT");
    return { duplicate: !!existing, processed: jobs.length };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
