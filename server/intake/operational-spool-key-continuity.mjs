// Local pilot verifier, deliberately unavailable in production and Lambda.
// Verified signatures are evidence only, not CAS, custody or writable authority.
import { KeyObject, randomBytes, verify } from "node:crypto";
import { types } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import {
  CONTINUITY_GATES,
  captureContinuityHeadRef,
  captureContinuityInterval,
  captureContinuityObservationPins,
  captureContinuityObserveRequest,
  continuityDigest,
  continuityObservationSigningBytes,
  continuitySha256,
  parseContinuityObservation,
} from "./spool-key-continuity-contract.mjs";

const pending = new WeakMap();
const unavailable = () => new Error("continuity observation unavailable");
function requirePilot() {
  if (
    process.env.NODE_ENV !== "test" ||
    process.env.POSTA_TEST_SLICE !== "1" ||
    process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined
  )
    throw unavailable();
}
export function beginContinuityObservation(options) {
  try {
    requirePilot();
    const fields = [
      "pins",
      "publicKey",
      "attemptId",
      "expectedHead",
      "timeoutMs",
    ];
    const input = capturePlainData(options, fields);
    if (Object.keys(input).length !== fields.length) throw unavailable();
    const pins = captureContinuityObservationPins(input.pins);
    const publicKey = input.publicKey;
    if (
      types.isProxy(publicKey) ||
      !(publicKey instanceof KeyObject) ||
      publicKey.type !== "public" ||
      publicKey.asymmetricKeyType !== "ed25519" ||
      continuitySha256(publicKey.export({ type: "spki", format: "der" })) !==
        pins.continuityKeySha256 ||
      !Number.isSafeInteger(input.timeoutMs) ||
      input.timeoutMs < 1 ||
      input.timeoutMs > 5000
    )
      throw unavailable();
    const expectedHead =
      input.expectedHead === null
        ? null
        : captureContinuityHeadRef(input.expectedHead);
    const request = captureContinuityObserveRequest({
      protocol: "POSTA_SPOOL_KEY_CONTINUITY_OBSERVE_V1",
      anchorSha256: pins.anchorSha256,
      challenge: randomBytes(32).toString("hex"),
      attemptId: input.attemptId,
    });
    const handle = Object.freeze({ request });
    pending.set(handle, {
      pins,
      publicKey,
      expectedHead,
      request,
      deadline: process.hrtime.bigint() + BigInt(input.timeoutMs) * 1000000n,
    });
    return handle;
  } catch {
    throw unavailable();
  }
}
export function finishContinuityObservation(
  handle,
  responseBytes,
  validityInterval,
) {
  const state = pending.get(handle);
  pending.delete(handle); // Consume even malformed, timed-out or now-forbidden calls.
  try {
    requirePilot();
    if (
      !state ||
      !Buffer.isBuffer(responseBytes) ||
      types.isProxy(responseBytes) ||
      responseBytes.length > 4096 ||
      responseBytes.buffer instanceof SharedArrayBuffer
    )
      throw unavailable();
    const bytes = Buffer.from(responseBytes),
      interval = captureContinuityInterval(validityInterval);
    const value = parseContinuityObservation(bytes),
      payload = value.payload;
    if (
      ["anchorSha256", "authorityDomainId", "continuityIncarnationId"].some(
        (key) => payload[key] !== state.pins[key],
      ) ||
      payload.challenge !== state.request.challenge ||
      payload.attemptId !== state.request.attemptId ||
      payload.requestSha256 !==
        continuityDigest("observation-request", state.request) ||
      (state.expectedHead !== null &&
        (payload.head?.revision !== state.expectedHead.revision ||
          payload.head?.digest !== state.expectedHead.digest)) ||
      Date.parse(payload.issuedAt) > interval.lowerMs ||
      Date.parse(payload.expiresAt) <= interval.upperMs ||
      !verify(
        null,
        continuityObservationSigningBytes(payload),
        state.publicKey,
        Buffer.from(value.signature, "base64url"),
      ) ||
      process.hrtime.bigint() >= state.deadline
    )
      throw unavailable();
    return Object.freeze({
      payload,
      responseSha256: continuitySha256(bytes),
      signatureVerified: true,
      challengeMatched: true,
      monotonicDeadlineMet: true,
      clockIntervalContained: true,
      gates: CONTINUITY_GATES,
    });
  } catch {
    throw unavailable();
  }
}
