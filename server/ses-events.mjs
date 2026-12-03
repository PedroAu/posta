import { publishedJobsSource } from "./published-job-visibility.mjs";
import { createHash, verify, X509Certificate } from "node:crypto";
import { z } from "zod";
import { parseStrictJson } from "./intake/strict-json.mjs";
import { consistentSesJobTag } from "./ses-event-job-tag.mjs";

// Only errors that establish an invalid request are non-retryable. Network,
// certificate, configuration and unexpected failures remain retryable.
export class InvalidSnsMessageError extends Error {}
export class InvalidSesEventError extends Error {}

// SNS signing certificates in the original AWS regions use this shared name;
// newer commercial regions use a regional signing name. The URL host remains
// separately restricted to the region's SNS endpoint below.
const REGIONAL_SNS_CERT_REGIONS = new Set(['ap-east-1', 'ap-east-2', 'ap-south-2', 'ap-southeast-3', 'ap-southeast-4', 'ap-southeast-5', 'ap-southeast-6', 'ap-southeast-7', 'me-south-1', 'me-central-1', 'eu-south-1', 'eu-south-2', 'eu-central-2', 'af-south-1', 'il-central-1', 'ca-west-1', 'mx-central-1']);

// X509Certificate accepts a PEM prefix and can ignore trailing material.
// Require exactly one canonical certificate before using its public key. This
// format check is not certificate-chain validation or a replacement for TLS.
function parseSingleSnsCertificate(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > 20000 || bytes.some(byte => byte > 127)) throw new Error('SNS certificate format unavailable');
  const text = bytes.toString('ascii');
  const match = text.match(/^\s*-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END CERTIFICATE-----\s*$/);
  if (!match) throw new Error('SNS certificate format unavailable');
  const body = match[1].replace(/\r?\n/g, '');
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) throw new Error('SNS certificate format unavailable');
  const der = Buffer.from(body, 'base64');
  if (der.toString('base64') !== body) throw new Error('SNS certificate format unavailable');
  const cert = new X509Certificate(der);
  if (!cert.raw.equals(der)) throw new Error('SNS certificate format unavailable');
  return cert;
}

export function snsStringToSign(message) {
  const fields =
    message.Type === "Notification"
      ? [
          "Message",
          "MessageId",
          ...(message.Subject !== undefined ? ["Subject"] : []),
          "Timestamp",
          "TopicArn",
          "Type",
        ]
      : [
          "Message",
          "MessageId",
          "SubscribeURL",
          "Timestamp",
          "Token",
          "TopicArn",
          "Type",
        ];
  if (fields.some((field) => typeof message[field] !== "string"))
    throw new InvalidSnsMessageError("Invalid SNS fields");
  return fields.map((field) => `${field}\n${message[field]}\n`).join("");
}

