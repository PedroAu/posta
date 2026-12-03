import { InvalidSnsMessageError } from "../sns-verifier-core.mjs";
import { SNS_HTTP_ENVELOPE_BYTES, SNS_MESSAGE_BYTES } from "./sns-size-limits.mjs";
const MAX_ENVELOPE_BYTES = SNS_HTTP_ENVELOPE_BYTES;
const text = (value, limit) => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= limit;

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

