// Signature verification only. Transport must be supplied by a trusted composition.
// A PEM supplied by an untrusted receiver is not authenticated certificate origin;
// this module does not grant persistence, acknowledgement, or delivery permission.
import { verify, X509Certificate } from "node:crypto";
export class InvalidSnsMessageError extends Error {}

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

export function createSnsVerifierWithTransport({
  topicArn,
  region,
  fetchCertificate,
}) {
  if (typeof fetchCertificate !== "function") throw new Error("SNS certificate transport unavailable");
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

