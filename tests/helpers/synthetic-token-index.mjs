// Test harness only: not an ingress receiver, operational index or key store.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const capabilities = new WeakMap();
const fail = (condition, message = "invalid synthetic index") => { if (condition) throw new Error(message); };
const digest = (data) => createHash("sha256").update(data).digest("hex");
const field = (value) => typeof value === "string" && value.length > 0;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;

// Frame v1: each field is encoded as u32 big-endian byte length then bytes.
export function tokenFrame(installation, token) {
  fail(!field(installation) || !Buffer.isBuffer(token) || token.length === 0);
  return Buffer.concat([Buffer.from("posta/token-lookup/v1"), Buffer.from(installation), token].flatMap((v) => {
    const n = Buffer.alloc(4); n.writeUInt32BE(v.length); return [n, v];
  }));
}
export function tokenLookup(key, installation, token) {
  fail(!Buffer.isBuffer(key) || key.length !== 32);
  return createHmac("sha256", key).update(tokenFrame(installation, token)).digest("hex");
}

function registered(capability) {
  const state = capabilities.get(capability);
  fail(!state || !existsSync(state.dir), "invalid fixture capability");
  const stat = lstatSync(state.dir);
  fail(!stat.isDirectory() || !same(stat, state.dirStat), "fixture directory changed");
  return state;
}
function safeFile(state, name, mayBeMissing = false) {
  const path = join(state.dir, name);
  if (!existsSync(path)) { fail(!mayBeMissing || state.files.has(name), "fixture file missing"); return path; }
  const stat = lstatSync(path);
  fail(!stat.isFile() || stat.nlink !== 1 || !state.files.has(name) || !same(stat, state.files.get(name)), "fixture file changed");
  return path;
}
function createFile(state, name) {
  const path = safeFile(state, name, true);
  fail(existsSync(path), "fixture file already exists");
  const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  closeSync(fd); state.files.set(name, lstatSync(path)); return path;
}
function syncPath(path, directory = false) {
  const fd = openSync(path, directory ? constants.O_RDONLY : constants.O_RDWR);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function rowDigest(header, entries) { return digest(JSON.stringify([header, entries])); }
function mapEntry(job) { return [job.lookup, job.tenant, job.job, job.contact, job.recipient, job.mode]; }
function keyVerifier(key, installation) { return createHmac("sha256", key).update(tokenFrame(installation, Buffer.from("fixture-key-verifier"))).digest("hex"); }
function readIndex(path, expectedInstallation, expectedGeneration, expectedKeyId, key) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    fail(db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok", "index integrity failed");
    const headers = db.prepare("SELECT version,installation,generation,key_id,cut_id,count,state,verifier,digest FROM header").all();
    fail(headers.length !== 1, "invalid header");
    const h = headers[0];
    fail(h.version !== 1 || h.installation !== expectedInstallation || h.generation !== expectedGeneration || h.key_id !== expectedKeyId || h.state !== "ready" || h.verifier !== keyVerifier(key, expectedInstallation), "index identity mismatch");
    const entries = db.prepare("SELECT lookup,tenant,job,contact,recipient,mode FROM entry ORDER BY lookup").all().map(mapEntry);
    const header = [h.version, h.installation, h.generation, h.key_id, h.cut_id, h.count, h.state, h.verifier];
    fail(entries.length !== h.count || rowDigest(header, entries) !== h.digest, "index digest mismatch");
    return { header: h, entries };
  } finally { db.close(); }
}

export function makeTokenFixture(installation) {
  fail(!field(installation));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "posta-token-index-")));
  const state = { dir, dirStat: lstatSync(dir), files: new Map(), installation };
  const cap = Object.freeze({}); capabilities.set(cap, state);
  const sourcePath = createFile(state, "source.sqlite");
  const db = new DatabaseSync(sourcePath);
  try { db.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,contact TEXT NOT NULL,mode TEXT NOT NULL,eligible INTEGER NOT NULL); CREATE TABLE contacts(id TEXT PRIMARY KEY,tenant TEXT NOT NULL); CREATE TABLE historical_recipients(job_id TEXT PRIMARY KEY,recipient TEXT NOT NULL);"); }
  finally { db.close(); }
  return cap;
}

// Synthetic source values only; token bytes stay in the calling test's memory.
export function addSyntheticJob(cap, { job, tenant, contact, recipient, mode = "real", eligible = true }) {
  const s = registered(cap); fail(![job, tenant, contact, recipient, mode].every(field) || !["real", "simulated"].includes(mode));
  const db = new DatabaseSync(safeFile(s, "source.sqlite"));
  try { db.exec("BEGIN IMMEDIATE"); db.prepare("INSERT OR IGNORE INTO contacts VALUES(?,?)").run(contact, tenant); db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?)").run(job, tenant, contact, mode, eligible ? 1 : 0); db.prepare("INSERT INTO historical_recipients VALUES(?,?)").run(job, recipient); db.exec("COMMIT"); }
  catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; }
  finally { db.close(); }
}