export function createSnsVerifier({
  topicArn,
  region,
  fetchCertificate = fetch,
}) {
  const cache = new Map();
  const inFlight = new Map();
  // Keep unavailable or malicious certificate URLs from exhausting all
  // outbound connections. A timeout from a non-cooperative transport does not
  // release a slot until its underlying request actually settles.
  const maxConcurrentFetches = 8;
  return async (message) => {
    const configuredArn = typeof topicArn === "string" && topicArn.match(/^arn:aws:sns:([a-z0-9-]+):\d{12}:[A-Za-z0-9_-]+$/);
    if (!configuredArn || typeof region !== "string" || configuredArn[1] !== region) throw new Error("SNS configuration unavailable");
    if (
      !message || typeof message !== "object" || Array.isArray(message) ||
      message.TopicArn !== topicArn ||
      !["Notification", "SubscriptionConfirmation"].includes(message.Type) ||
      !["1", "2"].includes(message.SignatureVersion) ||
      typeof message.Signature !== "string" ||
      typeof message.MessageId !== "string" ||
      message.MessageId.length > 200 ||
      !Number.isFinite(Date.parse(message.Timestamp)) ||
      Date.parse(message.Timestamp) > Date.now() + 300000
    )
      throw new InvalidSnsMessageError("Invalid SNS envelope");
    // Buffer.from(..., 'base64') ignores invalid characters. Require a bounded,
    // unambiguous encoding before certificate I/O or signature verification.
    const signature = message.Signature;
    if (signature.length > 1368 || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) throw new InvalidSnsMessageError("Invalid SNS signature");
    const signatureBytes = Buffer.from(signature, "base64");
    const canonical = signatureBytes.toString("base64");
    if (!signatureBytes.length || signatureBytes.length > 1024 || (signature !== canonical && signature !== canonical.replace(/=+$/, ""))) throw new InvalidSnsMessageError("Invalid SNS signature");
    // Delayed SNS retries are accepted and deduplicated in SQLite; reject future timestamps.
    const signedText = snsStringToSign(message);
    let url;
    try { url = new URL(message.SigningCertURL); }
    catch { throw new InvalidSnsMessageError("Untrusted SNS certificate URL"); }
    if (
      url.protocol !== "https:" ||
      url.hostname !== `sns.${region}.amazonaws.com` ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/SimpleNotificationService-[a-zA-Z0-9_-]+\.pem$/.test(url.pathname)
    )
      throw new InvalidSnsMessageError("Untrusted SNS certificate URL");
    let cached = cache.get(url.href);
    const fromCache = !!cached && cached.until > Date.now();
    if (!cached || cached.until <= Date.now()) {
      let task = inFlight.get(url.href);
      if (!task) {
        if (inFlight.size >= maxConcurrentFetches) throw new Error('SNS certificate capacity unavailable');
        task = Promise.resolve().then(async () => {
          const response = await fetchCertificate(url.href, {
            redirect: "error",
            signal: AbortSignal.timeout(5000),
          });
          if (!response.ok || Number(response.headers.get("content-length") || 0) > 20000) throw new Error("Invalid SNS certificate response");
          const reader = response.body.getReader();
          const chunks = [];
          let bytes = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              bytes += value.byteLength;
              if (bytes > 20000) throw new Error("SNS certificate too large");
              chunks.push(value);
            }
          } finally {
            await reader.cancel();
          }
          const cert = parseSingleSnsCertificate(Buffer.concat(chunks));
          const expectedCertName = REGIONAL_SNS_CERT_REGIONS.has(region) ? `sns-signing.${region}.amazonaws.com` : 'sns.amazonaws.com';
          if (!cert.checkHost(expectedCertName, { partialWildcards: false, multiLabelWildcards: false })) throw new Error('SNS certificate identity unavailable');
          const validFrom = Date.parse(cert.validFrom), validTo = Date.parse(cert.validTo), now = Date.now();
          if (!Number.isFinite(now) || !Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now >= validTo) throw new Error("Expired SNS certificate");
          const entry = { cert, validFrom, validTo, until: Math.min(now + 3600000, validTo) };
          if (cache.size >= 8) cache.clear();
          cache.set(url.href, entry);
          return entry;
        });
        inFlight.set(url.href, task);
        const release = () => { if (inFlight.get(url.href) === task) inFlight.delete(url.href); };
        task.then(release, release);
      }
      cached = await task;
    }
    const verificationTime = Date.now();
    if (!Number.isFinite(verificationTime) || verificationTime < cached.validFrom || verificationTime >= cached.validTo) throw new Error("Expired SNS certificate");
    if (
      !verify(
        message.SignatureVersion === "2" ? "RSA-SHA256" : "RSA-SHA1",
        Buffer.from(signedText),
        cached.cert.publicKey,
        signatureBytes,
      )
    ) {
      // A cached key may no longer match the key served at this URL. Do not
      // quarantine an otherwise intact event solely on a cached mismatch.
      // Invalidate only the entry used by this call: another concurrent call
      // may already have installed a newer certificate. The next attempt must
      // retrieve again; an unavailable endpoint stays retryable.
      if (fromCache) {
        if (cache.get(url.href) === cached) cache.delete(url.href);
        throw new Error("SNS certificate requires refresh");
      }
      throw new InvalidSnsMessageError("Invalid SNS signature");
    }
  };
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
