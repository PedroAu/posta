// Authenticated complete logical snapshot of a principal SQLite database.
// This is an internal primitive, not evidence of a trustworthy host, authority,
// external source coverage, physical durability, or permission to send.
import { createHmac } from "node:crypto";
import { requireSynchronousGuard } from "./guard-result.mjs";

const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const contextId = /^[A-Za-z0-9._-]{1,128}$/;
const journalTables = new Set(["posta_freshness_head", "posta_freshness_log"]);
const quoted = (name) => `"${name}"`;

function strictText(type, value) {
  if (type !== "text" || !(value instanceof Uint8Array) || value.byteLength > 1000000) throw new Error("checkpoint unavailable");
  const bytes = Buffer.from(value);
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (decoded.includes("\0") || !Buffer.from(decoded).equals(bytes)) throw new Error("checkpoint unavailable");
  return decoded;
}

/** Caller owns the transaction and must hold its fence for its entire use.
 * All main schema objects and every ordinary table row are covered, except the
 * freshness journal's rows (the executor authenticates those separately).
 * Dynamic identifiers are constrained to ASCII identifiers before quoting.
 * Maxima bound rows and bytes emitted; SQLite can sort before yielding a row.
 */
function* mainCommitmentSteps({ db, installationId, storeId, generationId, epochId, policyVersion, integrityKey, assertFence, maxRows, maxBytes }) {
  if (!db || db.isTransaction !== true || ![installationId, storeId, generationId, epochId, policyVersion].every((x) => typeof x === "string" && contextId.test(x)) || !(integrityKey instanceof Uint8Array) || integrityKey.byteLength !== 32 || typeof assertFence !== "function" || !Number.isSafeInteger(maxRows) || maxRows < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("checkpoint unavailable");
  const key = Buffer.from(integrityKey);
  const mac = createHmac("sha256", key);
  let used = 0;
  let count = 0;
  const fence = () => { requireSynchronousGuard(assertFence(), "checkpoint unavailable"); if (db.isTransaction !== true) throw new Error("checkpoint unavailable"); };
  const frame = (tag, value) => {
    const data = Buffer.from(value);
    if (data.length > 0xffffffff || used + 5 + data.length > maxBytes) throw new Error("checkpoint capacity exceeded");
    const header = Buffer.allocUnsafe(5); header.writeUInt8(tag, 0); header.writeUInt32BE(data.length, 1);
    mac.update(header).update(data); used += 5 + data.length;
  };
  const cell = (type, value) => {
    if (type === "null" && value === null) return frame(0, Buffer.alloc(0));
    if (!(value instanceof Uint8Array)) throw new Error("checkpoint unavailable");
    const tags = { text: 1, blob: 2, integer: 3 };
    if (!Object.hasOwn(tags, type)) throw new Error("checkpoint unavailable");
    frame(tags[type], value);
  };
  try {
    fence();
    const databases = db.prepare("PRAGMA database_list").all();
    if (databases.some((row) => !["main", "temp"].includes(row.name)) || db.prepare("SELECT 1 FROM temp.sqlite_schema LIMIT 1").get()) throw new Error("checkpoint unavailable");
    const integrity = db.prepare("PRAGMA main.integrity_check(1)").all();
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== "ok") throw new Error("checkpoint unavailable");
    frame(7, Buffer.from("posta/main-checkpoint/v1"));
    for (const value of [installationId, storeId, generationId, epochId, policyVersion]) frame(8, Buffer.from(value));
    const schema = db.prepare("SELECT typeof(type) tt,CAST(type AS BLOB) tv,typeof(name) nt,CAST(name AS BLOB) nv,typeof(tbl_name) bt,CAST(tbl_name AS BLOB) bv,typeof(sql) st,CAST(sql AS BLOB) sv FROM main.sqlite_schema ORDER BY CAST(type AS BLOB),CAST(name AS BLOB),CAST(tbl_name AS BLOB),CAST(sql AS BLOB)").all();
    const tableNames = [];
    for (const row of schema) {
      fence();
      const type = strictText(row.tt, row.tv);
      const name = strictText(row.nt, row.nv);
      const table = strictText(row.bt, row.bv);
      if (!["table", "index", "trigger", "view"].includes(type) || !identifier.test(name) || !identifier.test(table)) throw new Error("checkpoint unavailable");
      if (row.st !== "null") strictText(row.st, row.sv);
      frame(4, Buffer.from("schema"));
      for (const [t, v] of [[row.tt, row.tv], [row.nt, row.nv], [row.bt, row.bv], [row.st, row.sv]]) cell(t, v);
      if (type === "table" && !journalTables.has(name)) tableNames.push(name);
    }
    if (!tableNames.includes("jobs") || !tableNames.includes("contacts") || !tableNames.includes("suppressions") || !tableNames.includes("intake_replay_applied")) throw new Error("checkpoint unavailable");
    for (const name of tableNames.sort()) {
      fence();
      const columns = db.prepare(`PRAGMA main.table_xinfo(${quoted(name)})`).all();
      // table_xinfo marks ordinary columns as 0 and generated VIRTUAL/STORED
      // columns as 2/3. Include generated values as well as their expressions
      // in the authenticated schema; hidden virtual-table columns (1) remain
      // unsupported. Previously all generated columns were rejected, making
      // the current campaign-revision schema impossible to checkpoint.
      if (!columns.length || columns.some((column) => typeof column.name !== "string" || !identifier.test(column.name) || ![0, 2, 3].includes(column.hidden))) throw new Error("checkpoint unavailable");
      const names = columns.map((column) => quoted(column.name));
      const projection = names.flatMap((column, i) => [`typeof(${column}) AS t${i}`, `CAST(${column} AS BLOB) AS v${i}`]).join(",");
      const ordering = names.flatMap((column) => [`typeof(${column}) COLLATE BINARY`, `CAST(${column} AS BLOB)`]).join(",");
      frame(5, Buffer.from(name));
      let rows = 0;
      for (const row of db.prepare(`SELECT ${projection} FROM main.${quoted(name)} ORDER BY ${ordering}`).iterate()) {
        if (++count > maxRows) throw new Error("checkpoint capacity exceeded");
        fence(); frame(6, Buffer.alloc(0));
        for (let i = 0; i < names.length; i++) cell(row[`t${i}`], row[`v${i}`]);
        rows++;
        // The caller still owns the transaction and exclusive fence. Yielding
        // never permits access to this private connection by another writer.
        if (count % 256 === 0) { yield; fence(); }
      }
      frame(9, Buffer.from(String(rows)));
    }
    fence();
    return Object.freeze({ version: 1, commitment: mac.digest("hex"), clean: false });
  } catch { throw new Error("checkpoint unavailable"); }
  finally { key.fill(0); }
}

// Preserve the original synchronous API and byte-for-byte v1 commitment.
export function computeMainCommitment(options) {
  const steps = mainCommitmentSteps(options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

// This only makes row framing cooperative. SQLite integrity checking, schema
// reads and sorting may still block. The caller must own the private connection
// and hold the same real fence throughout every yield, including commit.
export async function computeMainCommitmentAsync(options) {
  const steps = mainCommitmentSteps(options);
  try {
    let step = steps.next();
    while (!step.done) {
      await new Promise(resolve => setImmediate(resolve));
      step = steps.next();
    }
    return step.value;
  } finally { steps.return(); }
}