// Fixture-only fault injection: represent a historical reference that cannot be resolved.
export function removeSyntheticHistoricalRecipient(cap, job) {
  const s = registered(cap); fail(!field(job));
  const db = new DatabaseSync(safeFile(s, "source.sqlite"));
  try { fail(db.prepare("DELETE FROM historical_recipients WHERE job_id=?").run(job).changes !== 1); }
  finally { db.close(); }
}

export function publishGeneration(cap, { generation, keyId, key, cutId, tokens, expectedCount, inject, lookup = tokenLookup }) {
  const s = registered(cap);
  fail(![generation, keyId, cutId].every(field) || !Buffer.isBuffer(key) || key.length !== 32 || !(tokens instanceof Map) || !Number.isSafeInteger(expectedCount));
  const source = new DatabaseSync(safeFile(s, "source.sqlite"), { readOnly: true });
  let jobs;
  try {
    source.exec("BEGIN");
    jobs = source.prepare("SELECT j.id AS job,j.tenant,j.contact,h.recipient,j.mode,c.tenant AS contact_tenant FROM jobs j LEFT JOIN contacts c ON c.id=j.contact LEFT JOIN historical_recipients h ON h.job_id=j.id WHERE j.eligible=1 AND j.mode='real' ORDER BY j.id").all();
    source.exec("COMMIT");
  } finally { source.close(); }
  fail(jobs.length !== expectedCount, "source count mismatch");
  const entries = new Map();
  for (const j of jobs) {
    fail(![j.job, j.tenant, j.contact, j.recipient, j.mode].every(field) || j.tenant !== j.contact_tenant || !tokens.has(j.job), "unresolvable source identity");
    const keyValue = lookup(key, s.installation, tokens.get(j.job));
    fail(!/^[0-9a-f]{64}$/.test(keyValue));
    const row = [keyValue, j.tenant, j.job, j.contact, j.recipient, j.mode];
    fail(entries.has(keyValue) && JSON.stringify(entries.get(keyValue)) !== JSON.stringify(row), "ambiguous token mapping");
    entries.set(keyValue, row);
  }
  const ordered = [...entries.values()].sort((a, b) => a[0].localeCompare(b[0]));
  fail(ordered.length !== expectedCount, "dedup count mismatch");
  const stageName = `stage-${randomUUID()}.sqlite`;
  const stage = createFile(s, stageName);
  let db;
  try {
    db = new DatabaseSync(stage);
    db.exec("PRAGMA synchronous=FULL; CREATE TABLE header(version INTEGER,installation TEXT,generation TEXT,key_id TEXT,cut_id TEXT,count INTEGER,state TEXT,verifier TEXT,digest TEXT); CREATE TABLE entry(lookup TEXT PRIMARY KEY,tenant TEXT,job TEXT,contact TEXT,recipient TEXT,mode TEXT);");
    db.exec("BEGIN IMMEDIATE");
    if (inject === "before-write") throw new Error("injected failure before write");
    const verifier = keyVerifier(key, s.installation);
    db.prepare("INSERT INTO header VALUES(1,?,?,?,?,?,'building',?,'')").run(s.installation, generation, keyId, cutId, ordered.length, verifier);
    const insert = db.prepare("INSERT INTO entry VALUES(?,?,?,?,?,?)"); for (const row of ordered) insert.run(...row);
    if (inject === "before-commit") throw new Error("injected failure before commit");
    const header = [1, s.installation, generation, keyId, cutId, ordered.length, "ready", verifier];
    db.prepare("UPDATE header SET state='ready',digest=?").run(rowDigest(header, ordered));
    db.exec("COMMIT"); db.close(); db = undefined;
    if (inject === "after-commit") throw new Error("injected failure after commit");
    readIndex(stage, s.installation, generation, keyId, key);
    if (inject === "after-validation") throw new Error("injected failure after validation");
    if (inject === "before-file-sync") throw new Error("injected failure before file sync");
    syncPath(stage);
    if (inject === "before-rename") throw new Error("injected failure before rename");
    const target = safeFile(s, "index.sqlite", true);
    renameSync(stage, target); s.files.delete(stageName); s.files.set("index.sqlite", lstatSync(target));
    if (inject === "after-rename") return { status: "uncertain" };
    try { syncPath(s.dir, true); } catch { return { status: "uncertain" }; }
    if (inject === "after-sync") return { status: "uncertain" };
    return { status: "confirmed", generation, count: ordered.length };
  } finally {
    if (db) { if (db.isTransaction) db.exec("ROLLBACK"); db.close(); }
    if (s.files.has(stageName) && existsSync(stage)) { const stat = lstatSync(stage); fail(!same(stat, s.files.get(stageName)) || stat.nlink !== 1); rmSync(stage); s.files.delete(stageName); }
  }
}

