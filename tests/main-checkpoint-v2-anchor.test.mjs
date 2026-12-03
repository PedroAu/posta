import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseMainCheckpointV2Anchor, canonicalMainCheckpointV2AnchorBytes, assertMainCheckpointV2AnchorBinding } from "../server/intake/main-checkpoint-v2-anchor.mjs";
const key = Buffer.alloc(32, 7), digest = "a".repeat(64);
function anchor() {
  return { protocol: "POSTA_INTAKE_MAIN_ANCHOR_V3", installationId: "i", tenantId: "t", storeId: "main", generationId: "g2", epochId: "e2", policyVersion: "p",
    mainPath: "/var/lib/posta-intake-coordinator/main.sqlite", mainDev: "1", mainIno: "2", integrityKeySha256: createHash("sha256").update(key).digest("hex"),
    genesis: { position: "0", version: "0", commitment: digest, snapshot: digest }, maxRows: 1000, maxBytes: 1000000, maxJournalEntries: 100,
    ownerEmail: "owner@example.invalid", checkpoint: { protocol: "POSTA_MAIN_MERKLE_V2", genesisRoot: digest, schemaHash: digest, indexCatalogHash: digest, migrationSealSha256: digest, migrationLinkSha256: digest } };
}
test("V3 canonical anchor binds checkpoint format, genesis root, immutable migration seal and inode/key", () => {
  const value = anchor(), bytes = canonicalMainCheckpointV2AnchorBytes(value), parsed = parseMainCheckpointV2Anchor(bytes);
  assert.deepEqual(canonicalMainCheckpointV2AnchorBytes(Object.fromEntries(Object.entries(value).reverse())), bytes);
  assert.equal(Object.isFrozen(parsed.checkpoint), true);
  assert.equal(assertMainCheckpointV2AnchorBinding(parsed, { mainDev: 1n, mainIno: 2n, integrityKey: key }), true);
  assert.throws(() => assertMainCheckpointV2AnchorBinding(parsed, { mainDev: 1n, mainIno: 3n, integrityKey: key }));
  assert.throws(() => assertMainCheckpointV2AnchorBinding(parsed, { mainDev: 1n, mainIno: 2n, integrityKey: Buffer.alloc(32) }));
});
test("V3 format parser rejects downgrade, aliases, duplicates, unknown fields and mixed genesis roots", () => {
  for (const change of [a => { a.protocol = "POSTA_INTAKE_MAIN_ANCHOR_V2"; }, a => { a.checkpoint.protocol = "POSTA_MAIN_MERKLE_V1"; },
    a => { a.checkpoint.genesisRoot = "b".repeat(64); }, a => { a.checkpoint.treeStoreHashOrSeal = digest; }, a => { delete a.checkpoint.migrationSealSha256; },
    a => { a.extra = true; }, a => { a.mainIno = "02"; }, a => { a.ownerEmail = "OWNER@example.invalid"; }]) {
    const value = anchor(); change(value); assert.throws(() => parseMainCheckpointV2Anchor(Buffer.from(JSON.stringify(value))));
  }
  const raw = JSON.stringify(anchor()).replace('"mainIno":"2"', '"mainIno":"2","mainIno":"3"');
  assert.throws(() => parseMainCheckpointV2Anchor(Buffer.from(raw)));
});
