import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createNonceAllocator, envelopeAAD, openEnvelope, sealEnvelope } from "../server/intake/envelope.mjs";
import { encodeU64, MAX_U64 } from "../server/intake/u64.mjs";

const meta = { installationId: "test", tenantId: "tenant", generationId: "1", intentId: "id", kind: "event", keyId: "key", policyVersion: "1" };

test("nonce reservations are committed independently and never wrap", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const allocator = createNonceAllocator(db);
    const epoch = { installationId: "test", purpose: "spool", epochId: "epoch" };
    allocator.initialize({ ...epoch, prefix: Buffer.from([1, 2, 3, 4]) });
    assert.equal(allocator.reserve(epoch).subarray(4).readBigUInt64BE(), 0n);
    assert.equal(allocator.reserve(epoch).subarray(4).readBigUInt64BE(), 1n);
    db.prepare("UPDATE intake_nonce_epochs SET counter=?").run(encodeU64(MAX_U64));
    assert.equal(allocator.reserve(epoch).subarray(4).readBigUInt64BE(), MAX_U64);
    assert.throws(() => allocator.reserve(epoch), /unavailable/);
  } finally { db.close(); }
});

test("AES-GCM binds metadata and rejects tampering without leaking plaintext", () => {
  const key = Buffer.alloc(32, 5), nonce = Buffer.alloc(12, 7), plaintext = Buffer.from("synthetic-secret");
  const sealed = sealEnvelope({ meta, plaintext, key, nonce });
  assert.deepEqual(openEnvelope({ meta, ...sealed, key, nonce }), plaintext);
  assert.notDeepEqual(envelopeAAD(meta), envelopeAAD({ ...meta, tenantId: "other" }));
  assert.throws(() => openEnvelope({ meta: { ...meta, tenantId: "other" }, ...sealed, key, nonce }), /authentication failed/);
  const tag = Buffer.from(sealed.tag); tag[0] ^= 1;
  assert.throws(() => openEnvelope({ meta, ...sealed, tag, key, nonce }), /authentication failed/);
  for (const length of [0, 4, 8, 12, 15]) {
    assert.throws(() => openEnvelope({ meta, ...sealed, tag: sealed.tag.subarray(0, length), key, nonce }), /authentication failed/);
  }
});
