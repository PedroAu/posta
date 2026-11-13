// Synthetic test harness only. This module is not a receiver or production API.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdtempSync, openSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const PREFIX = "posta-spool-fixture-";
const DOMAIN = "posta/unsubscribe-dedup/v1";
// This in-process registry intentionally limits the harness to fixtures it created.
// It is not a cross-process fencing or production filesystem security mechanism.
const fixtures = new Map();
const capabilities = new WeakMap();
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fail = (condition, message = "invalid synthetic request") => {
  if (condition) throw new Error(message);
};
const nonempty = (v) => typeof v === "string" && v.length > 0;

// v1 frame: u32be byte length + bytes, repeated, beginning with versioned domain.
export function frame(...fields) {
  return Buffer.concat(fields.flatMap((value) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
    const size = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    return [size, bytes];
  }));
}

export function unsubscribeKey(key, installation, token) {
  fail(!Buffer.isBuffer(key) || key.length !== 32 || !nonempty(installation) ||
    !Buffer.isBuffer(token) || token.length === 0);
  return createHmac("sha256", key).update(frame(DOMAIN, installation, token)).digest("hex");
}

export function makeFixture() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), PREFIX)));
  const key = randomBytes(32);
  const folderStat = lstatSync(folder);
  fixtures.set(realpathSync(folder), { folderStat, files: new Map() });
  const capability = {
    key,
    dispose() {
      const fixture = fixtures.get(folder);
      // Never recursively remove a replacement directory.
      if (fixture && existsSync(folder)) {
        const current = lstatSync(folder);
        fail(!sameFile(current, fixture.folderStat) || !current.isDirectory(), "fixture directory changed");
        for (const name of ["spool.sqlite", "main.sqlite"]) {
          const path = join(folder, name);
          if (!existsSync(path)) continue;
          const stat = lstatSync(path);
          fail(!fixture.files.has(name) || !stat.isFile() || stat.nlink !== 1 ||
            !sameFile(stat, fixture.files.get(name)), "fixture file alias or replacement");
        }
        rmSync(folder, { recursive: true, force: true });
      }
      key.fill(0);
      fixtures.delete(folder);
    },
  };
  capabilities.set(capability, { spoolPath: join(folder, "spool.sqlite"), mainPath: join(folder, "main.sqlite") });
  return Object.freeze(capability);
}

// Explicitly test-only path access for controlled alias and privacy probes.
export function fixturePaths(fixture) {
  const paths = capabilities.get(fixture);
  fail(!paths, "invalid fixture capability");
  return { ...paths };
}

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

function validatePaths(spoolPath, mainPath) {
  fail(!spoolPath || !mainPath || !existsSync(dirname(spoolPath)));
  const folder = realpathSync(dirname(spoolPath));
  fail(dirname(folder) !== realpathSync(tmpdir()) || !basename(folder).startsWith(PREFIX));
  fail(realpathSync(dirname(mainPath)) !== folder || resolve(spoolPath) === resolve(mainPath));
  fail(basename(spoolPath) !== "spool.sqlite" || basename(mainPath) !== "main.sqlite");
  const fixture = fixtures.get(folder);
  fail(!fixture, "unregistered fixture");
  const currentFolder = lstatSync(folder);
  fail(!currentFolder.isDirectory() || !sameFile(currentFolder, fixture.folderStat), "fixture directory changed");
  // Files must be those exclusively created by this fixture, not aliases or replacements.
  for (const path of [spoolPath, mainPath]) {
    const expected = fixture.files.get(basename(path));
    if (!existsSync(path)) {
      fail(Boolean(expected), "fixture file missing");
      continue;
    }
    const current = lstatSync(path);
    fail(!expected || !current.isFile() || current.nlink !== 1 || !sameFile(current, expected) ||
      realpathSync(path) !== join(folder, basename(path)), "fixture file alias or replacement");
  }
  return fixture;
}

