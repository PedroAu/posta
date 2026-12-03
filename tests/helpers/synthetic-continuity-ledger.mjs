// Story 1.1.1 laboratory adapter. Real local SQLite/flock, synthetic roots only.
// This is NOT a host fence, independent custodian or production composition.
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { capturePlainData } from "../../server/plain-data.mjs";
import { parseStrictJson } from "../../server/intake/strict-json.mjs";
import { createExperimentalCooperativeGlobalLock } from "../../server/intake/cooperative-global-lock.mjs";
import { createExperimentalLocalSerialArbiter } from "../../server/intake/experimental-local-serial-arbiter.mjs";
import {
  CONTINUITY_GATES,
  CONTINUITY_MAX_BYTES,
  canonicalContinuityBytes as C,
  continuitySha256 as sha,
  continuityDigest as H,
  canonicalContinuityRecordBytes,
  parseContinuityRecord,
  captureContinuitySnapshot,
  captureContinuityReserveIntent,
  captureContinuityAuthorization,
  captureContinuityConfirmRequest,
  captureContinuityConfirmation,
  captureContinuityRevokeIntent,
  captureContinuityRevokeEvidence,
} from "../../server/intake/spool-key-continuity-contract.mjs";
import {
  inspectContinuitySnapshot,
  planReserve,
  planConfirm,
  planRevoke,
} from "../../server/intake/spool-key-continuity-engine.mjs";

