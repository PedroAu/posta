import { DatabaseSync } from "node:sqlite";

export const CURRENT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tenants(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  demo INTEGER NOT NULL DEFAULT 0,
  settings TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL REFERENCES tenants(id),
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  password TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY,
  user TEXT NOT NULL REFERENCES users(id),
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS entities(
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL REFERENCES tenants(id),
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS entity_scope ON entities(tenant,kind);
CREATE TABLE IF NOT EXISTS contacts(
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL REFERENCES tenants(id),
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  tag TEXT NOT NULL,
  status TEXT NOT NULL,
  consent INTEGER NOT NULL,
  source TEXT NOT NULL,
  created TEXT NOT NULL,
  UNIQUE(tenant,email)
);
CREATE TABLE IF NOT EXISTS suppressions(
  tenant TEXT NOT NULL,
  email TEXT NOT NULL,
  created TEXT NOT NULL,
  PRIMARY KEY(tenant,email)
);
CREATE TABLE IF NOT EXISTS jobs(
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  campaign TEXT NOT NULL,
  contact TEXT NOT NULL,
  email TEXT NOT NULL,
  status TEXT NOT NULL,
  mode TEXT NOT NULL,
  html TEXT NOT NULL,
  subject TEXT NOT NULL,
  sender TEXT NOT NULL,
  reply_to TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  provider_id TEXT,
  error TEXT,
  created TEXT NOT NULL,
  UNIQUE(campaign,contact,mode)
);
CREATE INDEX IF NOT EXISTS job_scope ON jobs(tenant,status);
CREATE TABLE IF NOT EXISTS meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS provider_events(
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  type TEXT NOT NULL,
  created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS job_feedback(
  job TEXT PRIMARY KEY REFERENCES jobs(id),
  status TEXT NOT NULL,
  created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS job_provider ON jobs(provider_id);
`;

function pragma(db, name, value) {
  return db.prepare(`PRAGMA ${name}("${value.replaceAll('"', '""')}")`).all();
}

function tableContract(db, table) {
  const columns = pragma(db, "table_xinfo", table).map(
    ({ name, type, notnull, dflt_value, pk, hidden }) => ({
      name, type: type.toUpperCase(), notnull, dflt_value, pk, hidden,
    }),
  );
  const foreignKeys = pragma(db, "foreign_key_list", table)
    .map(({ table: target, from, to, on_update, on_delete, match, id, seq }) => ({
      target, from, to, on_update, on_delete, match, id, seq,
    }));
  const indexes = pragma(db, "index_list", table).map((index) => ({
    unique: index.unique,
    origin: index.origin,
    partial: index.partial,
    columns: pragma(db, "index_xinfo", index.name)
      .filter((entry) => entry.key)
      .map(({ name, desc, coll }) => ({ name, desc, coll })),
  }));
  return { columns, foreignKeys, indexes };
}

function indexesMatch(actual, expected, allowMissing) {
  const remaining = expected.map((index) => ({ index, matched: false }));
  for (const index of actual) {
    const match = remaining.find((item) =>
      !item.matched && JSON.stringify(item.index) === JSON.stringify(index),
    );
    if (!match) return false;
    match.matched = true;
  }
  return remaining.every(({ index, matched }) =>
    matched || (allowMissing && index.origin === "c"),
  );
}

// Admit only the DDL that the baseline itself generates. Whitespace and keyword
// case are immaterial; unknown syntax is rejected rather than guessed equivalent.
function ddlTokens(sql) {
  const tokens = [];
  const matcher = /\s+|[A-Za-z_][A-Za-z_0-9]*|[0-9]+|[(),.;]/gy;
  let offset = 0;
  while (offset < sql.length) {
    matcher.lastIndex = offset;
    const token = matcher.exec(sql);
    if (!token) throw new Error("Schema legado incompatível com baseline: DDL não reconhecida");
    offset = matcher.lastIndex;
    if (!/^\s+$/.test(token[0])) tokens.push(token[0].toUpperCase());
  }
  if (tokens.at(-1) === ";") tokens.pop();
  return JSON.stringify(tokens);
}

// Autoindexes have no SQL text and are checked through PRAGMA index_list.
// All other schema objects must match the baseline, including SQLite internal
// tables such as sqlite_sequence that the baseline does not create.
const APPLICATION_OBJECTS = "NOT (type='index' AND sql IS NULL AND substr(name,1,17)='sqlite_autoindex_')";

export function assertBaselineCompatible(db, { allowMissing = false } = {}) {
  const reference = new DatabaseSync(":memory:");
  try {
    reference.exec(CURRENT_SCHEMA_SQL);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' LIMIT 1").get()) {
      throw new Error("Schema legado incompatível com baseline: triggers desconhecidas");
    }
    const expectedObjects = reference.prepare(
      `SELECT type,name,sql FROM sqlite_master WHERE ${APPLICATION_OBJECTS} ORDER BY type,name`,
    ).all();
    const expectedByName = new Map(expectedObjects.map((object) => [object.name, object]));
    const actualObjects = db.prepare(
      `SELECT type,name,sql FROM sqlite_master WHERE ${APPLICATION_OBJECTS} ORDER BY type,name`,
    ).all();
    for (const object of actualObjects) {
      // The ledger is handled by the migration runner, not by the baseline.
      if (object.type === "table" && object.name === "schema_migrations") continue;
      const expected = expectedByName.get(object.name);
      if (!expected || object.type !== expected.type) {
        throw new Error(`Schema legado incompatível com baseline: objeto desconhecido ${object.name}`);
      }
      if (object.type === "table" && /\bCHECK\s*\(/i.test(object.sql)) {
        throw new Error(`Schema legado incompatível com baseline: CHECK desconhecido em ${object.name}`);
      }
      if (ddlTokens(object.sql) !== ddlTokens(expected.sql)) {
        throw new Error(`Schema legado incompatível com baseline: ${object.name} (DDL divergente)`);
      }
    }
    const tables = reference.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    ).all();
    for (const { name } of tables) {
      const existing = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
      ).get(name);
      if (!existing && allowMissing) continue;
      if (existing && /\bCHECK\s*\(/i.test(existing.sql)) {
        throw new Error(`Schema legado incompatível com baseline: CHECK desconhecido em ${name}`);
      }
      const expected = tableContract(reference, name);
      const actual = tableContract(db, name);
      if (
        JSON.stringify(actual.columns) !== JSON.stringify(expected.columns) ||
        JSON.stringify(actual.foreignKeys) !== JSON.stringify(expected.foreignKeys) ||
        !indexesMatch(actual.indexes, expected.indexes, allowMissing)
      ) {
        throw new Error(`Schema legado incompatível com baseline: ${name}`);
      }
    }
  } finally {
    reference.close();
  }
}

export default {
  id: "0001",
  name: "current-schema-baseline",
  description:
    "Materializa de forma idempotente o schema legado atual sem alterar gates de envio.",
  reversible: false,
  preflight(db) {
    assertBaselineCompatible(db, { allowMissing: true });
  },
  validateSchema(db) {
    assertBaselineCompatible(db);
  },
  up(db) {
    assertBaselineCompatible(db, { allowMissing: true });
    db.exec(CURRENT_SCHEMA_SQL);
    assertBaselineCompatible(db);
  },
};