const SPOOL_SQL = `
  CREATE TABLE identity(installation TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version=1));
  CREATE TABLE intent(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE CHECK(length(id)>0),
    installation TEXT NOT NULL REFERENCES identity(installation), tenant TEXT NOT NULL CHECK(length(tenant)>0), recipient TEXT NOT NULL CHECK(length(recipient)>0), kind TEXT NOT NULL CHECK(kind IN ('unsubscribe','sns')),
    event_type TEXT NOT NULL CHECK((kind='sns' AND event_type IN ('notification','confirmation')) OR (kind='unsubscribe' AND event_type='unsubscribe')),
    dedup TEXT NOT NULL, payload_digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','applied','quarantine')),
    UNIQUE(installation,kind,dedup));
  CREATE TABLE conflict(seq INTEGER PRIMARY KEY AUTOINCREMENT, intent_id TEXT NOT NULL REFERENCES intent(id),
    observed_digest TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0 CHECK(resolved IN (0,1)));
`;
const MAIN_SQL = `
  CREATE TABLE identity(installation TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version=1));
  CREATE TABLE applied(installation TEXT NOT NULL REFERENCES identity(installation), intent_id TEXT NOT NULL, payload_digest TEXT NOT NULL,
    PRIMARY KEY(installation,intent_id));
  CREATE TABLE suppression(installation TEXT NOT NULL REFERENCES identity(installation), tenant TEXT NOT NULL, recipient TEXT NOT NULL,
    PRIMARY KEY(installation,tenant,recipient));
`;

function openOne(path, installation, schema, create, fixture) {
  const existed = existsSync(path);
  fail(!existed && !create, "fixture database missing");
  if (!existed) {
    const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
    fixture.files.set(basename(path), lstatSync(path));
  }
  const db = new DatabaseSync(path);
  try {
    const current = lstatSync(path);
    fail(!current.isFile() || current.nlink !== 1 || !sameFile(current, fixture.files.get(basename(path))), "fixture file changed during open");
    if (!existed) {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(schema);
        db.prepare("INSERT INTO identity VALUES(?,1)").run(installation);
        db.exec("COMMIT");
      } catch (err) { db.exec("ROLLBACK"); throw err; }
    }
    const rows = db.prepare("SELECT installation,version FROM identity").all();
    fail(rows.length !== 1 || rows[0].installation !== installation || rows[0].version !== 1,
      "fixture identity or version mismatch");
    db.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;");
    return db;
  } catch (err) { db.close(); throw err; }
}

