// Internal guard for a connection exclusively owned by the V2 bootstrap. This
// prevents its exposed SQL interface from creating extra namespaces and fails
// closed if external code modifies the raw connection. It is not a sandbox for
// code retaining that raw connection, a SQLite authorizer, or host fencing.
const unsafeSql = /\b(?:ATTACH|DETACH|CREATE|DROP|ALTER|VACUUM|REINDEX|ANALYZE|TEMP|TEMPORARY|LOAD_EXTENSION|WRITABLE_SCHEMA)\b/i;

export function assertMainOnly(db) {
  const names = db.prepare("PRAGMA database_list").all().map((row) => row.name);
  if (!names.includes("main") || names.some((name) => name !== "main" && name !== "temp")) throw new Error("Namespace SQLite incompatível.");
  if (db.prepare("SELECT 1 FROM temp.sqlite_schema LIMIT 1").get()) throw new Error("Namespace SQLite incompatível.");
}

export function guardValidatedConnection(db) {
  let poisoned = false;
  let closed = false;
  function check() {
    if (poisoned || closed) throw new Error("Conexão validada indisponível.");
    try { assertMainOnly(db); }
    catch { poisoned = true; throw new Error("Conexão validada indisponível."); }
  }
  function validSql(sql) {
    // Runtime schema is immutable; migration uses its own connection. A
    // conservative lexical ban may reject harmless SQL containing these words
    // in literals/comments, which is preferable to admitting namespace DDL.
    if (typeof sql !== "string" || unsafeSql.test(sql)) throw new Error("Comando SQLite indisponível.");
  }
  function execute(stmt, method, args) {
    check();
    const result = stmt[method](...args);
    check();
    return result;
  }
  check();
  return Object.freeze({
    get isTransaction() { check(); return db.isTransaction; },
    exec(sql) { validSql(sql); check(); const result = db.exec(sql); check(); return result; },
    prepare(sql) {
      validSql(sql);
      check();
      const stmt = db.prepare(sql);
      check();
      return Object.freeze({
        get(...args) { return execute(stmt, "get", args); },
        all(...args) { return execute(stmt, "all", args); },
        run(...args) { return execute(stmt, "run", args); },
      });
    },
    close() { if (!closed) { closed = true; db.close(); } },
  });
}
