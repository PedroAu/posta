// Internal domain coordinator for the future dedicated receiver. This module
// does not establish a real fence, filesystem isolation, token-index authority,
// or HTTP ACK. Its dependencies are trusted composition, never HTTP inputs.
// Do not connect it to public traffic until ADR-012/014/015 are satisfied.
import { createHash } from "node:crypto";
import { InvalidSnsMessageError } from "../ses-events.mjs";
import { SNS_HTTP_ENVELOPE_BYTES, SNS_MESSAGE_BYTES } from "./sns-size-limits.mjs";

const MAX_ENVELOPE_BYTES = SNS_HTTP_ENVELOPE_BYTES;
const MAX_REFERENCE_BYTES = 16384;
const text = (value, limit) => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= limit;

function sync(value) {
  if (value && typeof value.then === "function") throw new Error("intake dependency unavailable");
  return value;
}

function digest(bytes) { return createHash("sha256").update(bytes).digest(); }

// Copy only signed fields and signature evidence before the async verifier is
// invoked, preventing a mutable input from changing between verification and
// persistence. String values are retained exactly; this is not a substitute
// for preserving certificate history and re-verification during replay.
export function notificationEvidence(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw new InvalidSnsMessageError("invalid SNS envelope");
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (Reflect.ownKeys(descriptors).some((key) => typeof key !== "string" || !("value" in descriptors[key]))) throw new InvalidSnsMessageError("invalid SNS envelope");
  // Administrative subscription confirmation requires a separate reviewed
  // path and must remain retryable until that path exists; do not fetch URLs.
  if (descriptors.Type?.value === "SubscriptionConfirmation") throw new Error("SNS confirmation unavailable");
  const names = ["Type", "Message", "MessageId", "Timestamp", "TopicArn", "SignatureVersion", "Signature", "SigningCertURL"];
  if (Object.hasOwn(descriptors, "Subject")) names.push("Subject");
  const copy = {};
  for (const name of names) {
    const value = descriptors[name]?.value;
    // An explicitly present Subject may be empty; its presence and exact
    // contents still participate in the signature.
    if (name === "Subject" ? typeof value !== "string" || Buffer.byteLength(value) > MAX_ENVELOPE_BYTES : !text(value, MAX_ENVELOPE_BYTES)) throw new InvalidSnsMessageError("invalid SNS envelope");
    copy[name] = value;
  }
  if (copy.Type !== "Notification" || !["1", "2"].includes(copy.SignatureVersion)) throw new InvalidSnsMessageError("invalid SNS envelope");
  if (Buffer.byteLength(copy.Message) > SNS_MESSAGE_BYTES) throw new InvalidSnsMessageError("invalid SNS envelope");
  const bytes = Buffer.from(JSON.stringify({ version: 1, envelope: copy }));
  if (bytes.length > MAX_ENVELOPE_BYTES) throw new InvalidSnsMessageError("invalid SNS envelope");
  return { copy: Object.freeze(copy), bytes };
}

/**
 * Creates domain operations for a trusted, private composition. `barrier` must
 * hold the global exclusion across the complete operation; `resolveToken` must
 * consult a validated frozen index and return a stable opaque dedup identity and
 * canonical encrypted-reference bytes. This module cannot attest either claim.
 * Results are internal diagnostics, not receipts or permission to return HTTP 2xx.
 */
export function createIntakeCoordinatorCore({ barrier, spoolStore, proof, resolveToken, verifySns }) {
  if (typeof barrier?.withAttempt !== "function" || typeof spoolStore?.persist !== "function" || proof == null || typeof resolveToken !== "function" || typeof verifySns !== "function") throw new Error("invalid intake composition");
  let closed = false;
  function requireOpen() { if (closed) throw new Error("intake unavailable"); }
  function persist(intent) {
    const result = sync(spoolStore.persist(intent));
    if (!result || !["persisted", "duplicate"].includes(result.status)) throw new Error("intake unavailable");
    // Never expose IDs or protected reference material in an HTTP result.
    return Object.freeze({ status: result.status, httpAcknowledgementPermitted: false });
  }
  function submitUnsubscribe(token) {
    requireOpen();
    if (!text(token, 1024)) throw new Error("invalid token");
    return sync(barrier.withAttempt({ proof, scope: "unsubscribe" }, ({ assertFence }) => {
      requireOpen();
      if (typeof assertFence !== "function") throw new Error("intake unavailable");
      assertFence();
      const result = sync(resolveToken(token));
      if (!result || !text(result.deliveryId, 1024) || !(result.reference instanceof Uint8Array) || result.reference.byteLength < 1 || result.reference.byteLength > MAX_REFERENCE_BYTES) throw new Error("intake unavailable");
      const plaintext = Buffer.from(result.reference);
      const stored = persist({ kind: "unsubscribe", deliveryFields: [result.deliveryId], verifiedDigest: digest(plaintext), plaintext });
      assertFence();
      return stored;
    }));
  }
  async function submitSns(input) {
    requireOpen();
    const { copy, bytes } = notificationEvidence(input);
    // Validating the signature can require network I/O. It occurs before the
    // synchronous fenced section; any error is propagated without persistence.
    // createSnsVerifier returns undefined only after successful verification;
    // all other return values are outside its contract and fail closed.
    if (await verifySns(copy) !== undefined) throw new Error("SNS verification unavailable");
    requireOpen();
    return sync(barrier.withAttempt({ proof, scope: "sns" }, ({ assertFence }) => {
      requireOpen();
      if (typeof assertFence !== "function") throw new Error("intake unavailable");
      assertFence();
      const stored = persist({ kind: "sns", deliveryFields: [copy.TopicArn, copy.MessageId], verifiedDigest: digest(bytes), plaintext: bytes });
      assertFence();
      return stored;
    }));
  }
  function close() { closed = true; }
  return Object.freeze({ submitUnsubscribe, submitSns, close });
}