export function openHarness({ fixture: capability, installation, create = false }) {
  fail(!nonempty(installation));
  const paths = capabilities.get(capability);
  fail(!paths, "invalid fixture capability");
  const { spoolPath, mainPath } = paths;
  const fixture = validatePaths(spoolPath, mainPath);
  // Do not accidentally create one database when reopening a partial pair.
  fail(existsSync(spoolPath) !== existsSync(mainPath), "fixture pair incomplete");
  const spool = openOne(spoolPath, installation, SPOOL_SQL, create, fixture);
  let main;
  try { main = openOne(mainPath, installation, MAIN_SQL, create, fixture); validatePaths(spoolPath, mainPath); }
  catch (err) { main?.close(); spool.close(); throw err; }
  return {
    close() { spool.close(); main.close(); },
    // Narrow, named test probes only; callers never receive database handles.
    inspect(name, id) {
      validatePaths(spoolPath, mainPath);
      const queries = {
        intentCount: [spool, "SELECT COUNT(*) AS n FROM intent"],
        conflictCount: [spool, "SELECT COUNT(*) AS n FROM conflict"],
        spoolIntegrity: [spool, "PRAGMA integrity_check"],
        mainIntegrity: [main, "PRAGMA integrity_check"],
        appliedCount: [main, "SELECT COUNT(*) AS n FROM applied"],
        suppressionCount: [main, "SELECT COUNT(*) AS n FROM suppression"],
        appliedDigest: [main, "SELECT payload_digest FROM applied"],
        intentState: [spool, "SELECT state FROM intent WHERE id=?"],
        suppressionRecipient: [main, "SELECT recipient FROM suppression"],
        suppressionTenants: [main, "SELECT tenant FROM suppression ORDER BY tenant"],
      };
      const entry = queries[name];
      fail(!entry, "unknown test probe");
      return name === "suppressionTenants" ? entry[0].prepare(entry[1]).all() : entry[0].prepare(entry[1]).get(...(name === "intentState" ? [id] : []));
    },
    injectFailure(name, id) {
      validatePaths(spoolPath, mainPath);
      if (name === "wrong-applied-digest") main.prepare("INSERT INTO applied VALUES(?,?,?)").run(installation, id, "wrong-digest");
      else if (name === "refuse-intent") spool.exec("CREATE TRIGGER refuse_intent BEFORE INSERT ON intent BEGIN SELECT RAISE(ABORT, 'controlled failure'); END;");
      else if (name === "invalid-state") spool.prepare("UPDATE intent SET state='unknown'").run();
      else if (name === "invalid-kind") spool.prepare("INSERT INTO intent(id,installation,tenant,kind,dedup,payload_digest,state) VALUES ('x','x','x','invalid','x','x','pending')").run();
      else if (name === "invalid-version") spool.exec("PRAGMA ignore_check_constraints=ON; UPDATE identity SET version=2;");
      else fail(true, "unknown fault injection");
    },
    record({ tenant, recipient, kind, topic, messageId, token, key, payload, inject, eventType }) {
      validatePaths(spoolPath, mainPath);
      fail(!nonempty(tenant) || !nonempty(recipient) || !Buffer.isBuffer(payload));
      fail(!["sns", "unsubscribe"].includes(kind));
      let dedup;
      if (kind === "sns") {
        fail(!nonempty(topic) || !nonempty(messageId) || !["notification", "confirmation"].includes(eventType));
        dedup = digest(frame("posta/sns/v1", installation, topic, messageId));
      } else { eventType = "unsubscribe"; dedup = unsubscribeKey(key, installation, token); }
      const payloadDigest = digest(payload);
      spool.exec("BEGIN IMMEDIATE");
      try {
        const old = spool.prepare("SELECT id,tenant,recipient,event_type,payload_digest FROM intent WHERE installation=? AND kind=? AND dedup=?")
          .get(installation, kind, dedup);
        if (old) {
          const blocked = spool.prepare("SELECT 1 FROM conflict WHERE intent_id=? AND resolved=0").get(old.id);
          if (blocked) { spool.exec("ROLLBACK"); return { accepted: false, conflict: true }; }
          if (old.payload_digest !== payloadDigest || old.tenant !== tenant || old.recipient !== recipient) {
            spool.prepare("INSERT INTO conflict(intent_id,observed_digest) VALUES(?,?)").run(old.id, payloadDigest);
            spool.exec("COMMIT");
            return { accepted: false, conflict: true };
          }
          spool.exec("COMMIT");
          return { accepted: true, duplicate: true, id: old.id };
        }
        const id = randomUUID();
        spool.prepare("INSERT INTO intent(id,installation,tenant,recipient,kind,event_type,dedup,payload_digest,state) VALUES(?,?,?,?,?,?,?,?,'pending')")
          .run(id, installation, tenant, recipient, kind, eventType, dedup, payloadDigest);
        if (inject === "before-spool-commit") throw new Error("injected failure");
        spool.exec("COMMIT");
        if (inject === "after-spool-commit") throw new Error("injected failure");
        return { accepted: true, duplicate: false, id };
      } catch (err) { if (spool.isTransaction) spool.exec("ROLLBACK"); throw err; }
    },
    replay(id, { recipient, inject } = {}) {
      validatePaths(spoolPath, mainPath);
      fail(!nonempty(id) || !nonempty(recipient));
      const row = spool.prepare("SELECT * FROM intent WHERE installation=? AND id=?").get(installation, id);
      fail(!row || row.state === "quarantine" || row.recipient !== recipient, "intent unavailable");
      fail(Boolean(spool.prepare("SELECT 1 FROM conflict WHERE intent_id=? AND resolved=0").get(id)), "intent conflict");
      if (row.state === "applied") return { applied: true, duplicate: true };
      main.exec("BEGIN IMMEDIATE");
      try {
        const old = main.prepare("SELECT payload_digest FROM applied WHERE installation=? AND intent_id=?").get(installation, id);
        if (old && old.payload_digest !== row.payload_digest) {
          main.exec("ROLLBACK");
          spool.prepare("UPDATE intent SET state='quarantine' WHERE id=?").run(id);
          return { applied: false, quarantine: true };
        }
        if (!old) {
          main.prepare("INSERT INTO applied VALUES(?,?,?)").run(installation, id, row.payload_digest);
          main.prepare("INSERT OR IGNORE INTO suppression VALUES(?,?,?)").run(installation, row.tenant, recipient);
        }
        if (inject === "before-main-commit") throw new Error("injected failure");
        main.exec("COMMIT");
      } catch (err) { if (main.isTransaction) main.exec("ROLLBACK"); throw err; }
      if (inject === "after-main-commit") throw new Error("injected failure");
      spool.exec("BEGIN IMMEDIATE");
      try {
        spool.prepare("UPDATE intent SET state='applied' WHERE id=? AND state='pending'").run(id);
        if (inject === "before-spool-commit") throw new Error("injected failure");
        spool.exec("COMMIT");
      } catch (err) { if (spool.isTransaction) spool.exec("ROLLBACK"); throw err; }
      if (inject === "after-spool-commit") throw new Error("injected failure");
      return { applied: true, duplicate: false };
    },
    clean() {
      validatePaths(spoolPath, mainPath);
      return spool.prepare("SELECT NOT EXISTS(SELECT 1 FROM intent WHERE state!='applied') AND NOT EXISTS(SELECT 1 FROM conflict WHERE resolved=0) AS clean").get().clean === 1;
    },
  };
}
