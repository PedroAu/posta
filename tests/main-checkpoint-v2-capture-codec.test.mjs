import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { canonicalRowV2 } from "../server/intake/authenticated-row-multiset-v2.mjs";
import { mainCaptureImageSqlV2, mainCaptureSizeSqlV2, decodeMainCaptureImageV2 } from "../server/intake/main-checkpoint-v2-capture-codec.mjs";

test("SQL capture builtins are innocuous with trusted_schema OFF and preserve V1 raw storage bytes", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA trusted_schema=OFF; CREATE TABLE t(value); CREATE TABLE recorded(image TEXT,size INTEGER)");
    for (const name of ["typeof", "hex", "json_array", "length", "coalesce"]) {
      assert.ok(db.prepare("PRAGMA function_list").all().some(fn => fn.name === name && fn.builtin === 1 && (fn.flags & 0x200000) !== 0), name);
    }
    const columns = [{ name: "value" }];
    db.exec(`CREATE TRIGGER capture AFTER INSERT ON t BEGIN INSERT INTO recorded VALUES(${mainCaptureImageSqlV2(columns, "NEW")},${mainCaptureSizeSqlV2(columns, "NEW")}); END`);
    db.exec("INSERT INTO t VALUES(NULL),(''),(x''),(0),(-9223372036854775808),(9223372036854775807),(CAST(x'ff0041' AS TEXT)),(x'ff0041'),('ação😀')");
    const physical = db.prepare("SELECT typeof(value) type,CAST(value AS BLOB) value FROM t").all();
    const captured = db.prepare("SELECT image,size FROM recorded").all();
    for (let i = 0; i < captured.length; i++) {
      const expected = canonicalRowV2([physical[i]]), actual = decodeMainCaptureImageV2(captured[i].image, 1, 1024);
      assert.deepEqual(actual, expected); assert.equal(captured[i].size, expected.length);
    }
    for (const real of ["1.5", "-0.0", "1e999", "-1e999"]) assert.throws(() => db.exec(`INSERT INTO t VALUES(${real})`), /unsupported checkpoint storage class/);
    assert.equal(db.prepare("SELECT count(*) n FROM t").get().n, physical.length);
    assert.equal(db.prepare("PRAGMA trusted_schema").get().trusted_schema, 0);
  } finally { db.close(); }
});
test("SQL capture chunks preserve maximum-width generated rows without UDFs or arity overflow", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const columns = Array.from({ length: 2000 }, (_, i) => ({ name: `c${i}` }));
    db.exec(`PRAGMA trusted_schema=OFF; CREATE TABLE t(${columns.map(column => `"${column.name}"`).join(",")}); CREATE TABLE recorded(image TEXT,size INTEGER)`);
    db.exec(`CREATE TRIGGER capture AFTER INSERT ON t BEGIN INSERT INTO recorded VALUES(${mainCaptureImageSqlV2(columns, "NEW")},${mainCaptureSizeSqlV2(columns, "NEW")}); END`);
    db.exec("INSERT INTO t(c0,c1999) VALUES(CAST(x'ff0041' AS TEXT),x'ff00')");
    const captured = db.prepare("SELECT * FROM recorded").get();
    const expected = canonicalRowV2(columns.map((_, i) => i === 0 ? { type: "text", value: Buffer.from([255, 0, 65]) } : i === 1999 ? { type: "blob", value: Buffer.from([255, 0]) } : { type: "null", value: null }));
    assert.deepEqual(decodeMainCaptureImageV2(captured.image, columns.length, 100000), expected); assert.equal(captured.size, expected.length);
  } finally { db.close(); }
});
test("capture decoder rejects invalid types, noncanonical JSON/hex, malformed shapes and size overrun", () => {
  for (const image of ['["real","302E30"]', '["null","00"]', '["blob","ff"]', '["blob","F"]', '["integer","3031"]', '["integer","39323233333732303336383534373735383038"]', '["text","00",0]', '[ "null",""]', '[]', '{}']) {
    assert.throws(() => decodeMainCaptureImageV2(image, 1, 1024));
  }
  assert.throws(() => decodeMainCaptureImageV2('["text","0001"]', 1, 17));
  assert.throws(() => decodeMainCaptureImageV2('["null",""]', 2, 1024));
});
test("SQL capture handles UPDATE OLD/NEW and DELETE at 2000 columns with trusted_schema OFF", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const columns = Array.from({ length: 2000 }, (_, i) => ({ name: `c${i}` }));
    db.exec(`PRAGMA trusted_schema=OFF; CREATE TABLE t(${columns.map(column => `"${column.name}"`).join(",")}); CREATE TABLE recorded(kind TEXT,image TEXT)`);
    db.exec(`CREATE TRIGGER capture_update AFTER UPDATE ON t BEGIN INSERT INTO recorded VALUES('old',${mainCaptureImageSqlV2(columns, "OLD")}); INSERT INTO recorded VALUES('new',${mainCaptureImageSqlV2(columns, "NEW")}); END; CREATE TRIGGER capture_delete AFTER DELETE ON t BEGIN INSERT INTO recorded VALUES('deleted',${mainCaptureImageSqlV2(columns, "OLD")}); END`);
    db.exec("INSERT INTO t(c0,c1999) VALUES(CAST(x'ff0041' AS TEXT),x'ff00'); UPDATE t SET c1999=x'0001'; DELETE FROM t");
    const records = db.prepare("SELECT * FROM recorded").all(); assert.deepEqual(records.map(row => row.kind), ["old", "new", "deleted"]);
    const images = records.map(row => decodeMainCaptureImageV2(row.image, 2000, 100000));
    assert.notDeepEqual(images[0], images[1]); assert.deepEqual(images[1], images[2]);
    assert.equal(db.prepare("PRAGMA trusted_schema").get().trusted_schema, 0);
  } finally { db.close(); }
});
test("a harmless application-defined builtin replacement stays unsafe inside SQL triggers while trusted_schema is OFF", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA trusted_schema=OFF; CREATE TABLE t(value); CREATE TABLE recorded(image)");
    db.function("hex", (_value) => "");
    db.exec(`CREATE TRIGGER capture AFTER INSERT ON t BEGIN INSERT INTO recorded VALUES(${mainCaptureImageSqlV2([{ name: "value" }], "NEW")}); END`);
    assert.throws(() => db.exec("INSERT INTO t VALUES('fixture')"), /unsafe use of hex/);
    assert.equal(db.prepare("SELECT count(*) n FROM t").get().n, 0);
    assert.equal(db.prepare("PRAGMA trusted_schema").get().trusted_schema, 0);
  } finally { db.close(); }
});
