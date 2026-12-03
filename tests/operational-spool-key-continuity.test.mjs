import test, { after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import {
  beginContinuityObservation as begin,
  finishContinuityObservation as finish,
} from "../server/intake/operational-spool-key-continuity.mjs";
import {
  canonicalContinuityObservationBytes as wire,
  canonicalContinuityBytes as C,
  continuityObservationSigningBytes as signing,
  continuityDigest as H,
  continuitySha256 as sha,
} from "../server/intake/spool-key-continuity-contract.mjs";

const prior = Object.fromEntries(
  ["NODE_ENV", "POSTA_TEST_SLICE", "AWS_LAMBDA_FUNCTION_NAME"].map((key) => [
    key,
    process.env[key],
  ]),
);
function pilot() {
  process.env.NODE_ENV = "test";
  process.env.POSTA_TEST_SLICE = "1";
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
}
pilot();
after(() => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
function fixture({
  timeoutMs = 5000,
  expectedHead = { revision: "2", digest: "a".repeat(64) },
  attemptId = null,
} = {}) {
  const keys = generateKeyPairSync("ed25519"),
    now = Date.now();
  const pins = {
    anchorSha256: "b".repeat(64),
    authorityDomainId: "domain",
    continuityIncarnationId: "incarnation",
    continuityKeySha256: sha(
      keys.publicKey.export({ type: "spki", format: "der" }),
    ),
  };
  const options = {
    pins,
    publicKey: keys.publicKey,
    expectedHead,
    timeoutMs,
    attemptId,
  };
  const interval = { lowerMs: now, upperMs: now + 1 };
  function payload(handle, patch = {}) {
    return {
      protocol: "POSTA_SPOOL_KEY_CONTINUITY_OBSERVATION_V1",
      request: "observe",
      authorityDomainId: "domain",
      continuityIncarnationId: "incarnation",
      anchorSha256: "b".repeat(64),
      challenge: handle.request.challenge,
      requestSha256: H("observation-request", handle.request),
      attemptId: handle.request.attemptId,
      view: "CURRENT_MATCH",
      head: { revision: "2", digest: "a".repeat(64) },
      checkpoint: { version: "0", digest: "c".repeat(64) },
      attemptStatus: attemptId === null ? "UNKNOWN" : "CONFIRMED",
      issuedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 1000).toISOString(),
      ...patch,
    };
  }
  function response(handle, patch = {}, privateKey = keys.privateKey) {
    const body = payload(handle, patch);
    return wire({
      payload: body,
      signature: sign(null, signing(body), privateKey).toString("base64url"),
    });
  }
  return { options, keys, interval, payload, response };
}

test("fresh signed evidence is immutable, one-shot and keeps all eight gates false", () => {
  const f = fixture(),
    a = begin(f.options),
    b = begin(f.options);
  assert.notEqual(a.request.challenge, b.request.challenge);
  assert.ok(Object.isFrozen(a.request));
  const bytes = f.response(a),
    result = finish(a, bytes, f.interval);
  assert.equal(result.signatureVerified, true);
  assert.equal(result.responseSha256, sha(bytes));
  assert.deepEqual(Object.values(result.gates), Array(8).fill(false));
  assert.ok(Object.isFrozen(result.payload.head));
  assert.throws(
    () => finish(a, bytes, f.interval),
    /continuity observation unavailable/,
  );
  assert.throws(() => finish({ ...b }, f.response(b), f.interval));
  assert.equal(finish(b, f.response(b), f.interval).signatureVerified, true);
});

test("new valid signatures cannot bypass identity, request, incarnation or expected-head binding", () => {
  const f = fixture();
  for (const patch of [
    { anchorSha256: "d".repeat(64) },
    { authorityDomainId: "other" },
    { continuityIncarnationId: "new-incarnation" },
    { challenge: "e".repeat(64) },
    { requestSha256: "f".repeat(64) },
    { attemptId: "00000000-0000-4000-8000-000000000001" },
    { head: { revision: "1", digest: "a".repeat(64) } },
    { head: { revision: "3", digest: "a".repeat(64) } },
    { head: { revision: "2", digest: "f".repeat(64) } },
  ]) {
    const handle = begin(f.options);
    assert.throws(() => finish(handle, f.response(handle, patch), f.interval));
    assert.throws(() => finish(handle, f.response(handle), f.interval));
  }
  const handle = begin(f.options);
  assert.throws(() =>
    finish(
      handle,
      f.response(handle, {}, generateKeyPairSync("ed25519").privateKey),
      f.interval,
    ),
  );
});

test("signed unavailable, pending, terminal and historical evidence cannot become an admission", () => {
  for (const view of ["UNKNOWN", "PENDING", "TERMINAL", "UNPROVISIONED"]) {
    const f = fixture({ expectedHead: null });
    const handle = begin(f.options),
      patch = { view };
    if (view === "UNKNOWN") {
      patch.head = null;
      patch.checkpoint = null;
    }
    if (view === "UNPROVISIONED")
      patch.head = { revision: "0", digest: "a".repeat(64) };
    const result = finish(handle, f.response(handle, patch), f.interval);
    assert.equal(result.payload.view, view);
    assert.equal(result.gates.admission, false);
  }
  const f = fixture({
      expectedHead: null,
      attemptId: "00000000-0000-4000-8000-000000000001",
    }),
    handle = begin(f.options);
  const result = finish(
    handle,
    f.response(handle, { view: "UNKNOWN" }),
    f.interval,
  );
  assert.equal(result.payload.attemptStatus, "CONFIRMED");
  assert.equal(result.gates.authorityCurrent, false);
});

test("clock bounds, TTL, malformed wire and malformed arguments consume handles", () => {
  const f = fixture();
  for (const patch of [
    { issuedAt: new Date(f.interval.lowerMs + 1).toISOString() },
    { expiresAt: new Date(f.interval.upperMs).toISOString() },
  ]) {
    const h = begin(f.options);
    assert.throws(() => finish(h, f.response(h, patch), f.interval));
    assert.throws(() => finish(h, f.response(h), f.interval));
  }
  for (const mutate of [
    (bytes) => Buffer.from(bytes.toString().trim()),
    (bytes) => Buffer.from(bytes.toString().replace(/\n$/, "\r\n")),
    (bytes) => Buffer.concat([bytes, Buffer.from(" ")]),
    () => Buffer.alloc(4097),
    (bytes) => bytes.toString(),
    (bytes) => new Proxy(bytes, {}),
  ]) {
    const h = begin(f.options),
      bytes = f.response(h);
    assert.throws(() => finish(h, mutate(bytes), f.interval));
    assert.throws(() => finish(h, bytes, f.interval));
  }
  for (const interval of [
    { lowerMs: 2, upperMs: 1 },
    { ...f.interval, extra: 1 },
    null,
  ]) {
    const h = begin(f.options);
    assert.throws(() => finish(h, f.response(h), interval));
    assert.throws(() => finish(h, f.response(h), f.interval));
  }
  for (const ttl of [5000, 5001]) {
    const h = begin(f.options),
      p = f.payload(h);
    p.expiresAt = new Date(Date.parse(p.issuedAt) + ttl).toISOString();
    // Use raw canonical payload: the sender codec also enforces TTL. Prove
    // this malformed-time envelope has a valid signature at the receiver.
    const signingBytes = Buffer.concat([
      Buffer.from("posta/spool-key-continuity/observation/ed25519/v1\n"),
      C(p),
    ]);
    const signature = sign(null, signingBytes, f.keys.privateKey);
    assert.equal(verify(null, signingBytes, f.keys.publicKey, signature), true);
    const bytes = C({ payload: p, signature: signature.toString("base64url") });
    if (ttl === 5000)
      assert.equal(finish(h, bytes, f.interval).signatureVerified, true);
    else assert.throws(() => finish(h, bytes, f.interval));
    assert.throws(() => finish(h, f.response(h), f.interval));
  }
});

test("no expiry extension or mutable-pin substitution; captured original pins are retained", async () => {
  const f = fixture({ timeoutMs: 1 }),
    h = begin(f.options),
    bytes = f.response(h);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.throws(() => finish(h, bytes, f.interval));
  const g = fixture(),
    handle = begin(g.options),
    response = g.response(handle);
  g.options.pins.authorityDomainId = "changed";
  g.options.expectedHead.revision = "999";
  assert.equal(
    finish(handle, response, g.interval).payload.authorityDomainId,
    "domain",
  );
});

test("production and Lambda are refused on begin and after a previously valid handle", () => {
  const f = fixture();
  for (const [key, value] of [
    ["NODE_ENV", "production"],
    ["POSTA_TEST_SLICE", "0"],
    ["AWS_LAMBDA_FUNCTION_NAME", "fixture-lambda"],
    ["AWS_LAMBDA_FUNCTION_NAME", ""],
  ]) {
    const h = begin(f.options),
      bytes = f.response(h);
    process.env[key] = value;
    try {
      assert.throws(() => begin(f.options));
      assert.throws(() => finish(h, bytes, f.interval));
    } finally {
      pilot();
    }
    assert.throws(() => finish(h, bytes, f.interval));
  }
  for (const patch of [
    { timeoutMs: 0 },
    { timeoutMs: 5001 },
    { timeoutMs: 1.5 },
    { challenge: "f".repeat(64) },
    { publicKey: f.keys.privateKey },
    { publicKey: new Proxy(f.keys.publicKey, {}) },
    { pins: { ...f.options.pins, continuityKeySha256: "f".repeat(64) } },
  ])
    assert.throws(() => begin({ ...f.options, ...patch }));
});
