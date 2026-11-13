// Counter serialization for nonce allocation. This module alone does not reserve nonces.
export const MAX_U64 = (1n << 64n) - 1n;

export function encodeU64(value) {
  if (typeof value !== "bigint" || value < 0n || value > MAX_U64) {
    throw new RangeError("invalid u64");
  }
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(value);
  return bytes;
}

export function decodeU64(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 8) {
    throw new TypeError("invalid u64 bytes");
  }
  return Buffer.from(bytes).readBigUInt64BE();
}

export function parseU64Decimal(value) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new TypeError("invalid u64 decimal");
  }
  const parsed = BigInt(value);
  if (parsed > MAX_U64) throw new RangeError("invalid u64");
  return parsed;
}
