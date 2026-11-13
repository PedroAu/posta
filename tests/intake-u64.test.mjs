import test from "node:test";
import assert from "node:assert/strict";
import { decodeU64, encodeU64, MAX_U64, parseU64Decimal } from "../server/intake/u64.mjs";

test("u64 uses exact big-endian encoding across JS precision boundaries", () => {
  for (const n of [0n, (1n << 53n) - 1n, 1n << 53n, (1n << 63n) - 1n, 1n << 63n, MAX_U64]) {
    assert.equal(decodeU64(encodeU64(n)), n);
    assert.equal(parseU64Decimal(n.toString()), n);
  }
  assert.equal(encodeU64(1n).toString("hex"), "0000000000000001");
  assert.equal(encodeU64(MAX_U64).toString("hex"), "ffffffffffffffff");
});

test("u64 rejects lossy, noncanonical and out-of-range input", () => {
  for (const n of [-1n, MAX_U64 + 1n, 1, "1"]) assert.throws(() => encodeU64(n));
  for (const s of ["", "00", "-1", "+1", " 1", "1.0", (MAX_U64 + 1n).toString()]) assert.throws(() => parseU64Decimal(s));
  for (const value of [Buffer.alloc(7), Buffer.alloc(9), "00000000"]) assert.throws(() => decodeU64(value));
});
