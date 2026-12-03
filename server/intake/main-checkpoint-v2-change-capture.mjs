// Internal capture for a contained migration copy/private executor connection.
// No UDF is invoked by a trigger: trusted_schema stays OFF. The private
// executor's exact statement capability rejects direct access to these tables;
// Node22 has no native SQLite authorizer. Raw DB handles are outside this API.
import { createHash, randomBytes } from "node:crypto";
import { requireSynchronousGuard } from "./guard-result.mjs";
import { ROW_MULTISET_V2_SQL, assertPersistentRowMultisetSchemaV2 } from "./persistent-row-multiset-v2.mjs";
import { ORDERED_INDEX_V2_SQL, assertOrderedIndexSchemaV2 } from "./ordered-index-v2.mjs";
import { mainCaptureImageSqlV2, mainCaptureSizeSqlV2, decodeMainCaptureImageV2 } from "./main-checkpoint-v2-capture-codec.mjs";

const ledger = "posta_main_v2_changes", scopeTable = "posta_main_v2_capture_scope";
export const MAIN_CHANGE_CAPTURE_V2_SQL = `CREATE TABLE ${ledger}(seq INTEGER PRIMARY KEY,scope_nonce TEXT NOT NULL,schema_name TEXT NOT NULL CHECK(schema_name='main'),table_name TEXT NOT NULL,table_schema TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('insert','delete')),row_image TEXT NOT NULL,row_bytes INTEGER NOT NULL)`;
export const MAIN_CAPTURE_SCOPE_V2_SQL = `CREATE TABLE ${scopeTable}(singleton INTEGER PRIMARY KEY CHECK(singleton=1),scope_nonce TEXT NOT NULL,event_count INTEGER NOT NULL,byte_count INTEGER NOT NULL,max_changes INTEGER NOT NULL,max_bytes INTEGER NOT NULL,live INTEGER NOT NULL CHECK(live IN (0,1)))`;
export const MAIN_CAPTURE_TABLES_V2 = Object.freeze({ [ledger]: MAIN_CHANGE_CAPTURE_V2_SQL, [scopeTable]: MAIN_CAPTURE_SCOPE_V2_SQL });
const excluded = new Set([...Object.keys(MAIN_CAPTURE_TABLES_V2), "posta_freshness_head", "posta_freshness_log", ...Object.keys(ROW_MULTISET_V2_SQL), ...Object.keys(ORDERED_INDEX_V2_SQL)]);
const namePattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const fail = () => { throw new Error("Captura do checkpoint V2 indisponível."); };
const quote = value => { if (!namePattern.test(value)) fail(); return `"${value}"`; };
function catalog(db) {
  const rows = db.prepare("SELECT type,name,tbl_name,hex(CAST(sql AS BLOB)) sql FROM main.sqlite_schema ORDER BY CAST(type AS BLOB),CAST(name AS BLOB)").all();
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}
export function assertMainCaptureSchemaV2(db) {
  for (const [name, sql] of Object.entries(MAIN_CAPTURE_TABLES_V2)) if (db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='table' AND name=?").get(name)?.sql !== sql) fail();
}
export function installMainChangeCaptureV2(options) { return configure(options, true); }
export function openMainChangeCaptureV2(options) { return configure(options, false); }
function configure({ db, assertFence, maxChanges = 10000, maxBytes = 16777216 }, install) {
  if (!db || db.isTransaction !== true || typeof assertFence !== "function" ||
    ![maxChanges, maxBytes].every(n => Number.isSafeInteger(n) && n > 0)) fail();
  const fence = () => { requireSynchronousGuard(assertFence(), "Captura do checkpoint V2 indisponível."); if (db.isTransaction !== true) fail(); };
  let closed = false, active = null, expectedCatalog;
  const shapes = new Map();
  const check = () => {
    if (closed) fail(); fence();
    if (db.prepare("PRAGMA recursive_triggers").get().recursive_triggers !== 1 || db.prepare("PRAGMA trusted_schema").get().trusted_schema !== 0 || catalog(db) !== expectedCatalog) fail();
  };
  fence();
  if (Object.keys(ROW_MULTISET_V2_SQL).some(name => db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name=?").get(name))) assertPersistentRowMultisetSchemaV2(db);
  if (Object.keys(ORDERED_INDEX_V2_SQL).some(name => db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name=?").get(name))) assertOrderedIndexSchemaV2(db);
  if (install && db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name IN (?,?) OR name LIKE 'posta_v2_capture_%' LIMIT 1").get(ledger, scopeTable)) fail();
  // Each supported build must provide innocuous builtins. A user-defined
  // override is unsafe under OFF and SQLite will reject the trigger itself.
  for (const name of ["json_array", "typeof", "hex", "length", "coalesce"]) {
    if (!db.prepare("PRAGMA function_list").all().some(fn => fn.name === name && fn.builtin === 1 && (fn.flags & 0x200000) !== 0)) fail();
  }
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON");
  if (install) for (const sql of Object.values(MAIN_CAPTURE_TABLES_V2)) db.exec(sql);
  else assertMainCaptureSchemaV2(db);
  if (db.prepare(`SELECT 1 FROM ${ledger} LIMIT 1`).get() || db.prepare(`SELECT 1 FROM ${scopeTable} LIMIT 1`).get()) fail();
  const tables = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' ORDER BY name").all().map(row => row.name).filter(name => !excluded.has(name));
  const triggerNames = new Set();
  for (const table of tables) {
    quote(table);
    const columns = db.prepare(`PRAGMA main.table_xinfo(${quote(table)})`).all();
    if (!columns.length || columns.some(column => !namePattern.test(column.name) || ![0, 2, 3].includes(column.hidden))) fail();
    const tableSchema = createHash("sha256").update(JSON.stringify([table, columns, db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='table' AND name=?").get(table).sql])).digest("hex");
    shapes.set(table, { columns: columns.length, schema: tableSchema });
    const insert = alias => {
      const size = mainCaptureSizeSqlV2(columns, alias), image = mainCaptureImageSqlV2(columns, alias);
      // RAISE(ABORT), not a CHECK conflict policy: outer INSERT OR IGNORE /
      // REPLACE must never skip a budget failure or silently omit an event.
      return `SELECT CASE WHEN (SELECT count(*) FROM ${scopeTable} WHERE singleton=1 AND live=1)!=1 THEN RAISE(ABORT,'checkpoint capture scope unavailable') END;` +
        `SELECT CASE WHEN (SELECT event_count>=max_changes OR byte_count+${size}>max_bytes FROM ${scopeTable} WHERE singleton=1) THEN RAISE(ABORT,'checkpoint capture budget exceeded') END;` +
        `UPDATE ${scopeTable} SET event_count=event_count+1,byte_count=byte_count+${size} WHERE singleton=1;` +
        `INSERT INTO ${ledger}(seq,scope_nonce,schema_name,table_name,table_schema,kind,row_image,row_bytes) SELECT event_count,scope_nonce,'main','${table}','${tableSchema}','${alias === "OLD" ? "delete" : "insert"}',${image},${size} FROM ${scopeTable} WHERE singleton=1;`;
    };
    for (const [operation, body] of [["insert", insert("NEW")], ["delete", insert("OLD")], ["update", insert("OLD") + insert("NEW")]]) {
      const name = `posta_v2_capture_${operation}_${table}`;
      triggerNames.add(name);
      const sql = `CREATE TRIGGER ${quote(name)} AFTER ${operation.toUpperCase()} ON ${quote(table)} BEGIN ${body} END`;
      if (install) db.exec(sql);
      else if (db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) fail();
    }
  }
  if (db.prepare("SELECT name FROM main.sqlite_schema WHERE name LIKE 'posta_v2_capture_%'").all().some(row => !triggerNames.has(row.name))) fail();
  expectedCatalog = catalog(db); fence();
  return Object.freeze({
    begin() {
      check();
      if (active || db.prepare(`SELECT 1 FROM ${ledger} LIMIT 1`).get() || db.prepare(`SELECT 1 FROM ${scopeTable} LIMIT 1`).get()) fail();
      const scope = Object.freeze({}), nonce = randomBytes(32).toString("hex");
      db.prepare(`INSERT INTO ${scopeTable} VALUES(1,?,0,0,?,?,1)`).run(nonce, maxChanges, maxBytes);
      active = { scope, nonce }; return scope;
    },
    consume(scope) {
      check(); if (!active || active.scope !== scope) fail();
      const control = db.prepare(`SELECT * FROM ${scopeTable} WHERE singleton=1`).get();
      if (!control || control.live !== 1 || control.scope_nonce !== active.nonce || control.max_changes !== maxChanges || control.max_bytes !== maxBytes ||
        ![control.event_count, control.byte_count].every(value => Number.isSafeInteger(value) && value >= 0) || control.event_count > maxChanges || control.byte_count > maxBytes) fail();
      const changes = []; let bytes = 0;
      for (const event of db.prepare(`SELECT * FROM ${ledger} ORDER BY seq`).iterate()) {
        fence();
        const shape = shapes.get(event.table_name);
        if (!shape || event.schema_name !== "main" || event.table_schema !== shape.schema || event.scope_nonce !== active.nonce || event.seq !== changes.length + 1 ||
          !["insert", "delete"].includes(event.kind) || changes.length >= maxChanges || !Number.isSafeInteger(event.row_bytes) || event.row_bytes < 1 || event.row_bytes > maxBytes - bytes) fail();
        const row = decodeMainCaptureImageV2(event.row_image, shape.columns, maxBytes - bytes);
        if (row.length !== event.row_bytes) fail(); bytes += row.length;
        changes.push(Object.freeze({ table: event.table_name, kind: event.kind, row }));
      }
      if (changes.length !== control.event_count || bytes !== control.byte_count) fail();
      db.exec(`DELETE FROM ${ledger}; DELETE FROM ${scopeTable}`);
      check(); active = null; return Object.freeze(changes);
    },
    abort(scope) {
      if (closed || !active || active.scope !== scope) fail();
      try { fence(); db.prepare(`UPDATE ${scopeTable} SET live=0 WHERE singleton=1 AND scope_nonce=?`).run(active.nonce); } catch { /* no writes after fence loss */ }
      active = null;
      // Never erase evidence here. The caller must roll back its owning txn;
      // a pending scope/event prevents later admission even with an empty log.
    },
    close() {
      closed = true; shapes.clear();
      // Closure cannot commit or assume a fence after revocation. Removing only
      // the live SQL permit while still fenced blocks further raw-handle writes;
      // pending events stay for rollback/recovery, never silently consumed.
      if (active && db.isTransaction) { try { fence(); db.prepare(`UPDATE ${scopeTable} SET live=0 WHERE singleton=1 AND scope_nonce=?`).run(active.nonce); } catch { /* caller owns rollback/containment */ } }
      active = null;
    },
  });
}
