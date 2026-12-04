import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_SQL } from "../server/migrations/0001-current-schema.mjs";

const expected = process.argv[2];
if (expected !== undefined && !/^[0-9a-f]{64}$/.test(expected)) {
  throw new Error("Expected digest must be 64 lowercase hexadecimal characters");
}

const candidates = [
  ["legacy-v0.sql", readFileSync(new URL("../tests/fixtures/legacy-v0.sql", import.meta.url), "utf8")],
  ["0001-current-schema.mjs", CURRENT_SCHEMA_SQL],
];

function catalogDigest(db) {
  const rows = db.prepare(
    "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name",
  ).all();
  const digest = createHash("sha256");
  for (const row of rows) {
    for (const value of [row.type, row.name, row.tbl_name, row.sql]) {
      const bytes = value === null ? Buffer.alloc(0) : Buffer.from(String(value), "utf8");
      const length = Buffer.alloc(8);
      length.writeBigUInt64BE(BigInt(bytes.length));
      digest.update(value === null ? "N" : "T");
      digest.update(length);
      digest.update(bytes);
    }
  }
  return { objects: rows.length, sha256: digest.digest("hex") };
}

for (const [candidate, sql] of candidates) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(sql);
    const result = catalogDigest(db);
    console.log(JSON.stringify({ candidate, sqlite: process.versions.sqlite, ...result,
      ...(expected === undefined ? {} : { matchesExpected: result.sha256 === expected }) }));
  } finally {
    db.close();
  }
}
