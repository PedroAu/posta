import { createCipheriv, createDecipheriv } from "node:crypto";
import { decodeU64, encodeU64, MAX_U64 } from "./u64.mjs";
import { runIntakeTransaction } from "./transaction-runner.mjs";

// Internal primitives. The caller must own a private SQLite connection and
// establish the external key-attestation and filesystem fencing boundary.
export function frame(fields) {
  return Buffer.concat(fields.flatMap((field) => {
    if (typeof field !== "string" || !field.length || Buffer.byteLength(field) > 65536) throw new TypeError("invalid envelope metadata");
    const value = Buffer.from(field, "utf8");
    const size = Buffer.alloc(4);
    size.writeUInt32BE(value.length);
    return [size, value];
  }));
}

export function envelopeAAD(meta) {
  return frame(["posta/spool-envelope/v1", meta.installationId, meta.tenantId, meta.generationId, meta.intentId, meta.kind, meta.keyId, meta.policyVersion]);
}

export function createNonceAllocator(db, transactionRunner, schemaMode = "legacy") {
  if (!db || db.isTransaction !== false) throw new Error("nonce allocator requires independent transaction");
  if (!["legacy", "managed"].includes(schemaMode)) throw new Error("invalid nonce schema mode");
  if (schemaMode === "legacy") db.exec("CREATE TABLE IF NOT EXISTS intake_nonce_epochs (installation TEXT NOT NULL, purpose TEXT NOT NULL, epoch TEXT NOT NULL, prefix BLOB NOT NULL CHECK(length(prefix)=4), counter BLOB NOT NULL CHECK(length(counter)=8), exhausted INTEGER NOT NULL CHECK(exhausted IN (0,1)), PRIMARY KEY(installation,purpose,epoch))");
  function reserveInTransaction({ installationId, purpose, epochId }, transactionDb = db) {
    if (transactionDb.isTransaction !== true) throw new Error("nonce transaction unavailable");
    const row = transactionDb.prepare("SELECT prefix,counter,exhausted FROM intake_nonce_epochs WHERE installation=? AND purpose=? AND epoch=?").get(installationId, purpose, epochId);
    if (!row || row.exhausted !== 0 || row.prefix.length !== 4) throw new Error("nonce unavailable");
    const current = decodeU64(row.counter);
    const next = current === MAX_U64 ? current : current + 1n;
    const result = transactionDb.prepare("UPDATE intake_nonce_epochs SET counter=?,exhausted=? WHERE installation=? AND purpose=? AND epoch=? AND counter=? AND exhausted=0").run(encodeU64(next), current === MAX_U64 ? 1 : 0, installationId, purpose, epochId, row.counter);
    if (result.changes !== 1) throw new Error("nonce reservation conflict");
    return Buffer.concat([Buffer.from(row.prefix), encodeU64(current)]);
  }
  return {
    initialize({ installationId, purpose, epochId, prefix }) {
      if (!installationId || !purpose || !epochId || !(prefix instanceof Uint8Array) || prefix.length !== 4) throw new TypeError("invalid nonce epoch");
      runIntakeTransaction(db, transactionRunner, () => {
        db.prepare("INSERT INTO intake_nonce_epochs VALUES(?,?,?,?,?,0)").run(installationId, purpose, epochId, prefix, encodeU64(0n));
      });
    },
    reserve({ installationId, purpose, epochId }) {
      if (db.isTransaction !== false) throw new Error("nonce allocator requires independent transaction");
      return runIntakeTransaction(db, transactionRunner, () => reserveInTransaction({ installationId, purpose, epochId }));
    },
    // Internal composition only: the caller must own the active transaction.
    reserveInTransaction,
  };
}

export function sealEnvelope({ meta, plaintext, key, nonce }) {
  if (!(key instanceof Uint8Array) || key.length !== 32 || !(nonce instanceof Uint8Array) || nonce.length !== 12 || !(plaintext instanceof Uint8Array)) throw new TypeError("invalid envelope input");
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(envelopeAAD(meta));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext, tag: cipher.getAuthTag() };
}

export function openEnvelope({ meta, ciphertext, tag, key, nonce }) {
  try {
    if (!(key instanceof Uint8Array) || key.length !== 32 || !(nonce instanceof Uint8Array) || nonce.length !== 12 || !(tag instanceof Uint8Array) || tag.length !== 16 || !(ciphertext instanceof Uint8Array)) throw new Error("invalid");
    const cipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
    cipher.setAAD(envelopeAAD(meta));
    cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(ciphertext), cipher.final()]);
  } catch {
    throw new Error("envelope authentication failed");
  }
}