export function resolveToken(cap, { key, keyId, generation, token }) {
  const s = registered(cap); fail(!field(keyId) || !field(generation));
  const path = safeFile(s, "index.sqlite");
  const index = readIndex(path, s.installation, generation, keyId, key);
  const match = index.entries.find((row) => row[0] === tokenLookup(key, s.installation, token));
  return match ? { generation: index.header.generation, tenant: match[1], job: match[2], contact: match[3], recipient: match[4], mode: match[5] } : null;
}

// Fixture-only probes for independent persistence and corruption checks.
export function indexFixtureProbe(cap, action) {
  const s = registered(cap); const path = safeFile(s, "index.sqlite");
  if (action === "bytes") return readFileSync(path);
  if (action === "mode") return lstatSync(path).mode & 0o777;
  if (action === "corrupt") { const db = new DatabaseSync(path); try { db.exec("UPDATE header SET digest='bad'"); } finally { db.close(); } return; }
  if (action === "corrupt-physical") { const fd = openSync(path, "r+"); try { writeSync(fd, Buffer.from("broken sqlite header"), 0, 20, 0); fsyncSync(fd); } finally { closeSync(fd); } return; }
  fail(true, "unknown fixture probe");
}
export function disposeTokenFixture(cap) {
  const s = registered(cap);
  for (const [name] of s.files) safeFile(s, name);
  rmSync(s.dir, { recursive: true }); capabilities.delete(cap);
}

// Only this test supervisor can create restart work. The child entry point below
// receives its capability over Node's private IPC channel, never from argv/env.
// The supervisor, child code and isolation boundary are trusted test components.
function fixtureIdentity(cap) {
  const s = registered(cap);
  return {
    dir: s.dir,
    dirStat: { dev: s.dirStat.dev, ino: s.dirStat.ino },
    installation: s.installation,
    files: [...s.files].map(([name, stat]) => [name, { dev: stat.dev, ino: stat.ino }]),
  };
}

function rehydrateFixture(message) {
  fail(!message || typeof message !== "object" || !field(message.installation));
  const dir = message.dir;
  const root = realpathSync(tmpdir());
  fail(typeof dir !== "string" || !dir.startsWith(`${root}/posta-token-index-`) || realpathSync(dir) !== dir, "invalid synthetic root");
  const directory = lstatSync(dir);
  fail(!directory.isDirectory() || (directory.mode & 0o077) !== 0 || !same(directory, message.dirStat), "fixture directory changed");
  fail(!Array.isArray(message.files));
  const files = new Map();
  for (const item of message.files) {
    fail(!Array.isArray(item) || item.length !== 2 || !["source.sqlite", "index.sqlite"].includes(item[0]) || files.has(item[0]));
    const stat = lstatSync(join(dir, item[0]));
    fail(!stat.isFile() || stat.nlink !== 1 || !same(stat, item[1]), "fixture file changed");
    files.set(item[0], stat);
  }
  fail(!files.has("source.sqlite"));
  const cap = Object.freeze({});
  capabilities.set(cap, { dir, dirStat: directory, files, installation: message.installation });
  return cap;
}