const fail = () => {
  throw new Error("synthetic continuity ledger unavailable");
};
function pilot() {
  if (
    process.env.NODE_ENV !== "test" ||
    process.env.POSTA_TEST_SLICE !== "1" ||
    process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined
  )
    fail();
}
function exact(value, keys) {
  const data = capturePlainData(value, keys);
  if (Object.keys(data).length !== keys.length) fail();
  return data;
}
const same = (a, b) => C(a).equals(C(b));
const ref = (head) => ({ revision: head.revision, digest: H("head", head) });
function privateEntry(path, directory = false) {
  const s = lstatSync(path);
  if (
    (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) ||
    s.mode & 0o077 ||
    s.uid !== process.getuid()
  )
    fail();
  return { dev: s.dev, ino: s.ino };
}
function directoryPath(path) {
  if (
    typeof path !== "string" ||
    !isAbsolute(path) ||
    realpathSync(path) !== resolve(path)
  )
    fail();
  privateEntry(path, true);
  return path;
}
function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function writeExclusive(path, bytes) {
  const fd = openSync(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
const schema = [
  "CREATE TABLE continuity_records (key TEXT PRIMARY KEY, value BLOB NOT NULL) STRICT, WITHOUT ROWID",
  "CREATE TRIGGER continuity_no_delete BEFORE DELETE ON continuity_records BEGIN SELECT RAISE(ABORT, 'immutable continuity'); END",
  "CREATE TRIGGER continuity_only_head BEFORE UPDATE ON continuity_records WHEN OLD.key != 'HEAD' OR NEW.key != 'HEAD' BEGIN SELECT RAISE(ABORT, 'immutable continuity'); END",
];
const schemaRows = [
  {
    type: "table",
    name: "continuity_records",
    tbl_name: "continuity_records",
    sql: schema[0],
  },
  {
    type: "trigger",
    name: "continuity_no_delete",
    tbl_name: "continuity_records",
    sql: schema[1],
  },
  {
    type: "trigger",
    name: "continuity_only_head",
    tbl_name: "continuity_records",
    sql: schema[2],
  },
];
schemaRows.sort((a, b) => a.name.localeCompare(b.name));
const applicationId = 0x50434c31;
function configure(db) {
  db.exec(
    "PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON",
  );
  if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete") fail();
  if (
    db.prepare("PRAGMA synchronous").get().synchronous !== 2 ||
    db.prepare("PRAGMA fullfsync").get().fullfsync !== 1
  )
    fail();
}
function validateSchema(db) {
  if (
    db.prepare("PRAGMA application_id").get().application_id !==
      applicationId ||
    db.prepare("PRAGMA user_version").get().user_version !== 1 ||
    !same(
      db
        .prepare(
          "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name",
        )
        .all(),
      schemaRows,
    )
  )
    fail();
}
function captureConfiguration(value) {
  const c = exact(value, [
    "protocol",
    "anchorSha256",
    "publicKeys",
    "fenceDomainId",
  ]);
  if (
    c.protocol !== "POSTA_SYNTHETIC_CONTINUITY_LEDGER_V1" ||
    typeof c.anchorSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(c.anchorSha256) ||
    typeof c.fenceDomainId !== "string" ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(c.fenceDomainId)
  )
    fail();
  return c;
}

// Ceremony only: creates a new private directory, never resets an existing DB.
export function provisionSyntheticContinuityLedger(options) {
  pilot();
  const input = exact(options, [
    "parentDirectory",
    "snapshot",
    "fenceDomainId",
  ]);
  const parent = directoryPath(input.parentDirectory),
    snapshot = captureContinuitySnapshot(input.snapshot);
  if (
    !inspectContinuitySnapshot(snapshot).ledgerReconstructed ||
    snapshot.head.revision !== "0" ||
    snapshot.records.length
  )
    fail();
  const config = captureConfiguration({
    protocol: "POSTA_SYNTHETIC_CONTINUITY_LEDGER_V1",
    anchorSha256: H("anchor", snapshot.anchor),
    publicKeys: snapshot.publicKeys,
    fenceDomainId: input.fenceDomainId,
  });
  const directory = mkdtempSync(join(parent, "continuity-ledger-"));
  const bytes = C(config),
    path = join(directory, "ledger.sqlite");
  writeExclusive(join(directory, "configuration.json"), bytes);
  writeExclusive(path, Buffer.alloc(0));
  const db = new DatabaseSync(path);
  try {
    configure(db);
    db.exec(
      `PRAGMA application_id=${applicationId}; PRAGMA user_version=1; BEGIN IMMEDIATE`,
    );
    for (const sql of schema) db.exec(sql);
    const insert = db.prepare(
      "INSERT INTO continuity_records(key,value) VALUES(?,?)",
    );
    for (const [key, value] of [
      ["ANCHOR", snapshot.anchor],
      ["HEAD", snapshot.head],
    ])
      insert.run(key, canonicalContinuityRecordBytes({ key, value }));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  syncDirectory(directory);
  syncDirectory(parent);
  return Object.freeze({ directory, configurationSha256: sha(bytes) });
}

// Public methods accept signed documents, never SQL/plans/DB handles/callbacks.
// Fault selectors are fixed laboratory boundaries; no production path imports it.
export function openSyntheticContinuityLedger(options) {
  pilot();
  const input = exact(options, ["directory", "configurationSha256", "fault"]);
  const directory = directoryPath(input.directory),
    path = join(directory, "ledger.sqlite"),
    configPath = join(directory, "configuration.json");
  const faults = [
    null,
    "before-commit",
    "after-first-insert",
    "after-commit",
    "response-lost",
    "hold-after-lock",
  ];
  if (
    !faults.includes(input.fault) ||
    typeof input.configurationSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.configurationSha256)
  )
    fail();
  const pinnedDirectory = privateEntry(directory, true),
    pinnedDb = privateEntry(path),
    pinnedConfig = privateEntry(configPath);
  if (lstatSync(configPath).size > CONTINUITY_MAX_BYTES) fail();
  const configBytes = readFileSync(configPath);
  if (sha(configBytes) !== input.configurationSha256) fail();
  const config = captureConfiguration(
    parseStrictJson(configBytes, {
      maxBytes: CONTINUITY_MAX_BYTES,
      maxDepth: 16,
    }),
  );
  if (!C(config).equals(configBytes)) fail();
  const scope = Object.freeze({
    fenceDomainId: config.fenceDomainId,
    ownerInstanceId: randomUUID(),
    scopeId: randomUUID(),
    mode: "normal",
    predecessorScopeId: null,
  });
  const lock = createExperimentalCooperativeGlobalLock({ directory });
  let closed = false,
    faultUsed = false,
    claimCaptured = false,
    recoveryAttemptId = null;
  function guard(capability) {
    pilot();
    if (
      closed ||
      !same(privateEntry(directory, true), pinnedDirectory) ||
      !same(privateEntry(path), pinnedDb) ||
      !same(privateEntry(configPath), pinnedConfig) ||
      lstatSync(configPath).size > CONTINUITY_MAX_BYTES ||
      sha(readFileSync(configPath)) !== input.configurationSha256
    )
      fail();
    capability.assertHeld();
  }
  const arbiter = createExperimentalLocalSerialArbiter({
    async withGlobalLock(callback) {
      const deadline = process.hrtime.bigint() + 5_000_000_000n;
      for (;;) {
        pilot();
        if (closed) fail();
        let entered = false;
        try {
          return await lock.withGlobalLock((cap) => {
            entered = true;
            guard(cap);
            return callback(cap);
          });
        } catch (error) {
          // Only acquisition can retry. Once callback entered, any failure seals.
          if (entered || closed || process.hrtime.bigint() >= deadline)
            throw error;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
    },
  });
  function readSnapshot(db) {
    validateSchema(db);
    const size = db
      .prepare(
        "SELECT count(*) AS count, coalesce(sum(length(CAST(key AS BLOB))+length(value)),0) AS bytes FROM continuity_records",
      )
      .get();
    if (
      size.count < 2 ||
      size.count > 32770 ||
      size.bytes > CONTINUITY_MAX_BYTES
    )
      fail();
    const rows = db
      .prepare(
        "SELECT key,value FROM continuity_records ORDER BY key COLLATE BINARY",
      )
      .all()
      .map((row) => parseContinuityRecord(row.key, Buffer.from(row.value)));
    const anchor = rows.find((row) => row.key === "ANCHOR")?.value,
      head = rows.find((row) => row.key === "HEAD")?.value;
    const snapshot = captureContinuitySnapshot({
      protocol: "POSTA_SPOOL_KEY_CONTINUITY_SNAPSHOT_V1",
      anchor,
      head,
      records: rows.filter((row) => row.key !== "ANCHOR" && row.key !== "HEAD"),
      publicKeys: config.publicKeys,
    });
    if (
      H("anchor", snapshot.anchor) !== config.anchorSha256 ||
      !inspectContinuitySnapshot(snapshot).ledgerReconstructed
    )
      fail();
    // A live factory that already observed another state cannot silently
    // adopt a different owner's later pending attempt. Recovery needs a new
    // composition whose first locked capture preserves that exact attempt.
    if (!claimCaptured) {
      claimCaptured = true;
      recoveryAttemptId = snapshot.head.pendingAttemptId;
    }
    return snapshot;
  }
  function connection(cap) {
    guard(cap);
    const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
    try {
      configure(db);
      validateSchema(db);
      guard(cap);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  function recoveryFence(snapshot) {
    const pending = snapshot.records.find(
      (row) => row.key === `INTENT#${snapshot.head.pendingAttemptId}`,
    )?.value.intent;
    if (!pending) return null;
    if (same(pending.originFence, scope)) return scope;
    if (snapshot.head.pendingAttemptId !== recoveryAttemptId) return null;
    return Object.freeze({
      ...scope,
      mode: "recovery",
      predecessorScopeId: pending.originFence.scopeId,
    });
  }
  async function hold(cap) {
    if (input.fault !== "hold-after-lock" || faultUsed) return;
    faultUsed = true;
    if (typeof process.send !== "function") fail();
    guard(cap);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        process.off("message", receive);
        reject(new Error("fixture hold timeout"));
      }, 5000);
      function receive(message) {
        if (message === "release-continuity-hold") {
          clearTimeout(timer);
          process.off("message", receive);
          resolve();
        }
      }
      process.on("message", receive);
      process.send({ phase: "held" });
    });
    guard(cap);
  }
  function crash(boundary) {
    if (input.fault === boundary && !faultUsed) {
      faultUsed = true;
      process.kill(process.pid, "SIGKILL");
    }
  }
  function result(outcome, decision, head = null) {
    return Object.freeze({
      outcome,
      classification: decision?.classification ?? "UNKNOWN",
      operationId: decision?.diagnostics.operationId ?? null,
      head: head && Object.freeze(head),
      gates: CONTINUITY_GATES,
    });
  }
  function mutation(kind, command, evidence) {
    return arbiter
      .run(async (cap) => {
        guard(cap);
        await hold(cap);
        guard(cap);
        const db = connection(cap);
        let submitted = false,
          committed = false,
          decision;
        try {
          db.exec("BEGIN IMMEDIATE");
          const snapshot = readSnapshot(db);
          decision = {
            reserve: planReserve,
            confirm: planConfirm,
            revoke: planRevoke,
          }[kind](snapshot, command, evidence);
          if (decision.classification !== "PLAN") {
            db.exec("ROLLBACK");
            guard(cap);
            return result("NOT_SUBMITTED", decision, ref(snapshot.head));
          }
          const plan = decision.plan;
          // Opaque lock ownership is local; the signed fence fields must bind
          // exactly to this factory's identity while its actual flock is held.
          if (
            (kind === "reserve" || kind === "revoke") &&
            !same(command.originFence, scope)
          )
            fail();
          if (
            kind === "confirm" &&
            !same(evidence.executionFence, recoveryFence(snapshot))
          )
            fail();
          if (
            !same(plan.expectedHead, ref(snapshot.head)) ||
            !same(
              plan.assertAbsent,
              plan.insertRecords.map((row) => row.key),
            )
          )
            fail();
          const absent = db.prepare(
            "SELECT 1 FROM continuity_records WHERE key=?",
          );
          if (plan.assertAbsent.some((key) => absent.get(key))) fail();
          const insert = db.prepare(
            "INSERT INTO continuity_records(key,value) VALUES(?,?)",
          );
          for (const row of plan.insertRecords) {
            guard(cap);
            insert.run(row.key, canonicalContinuityRecordBytes(row));
            crash("after-first-insert");
          }
          const changed = db
            .prepare(
              "UPDATE continuity_records SET value=? WHERE key='HEAD' AND value=?",
            )
            .run(
              canonicalContinuityRecordBytes({
                key: "HEAD",
                value: plan.nextHead,
              }),
              canonicalContinuityRecordBytes({
                key: "HEAD",
                value: snapshot.head,
              }),
            );
          if (changed.changes !== 1) fail();
          // Validate resulting whole history before committing, not just row shape.
          const next = readSnapshot(db);
          if (!same(next.head, plan.nextHead)) fail();
          guard(cap);
          crash("before-commit");
          submitted = true;
          db.exec("COMMIT");
          committed = true;
          crash("after-commit");
          if (input.fault === "response-lost" && !faultUsed) {
            faultUsed = true;
            fail();
          }
          guard(cap);
          return result("COMMITTED", decision, ref(next.head));
        } catch (error) {
          if (!committed) {
            try {
              db.exec("ROLLBACK");
            } catch {}
          }
          // Even failures before submission seal the instance. Submitted COMMIT
          // is always uncertain to a caller that did not receive its response.
          closed = true;
          error.commitSubmitted = submitted;
          throw error;
        } finally {
          db.close();
        }
      })
      .catch(() => {
        closed = true;
        return result("UNKNOWN");
      });
  }
  function captureAndMutate(kind, rawCommand, rawEvidence) {
    try {
      pilot();
      if (closed) fail();
      const command = {
        reserve: captureContinuityReserveIntent,
        confirm: captureContinuityConfirmRequest,
        revoke: captureContinuityRevokeIntent,
      }[kind](rawCommand);
      const evidence = {
        reserve: captureContinuityAuthorization,
        confirm: captureContinuityConfirmation,
        revoke: captureContinuityRevokeEvidence,
      }[kind](rawEvidence);
      return mutation(kind, command, evidence);
    } catch {
      closed = true;
      arbiter.seal();
      return Promise.resolve(result("UNKNOWN"));
    }
  }
  return Object.freeze({
    scope,
    reserve: (command, evidence) =>
      captureAndMutate("reserve", command, evidence),
    confirm: (command, evidence) =>
      captureAndMutate("confirm", command, evidence),
    revoke: (command, evidence) =>
      captureAndMutate("revoke", command, evidence),
    inspect: () =>
      arbiter.run((cap) => {
        guard(cap);
        const db = connection(cap);
        try {
          db.exec("BEGIN");
          const snapshot = readSnapshot(db);
          db.exec("COMMIT");
          guard(cap);
          return Object.freeze({
            snapshot,
            scope,
            recoveryFence: recoveryFence(snapshot),
            gates: CONTINUITY_GATES,
          });
        } catch (error) {
          try {
            db.exec("ROLLBACK");
          } catch {}
          closed = true;
          throw error;
        } finally {
          db.close();
        }
      }),
    async close() {
      closed = true;
      await arbiter.closeAndWait();
      await lock.close();
    },
  });
}