async function restartChild(message) {
  const script = fileURLToPath(import.meta.url);
  const child = fork(script, ["--synthetic-restart-worker"], {
    env: { PATH: process.env.PATH || "/usr/bin:/bin", TMPDIR: tmpdir(), NODE_NO_WARNINGS: "1" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  return await new Promise((resolvePromise, rejectPromise) => {
    let result;
    const timeout = setTimeout(() => { child.kill(); rejectPromise(new Error("restart worker timeout")); }, 15000);
    child.on("message", (value) => { result = value; });
    child.on("error", (error) => { clearTimeout(timeout); rejectPromise(error); });
    child.on("exit", (code) => {
      clearTimeout(timeout);
      if (code !== 0 || !result || output) return rejectPromise(new Error("restart worker failed or wrote output"));
      resolvePromise(result);
    });
    child.send(message);
  });
}

// Runs only deterministic synthetic input. No path, key or token is accepted
// from a caller; the ephemeral key is delivered solely to each disposable child.
export async function runSyntheticRestartScenario(inject, fault, withPrevious = false) {
  fail(fault !== undefined && !["directory-identity", "file-identity", "installation", "wrong-key", "wrong-key-id", "wrong-generation", "hardlink", "symlink", "missing"].includes(fault));
  const cap = makeTokenFixture("restart-fixture-installation");
  const key = Buffer.alloc(32, 37);
  const token = Buffer.from("restart-fixture-token");
  try {
    addSyntheticJob(cap, { job: "restart-job", tenant: "restart-tenant", contact: "restart-contact", recipient: "restart-recipient" });
    if (withPrevious) publishGeneration(cap, { generation: "gen-old", keyId: "key-a", key, cutId: "cut-old", tokens: new Map([["restart-job", token]]), expectedCount: 1 });
    const first = await restartChild({ action: "publish", identity: fixtureIdentity(cap), key: key.toString("hex"), token: token.toString("hex"), inject });
    // Only index.sqlite may have been atomically published by the child; the
    // supervisor records its observed identity after verifying the fixed path.
    const s = registered(cap);
    const indexPath = join(s.dir, "index.sqlite");
    if (existsSync(indexPath)) {
      const st = lstatSync(indexPath);
      fail(!st.isFile() || st.nlink !== 1, "fixture file changed");
      s.files.set("index.sqlite", st);
    }
    const identity = fixtureIdentity(cap);
    const previousExpected = withPrevious && first.status === "rejected";
    const request = { action: "resolve", identity, key: key.toString("hex"), token: token.toString("hex"), keyId: "key-a", generation: previousExpected ? "gen-old" : "gen-a" };
    if (fault === "directory-identity") identity.dirStat.ino += 1;
    if (fault === "file-identity") identity.files[0][1].ino += 1;
    if (fault === "installation") identity.installation = "different-installation";
    if (fault === "wrong-key") request.key = Buffer.alloc(32, 38).toString("hex");
    if (fault === "wrong-key-id") request.keyId = "wrong-key";
    if (fault === "wrong-generation") request.generation = "wrong-generation";
    const source = join(s.dir, "source.sqlite");
    const saved = join(s.dir, "source.saved");
    const alias = join(s.dir, "alias.sqlite");
    let second;
    try {
      if (fault === "hardlink") linkSync(source, alias);
      if (fault === "symlink" || fault === "missing") {
        renameSync(source, saved);
        if (fault === "symlink") symlinkSync(saved, source);
      }
      second = await restartChild(request);
    } finally {
      if (fault === "hardlink" && existsSync(alias)) unlinkSync(alias);
      if (fault === "symlink" || fault === "missing") {
        if (fault === "symlink") unlinkSync(source);
        renameSync(saved, source);
      }
    }
    fail(first.pid === second.pid, "workers must differ");
    return { first, second };
  } finally { key.fill(0); token.fill(0); disposeTokenFixture(cap); }
}

export async function runSyntheticMalformedIpc() {
  return await restartChild({ action: "resolve", identity: null, key: "not-a-key" });
}

export async function runSyntheticMissingIpc() {
  const child = fork(fileURLToPath(import.meta.url), ["--synthetic-restart-worker"], {
    env: { PATH: process.env.PATH || "/usr/bin:/bin", TMPDIR: tmpdir(), NODE_NO_WARNINGS: "1" },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  return await new Promise((resolvePromise, rejectPromise) => {
    const timeout = setTimeout(() => { child.kill(); rejectPromise(new Error("missing IPC timeout")); }, 15000);
    child.on("error", (error) => { clearTimeout(timeout); rejectPromise(error); });
    child.on("exit", (code) => { clearTimeout(timeout); resolvePromise(code); });
    child.disconnect();
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === "--synthetic-restart-worker") {
  // A parent can disconnect before this module initializes. In that case the
  // IPC capability may already be absent; do not silently exit successfully.
  if (!process.send || !process.connected) process.exit(1);
  let received = false;
  process.once("disconnect", () => { if (!received) process.exitCode = 1; });
  process.once("message", (message) => {
    received = true;
    try {
      const cap = rehydrateFixture(message.identity);
      const key = Buffer.from(message.key, "hex");
      const token = Buffer.from(message.token, "hex");
      let result;
      if (message.action === "publish") {
        try {
          result = publishGeneration(cap, { generation: "gen-a", keyId: "key-a", key, cutId: "cut-a", tokens: new Map([["restart-job", token]]), expectedCount: 1, inject: message.inject });
        } catch { result = { status: "rejected" }; }
      } else if (message.action === "resolve") {
        try {
          const entry = resolveToken(cap, { generation: message.generation, keyId: message.keyId, key, token });
          result = { status: entry?.recipient === "restart-recipient" ? "matched" : "missing" };
        } catch { result = { status: "unavailable" }; }
      } else throw new Error("unknown worker action");
      key.fill(0); token.fill(0);
      process.send({ pid: process.pid, ...result }, () => process.disconnect());
    } catch { process.send({ pid: process.pid, status: "invalid-capability" }, () => process.disconnect()); }
  });
}
