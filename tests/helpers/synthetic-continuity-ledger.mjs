// Story 1.1.1 laboratory adapter. Real local SQLite/flock, synthetic roots only.
// This is NOT a host fence, independent custodian or production composition.
import { DatabaseSync } from "node:sqlite";
import { types } from "node:util";
import {
  randomUUID,
  KeyObject,
  createPrivateKey,
  createPublicKey,
  sign,
} from "node:crypto";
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
  captureContinuitySourceArtifacts,
  captureContinuityObserveRequest,
  canonicalContinuityObservationBytes,
  continuityObservationSigningBytes,
} from "../../server/intake/spool-key-continuity-contract.mjs";
import {
  inspectContinuitySnapshot,
  planReserve,
  planConfirm,
  planRevoke,
  classifyObservation,
} from "../../server/intake/spool-key-continuity-engine.mjs";

import {
  provisionSpoolKeyWitnessStore,
  openSpoolKeyWitnessStore,
} from "../../server/intake/spool-key-witness-store.mjs";
import { inspectOperationalSpoolKeyIndex } from "../../server/intake/operational-spool-key-index-audit.mjs";
import { buildOperationalSpoolKeyReservation } from "../../server/intake/operational-spool-key-reservation.mjs";
import { reconcileOperationalSpoolKeyReservation } from "../../server/intake/operational-spool-key-reconciliation.mjs";
import {
  beginOperationalSpoolKeyWitnessObservation,
  finishOperationalSpoolKeyWitnessObservation,
} from "../../server/intake/operational-spool-key-witness.mjs";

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
function openLedger(options, pipeline = null) {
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
    recoveryAttemptId = null,
    contentionReported = false;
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
    pipeline?.guard();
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
          if (
            pipeline?.fault === "signal-lock-contention" &&
            !contentionReported &&
            error.message === "Fencing indisponível ou em uso." &&
            typeof process.send === "function"
          ) {
            contentionReported = true;
            process.send({ phase: "lock-contended" });
          }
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
  function mutateHeld(cap, kind, command, evidence) {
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
      const absent = db.prepare("SELECT 1 FROM continuity_records WHERE key=?");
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
      pipeline?.beforeLedgerCommit(kind, command);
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
  }
  function mutation(kind, command, evidence) {
    return arbiter
      .run(async (cap) => {
        guard(cap);
        await hold(cap);
        guard(cap);
        return mutateHeld(cap, kind, command, evidence);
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
  function inspectHeld(cap) {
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
  }

  function composedApi() {
    const { config: fixed, keys, admin, source: initialSource } = pipeline;
    if (
      H("anchor", fixed.anchor) !== config.anchorSha256 ||
      !same(fixed.publicKeys, config.publicKeys)
    )
      fail();
    const witnessConfig = witnessConfiguration(fixed.anchor, initialSource);
    let pipelineFaultUsed = false;
    let witnessLife = null;
    function assertWitnessCurrent() {
      const now = Date.now();
      if (
        !witnessLife ||
        process.hrtime.bigint() >= witnessLife.deadline ||
        now < witnessLife.issuedAt ||
        now >= witnessLife.expiresAt
      )
        fail();
    }
    pipeline.beforeLedgerCommit = (kind, command) => {
      guardCurrent();
      if (kind === "confirm") assertWitnessCurrent();
      else {
        const now = Date.now();
        if (
          now < Date.parse(command.issuedAt) ||
          now >= Date.parse(command.expiresAt)
        )
          fail();
      }
    };
    function boundary(name) {
      guardCurrent();
      if (pipeline.fault === name && !pipelineFaultUsed) {
        pipelineFaultUsed = true;
        process.kill(process.pid, "SIGKILL");
      }
    }
    let currentCap = null;
    function guardCurrent() {
      if (!currentCap) fail();
      guard(currentCap);
    }
    function openDb(name) {
      guardCurrent();
      const db = new DatabaseSync(join(directory, name));
      try {
        configure(db);
        guardCurrent();
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    }
    function sourceIn(db) {
      const schema = db
        .prepare("SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
        .all();
      if (schema.length !== 1 || schema[0].sql !== sourceSchema) fail();
      const size = db
        .prepare(
          "SELECT count(*) AS count,max(length(bytes)) AS size FROM synthetic_continuity_source",
        )
        .get();
      if (size.count !== 1 || size.size > CONTINUITY_MAX_BYTES) fail();
      const bytes = Buffer.from(
        db
          .prepare(
            "SELECT bytes FROM synthetic_continuity_source WHERE singleton=1",
          )
          .get().bytes,
      );
      const parsed = parseStrictJson(bytes, {
        maxBytes: CONTINUITY_MAX_BYTES,
        maxDepth: 16,
      });
      if (!C(parsed).equals(bytes)) fail();
      const history = captureContinuitySourceArtifacts({
        ...initialSource,
        history: parsed,
      }).history;
      if (
        !inspectOperationalSpoolKeyIndex({
          table: initialSource.table,
          root: initialSource.root,
          administrativePublicKey: admin,
          ...history,
        }).indexMatchesHistory
      )
        fail();
      return { history, bytes };
    }
    function readSource() {
      const db = openDb("source.sqlite");
      try {
        db.exec("BEGIN");
        const value = sourceIn(db);
        guardCurrent();
        db.exec("COMMIT");
        return value.history;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {}
        throw error;
      } finally {
        db.close();
      }
    }
    function reservation(record) {
      const raw =
        record.authorizationEvidence.sourceArtifacts?.reservationOptions;
      if (!raw) fail();
      const options = {
        ...raw,
        registryRecords: raw.registryRecords.map((value) =>
          Buffer.from(value, "base64url"),
        ),
        administrativePublicKey: admin,
      };
      return { options, built: buildOperationalSpoolKeyReservation(options) };
    }
    function artifacts(record, history) {
      return record.intent.action === "bootstrap"
        ? { ...initialSource, history }
        : {
            kind: "advance",
            reservation: record.authorizationEvidence.sourceArtifacts,
            history,
          };
    }
    function applySource(record, previousHead) {
      boundary("before-source");
      const db = openDb("source.sqlite");
      try {
        db.exec("BEGIN IMMEDIATE");
        const current = sourceIn(db),
          intent = record.intent;
        if (intent.action === "bootstrap") {
          if (!same(current.history.currentGlobalHead, intent.targetCheckpoint))
            fail();
        } else {
          const { options, built } = reservation(record);
          if (
            same(current.history.currentGlobalHead, intent.targetCheckpoint)
          ) {
            if (
              !reconcileOperationalSpoolKeyReservation(options, current.history)
                .reservationObserved
            )
              fail();
          } else {
            if (
              !same(current.history.currentGlobalHead, previousHead) ||
              !same(options.globalHead, previousHead)
            )
              fail();
            const rows = new Map(
              current.history.items.map((row) => [
                `${row.pk.S}\0${row.sk.S}`,
                row,
              ]),
            );
            // Execute all builder preconditions against the ORIGINAL view.
            // This is the fixed builder grammar, not a caller expression API.
            for (const entry of built.transaction.TransactItems) {
              const actions = Object.entries(entry);
              if (
                actions.length !== 1 ||
                !["ConditionCheck", "Put", "Update"].includes(actions[0][0])
              )
                fail();
              const action = actions[0][1],
                selected = action.Key ?? action.Item;
              if (action.TableName !== initialSource.table.tableName) fail();
              const original = rows.get(`${selected.pk.S}\0${selected.sk.S}`);
              for (const term of action.ConditionExpression.split(" AND ")) {
                const absent = /^attribute_not_exists\((pk|sk)\)$/.exec(term);
                if (absent) {
                  if (original && Object.hasOwn(original, absent[1])) fail();
                  continue;
                }
                const equalTerm = /^(#c[0-9]+) = (:c[0-9]+)$/.exec(term);
                if (!equalTerm || !original) fail();
                const name = action.ExpressionAttributeNames[equalTerm[1]],
                  expected = action.ExpressionAttributeValues[equalTerm[2]];
                if (
                  !Object.hasOwn(original, name) ||
                  !same(original[name], expected)
                )
                  fail();
              }
            }
            for (const row of built.expectedItems) {
              if (row.sk.S === "ROOT") continue;
              rows.set(`${row.pk.S}\0${row.sk.S}`, row);
            }
            const next = {
              initialGlobalHead: current.history.initialGlobalHead,
              currentGlobalHead: built.nextGlobalHead,
              items: [...rows.values()].sort((a, b) =>
                Buffer.compare(
                  Buffer.from(`${a.pk.S}\0${a.sk.S}`),
                  Buffer.from(`${b.pk.S}\0${b.sk.S}`),
                ),
              ),
            };
            if (
              !reconcileOperationalSpoolKeyReservation(options, next)
                .reservationObserved
            )
              fail();
            const nextBytes = C(next); // C enforces the canonical 8 MiB cap before any write.
            if (nextBytes.length > CONTINUITY_MAX_BYTES) fail();
            guardCurrent();
            const update = db
              .prepare(
                "UPDATE synthetic_continuity_source SET bytes=? WHERE singleton=1 AND bytes=?",
              )
              .run(nextBytes, current.bytes);
            if (update.changes !== 1) fail();
          }
        }
        guardCurrent();
        boundary("before-source-commit");
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {}
        throw error;
      } finally {
        db.close();
      }
      boundary("after-source");
      return readSource();
    }
    function withWitness(work) {
      const db = openDb("witness.sqlite");
      let store;
      // The store's synchronous transaction remains private; intercept every
      // COMMIT to revalidate the same actual flock immediately before it.
      const guarded = {
        exec(sql) {
          if (sql === "COMMIT") {
            guardCurrent();
            boundary("before-do-commit");
          }
          return db.exec(sql);
        },
        prepare(sql) {
          return db.prepare(sql);
        },
      };
      try {
        store = openSpoolKeyWitnessStore(
          guarded,
          witnessConfig,
          admin,
          keys.witness,
        );
        const value = work(store);
        guardCurrent();
        return value;
      } finally {
        store?.close();
        db.close();
      }
    }
    function freshWitness(expected) {
      const pins = {
        authorityDomainId: witnessConfig.authorityDomainId,
        objectId: witnessConfig.objectId,
        witnessId: witnessConfig.witnessId,
        observerKeyId: witnessConfig.observerKeyId,
        signingKeySha256: witnessConfig.signingKeySha256,
      };
      const deadline = process.hrtime.bigint() + 5_000_000_000n;
      const handle = beginOperationalSpoolKeyWitnessObservation({
        pins,
        publicKey: createPublicKey(keys.witness),
        expectedHead: expected,
        timeoutMs: 5000,
      });
      const bytes = withWitness((store) =>
          store.readObservation(handle.request),
        ),
        now = Date.now(),
        validityInterval = { lowerMs: now, upperMs: now };
      const checked = finishOperationalSpoolKeyWitnessObservation(
        handle,
        bytes,
        validityInterval,
      );
      witnessLife = {
        deadline,
        issuedAt: Date.parse(checked.observation.issuedAt),
        expiresAt: Date.parse(checked.observation.expiresAt),
      };
      return {
        request: handle.request,
        responseBytes: bytes.toString("base64url"),
        validityInterval,
      };
    }
    function lastRecord(snapshot) {
      if (snapshot.head.pendingAttemptId)
        return snapshot.records.find(
          (row) => row.key === `INTENT#${snapshot.head.pendingAttemptId}`,
        )?.value;
      const last = snapshot.records
        .filter((row) => row.key.startsWith("RESULT#"))
        .sort((a, b) =>
          BigInt(a.value.confirmationRevision) >
          BigInt(b.value.confirmationRevision)
            ? -1
            : 1,
        )[0];
      return last
        ? snapshot.records.find(
            (row) => row.key === `INTENT#${last.value.attemptId}`,
          )?.value
        : null;
    }
    function stateEvidence(snapshot) {
      const history = readSource(),
        record = lastRecord(snapshot);
      const source = record
        ? artifacts(record, history)
        : { ...initialSource, history };
      const observed = withWitness((store) => store.currentHead());
      return { source, witness: freshWitness(observed) };
    }
    async function pauseSource() {
      if (pipeline.fault !== "hold-after-source" || pipelineFaultUsed) return;
      pipelineFaultUsed = true;
      if (typeof process.send !== "function") fail();
      guardCurrent();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          process.off("message", receive);
          reject(new Error("fixture hold timeout"));
        }, 5000);
        function receive(message) {
          if (message === "release-composition-hold") {
            clearTimeout(timer);
            process.off("message", receive);
            resolve();
          }
        }
        process.on("message", receive);
        process.send({ phase: "held-source" });
      });
      guardCurrent();
    }
    function audit(record, source, witness, executionFence) {
      const intent = record.intent,
        payload = {
          protocol: "POSTA_SPOOL_KEY_CONTINUITY_AUDIT_V1",
          anchorSha256: config.anchorSha256,
          attemptId: intent.attemptId,
          intentDigest: record.intentDigest,
          sourceCheckpoint: intent.targetCheckpoint,
          sourceSnapshotSha256: H("source", source),
          sourceOperationDigest: intent.sourceOperationDigest,
          witnessResponseSha256: sha(
            Buffer.from(witness.responseBytes, "base64url"),
          ),
          executionFenceSha256: H("fence", executionFence),
        };
      const signature = sign(
        null,
        Buffer.concat([
          Buffer.from("posta/spool-key-continuity/audit/v1\n"),
          C(payload),
        ]),
        keys.auditor,
      ).toString("base64url");
      return {
        audit: { payload, signature },
        sourceArtifacts: source,
        witness,
        executionFence,
      };
    }
    function run(work) {
      return arbiter
        .run(async (cap) => {
          currentCap = cap;
          witnessLife = null;
          try {
            guardCurrent();
            const value = await work();
            guardCurrent();
            return value;
          } finally {
            currentCap = null;
          }
        })
        .catch(() => {
          closed = true;
          return result("UNKNOWN");
        });
    }
    function currentAuthorization(evidence) {
      // Laboratory host time, never a caller-supplied claim of current time.
      // Replay ignores the new interval and preserves historical evidence.
      const now = Date.now();
      return captureContinuityAuthorization({
        ...evidence,
        validityInterval: { lowerMs: now, upperMs: now },
      });
    }
    function captured(work) {
      try {
        pilot();
        if (closed) fail();
        return work();
      } catch {
        closed = true;
        arbiter.seal();
        return Promise.resolve(result("UNKNOWN"));
      }
    }
    async function complete(attemptId) {
      const state = inspectHeld(currentCap),
        snapshot = state.snapshot,
        record = snapshot.records.find(
          (row) => row.key === `INTENT#${attemptId}`,
        )?.value;
      if (!record) fail();
      if (snapshot.records.some((row) => row.key === `RESULT#${attemptId}`))
        return result(
          "NOT_SUBMITTED",
          {
            classification: "EXACT_REPLAY",
            diagnostics: { operationId: attemptId },
          },
          ref(snapshot.head),
        );
      if (snapshot.head.pendingAttemptId !== attemptId || !state.recoveryFence)
        fail();
      const history = applySource(record, snapshot.head.checkpoint);
      await pauseSource();
      guardCurrent();
      boundary("before-do");
      withWitness((store) =>
        store.applyCommand(
          {
            operationId: attemptId,
            nonce: record.intent.authorizationNonce,
            commandDigest: record.intentDigest,
            expectedHead: snapshot.head.checkpoint,
          },
          {
            currentGlobalHead: history.currentGlobalHead,
            items: history.items,
          },
        ),
      );
      boundary("after-do");
      const source = artifacts(record, readSource()),
        witness = freshWitness(record.intent.targetCheckpoint),
        evidence = audit(record, source, witness, state.recoveryFence);
      const latest = inspectHeld(currentCap).snapshot;
      const request = {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_CONFIRM_V1",
        anchorSha256: config.anchorSha256,
        attemptId,
        intentDigest: record.intentDigest,
        expectedHead: ref(latest.head),
        evidenceDigest: H("evidence", evidence),
      };
      boundary("before-confirm");
      const value = mutateHeld(
        currentCap,
        "confirm",
        captureContinuityConfirmRequest(request),
        captureContinuityConfirmation(evidence),
      );
      if (!["COMMITTED", "NOT_SUBMITTED"].includes(value.outcome)) fail();
      boundary("after-confirm");
      return value;
    }
    return Object.freeze({
      scope,
      execute: (rawIntent, rawAuthorization) =>
        captured(() => {
          const intent = captureContinuityReserveIntent(rawIntent),
            authorization = captureContinuityAuthorization(rawAuthorization);
          return run(async () => {
            const state = inspectHeld(currentCap),
              snapshot = state.snapshot;
            if (
              snapshot.head.phase === "CURRENT" ||
              snapshot.head.phase === "UNPROVISIONED"
            ) {
              const observed = stateEvidence(snapshot);
              if (
                !same(
                  observed.source.history.currentGlobalHead,
                  snapshot.head.checkpoint,
                ) ||
                !same(
                  withWitness((store) => store.currentHead()),
                  snapshot.head.checkpoint,
                )
              )
                fail();
            }
            const value = mutateHeld(
              currentCap,
              "reserve",
              intent,
              currentAuthorization(authorization),
            );
            if (
              value.outcome !== "COMMITTED" &&
              value.classification !== "EXACT_REPLAY"
            )
              return value;
            boundary("after-reserve");
            return complete(intent.attemptId);
          });
        }),
      reconcile: (attemptId) =>
        captured(() => {
          if (
            typeof attemptId !== "string" ||
            !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
              attemptId,
            )
          )
            fail();
          return run(() => complete(attemptId));
        }),
      revoke: (rawIntent, rawAuthorization) =>
        captured(() => {
          const intent = captureContinuityRevokeIntent(rawIntent),
            authorizationEvidence =
              captureContinuityAuthorization(rawAuthorization);
          return run(() =>
            mutateHeld(
              currentCap,
              "revoke",
              intent,
              captureContinuityRevokeEvidence({
                authorizationEvidence: currentAuthorization(
                  authorizationEvidence,
                ),
                executionFence: scope,
              }),
            ),
          );
        }),
      observe: (rawRequest) =>
        captured(() => {
          const request = captureContinuityObserveRequest(rawRequest);
          return run(() => {
            const state = inspectHeld(currentCap),
              observed = stateEvidence(state.snapshot),
              view = classifyObservation(
                state.snapshot,
                request,
                observed.source,
                observed.witness,
              ),
              now = Date.now();
            const payload = {
              protocol: "POSTA_SPOOL_KEY_CONTINUITY_OBSERVATION_V1",
              request: "observe",
              authorityDomainId: fixed.anchor.authorityDomainId,
              continuityIncarnationId: fixed.anchor.continuityIncarnationId,
              anchorSha256: config.anchorSha256,
              challenge: request.challenge,
              requestSha256: H("observation-request", request),
              attemptId: view.attemptId,
              view: view.view,
              head: view.head,
              checkpoint: view.checkpoint,
              attemptStatus: view.attemptStatus,
              issuedAt: new Date(now).toISOString(),
              expiresAt: new Date(now + 5000).toISOString(),
            };
            guardCurrent();
            assertWitnessCurrent();
            return canonicalContinuityObservationBytes({
              payload,
              signature: sign(
                null,
                continuityObservationSigningBytes(payload),
                keys.continuity,
              ).toString("base64url"),
            });
          });
        }),
      inspect: () =>
        run(() => {
          const state = inspectHeld(currentCap);
          return Object.freeze({
            ...state,
            sourceHead: readSource().currentGlobalHead,
            witnessHead: withWitness((store) => store.currentHead()),
          });
        }),
      async close() {
        closed = true;
        await arbiter.closeAndWait();
        await lock.close();
      },
    });
  }
  if (pipeline) return composedApi();
  return Object.freeze({
    scope,
    reserve: (command, evidence) =>
      captureAndMutate("reserve", command, evidence),
    confirm: (command, evidence) =>
      captureAndMutate("confirm", command, evidence),
    revoke: (command, evidence) =>
      captureAndMutate("revoke", command, evidence),
    inspect: () => arbiter.run((cap) => inspectHeld(cap)),
    async close() {
      closed = true;
      await arbiter.closeAndWait();
      await lock.close();
    },
  });
}

export function openSyntheticContinuityLedger(options) {
  return openLedger(options);
}

// Source and DO are distinct local files, not independent custody/domains.
const sourceSchema =
  "CREATE TABLE synthetic_continuity_source(singleton INTEGER PRIMARY KEY CHECK(singleton=1),bytes BLOB NOT NULL) STRICT";
const pipelineRoles = ["auditor", "witness", "continuity"];
function witnessConfiguration(anchor, initialSource) {
  // The reference store pins JSON bytes, including nested property order.
  // Use the same canonical round-trip in ceremony and every cold start.
  return JSON.parse(
    C({
      protocol: "POSTA_SPOOL_KEY_WITNESS_STATE_V1",
      authorityDomainId: anchor.authorityDomainId,
      objectId: anchor.witness.objectId,
      witnessId: anchor.witness.witnessId,
      observerKeyId: anchor.witness.observerKeyId,
      signingKeySha256: anchor.trustKeys.witnessKeySha256,
      root: initialSource.root,
      table: anchor.sourceTable,
      initialGlobalHead: anchor.initialCheckpoint,
    }),
  );
}
export function provisionSyntheticContinuityComposition(options) {
  pilot();
  const input = exact(options, [
    "parentDirectory",
    "snapshot",
    "initialSource",
    "signingKeys",
    "fenceDomainId",
  ]);
  const snapshot = captureContinuitySnapshot(input.snapshot),
    source = captureContinuitySourceArtifacts(input.initialSource);
  const keys = exact(input.signingKeys, pipelineRoles),
    encoded = {};
  for (const role of pipelineRoles) {
    const key = keys[role];
    if (
      types.isProxy(key) ||
      !(key instanceof KeyObject) ||
      key.type !== "private" ||
      key.asymmetricKeyType !== "ed25519" ||
      sha(createPublicKey(key).export({ type: "spki", format: "der" })) !==
        snapshot.anchor.trustKeys[`${role}KeySha256`]
    )
      fail();
    encoded[role] = key.export({ type: "pkcs8", format: "der" });
  }
  if (
    source.kind !== "bootstrap" ||
    !same(source.table, snapshot.anchor.sourceTable) ||
    !same(
      source.history.currentGlobalHead,
      snapshot.anchor.initialCheckpoint,
    ) ||
    !same(
      source.history.initialGlobalHead,
      snapshot.anchor.initialCheckpoint,
    ) ||
    source.registryPublicKeySpki !==
      snapshot.publicKeys.administrativePublicKeySpki
  )
    fail();
  const admin = createPublicKey({
    key: Buffer.from(source.registryPublicKeySpki, "base64url"),
    format: "der",
    type: "spki",
  });
  if (
    !inspectOperationalSpoolKeyIndex({
      table: source.table,
      root: source.root,
      administrativePublicKey: admin,
      ...source.history,
    }).indexMatchesHistory
  )
    fail();
  const configuration = witnessConfiguration(snapshot.anchor, source);
  const ledger = provisionSyntheticContinuityLedger({
    parentDirectory: input.parentDirectory,
    snapshot,
    fenceDomainId: input.fenceDomainId,
  });
  for (const role of pipelineRoles)
    writeExclusive(
      join(ledger.directory, `synthetic-${role}.pk8`),
      encoded[role],
    );
  const sourcePath = join(ledger.directory, "source.sqlite"),
    witnessPath = join(ledger.directory, "witness.sqlite");
  writeExclusive(sourcePath, Buffer.alloc(0));
  writeExclusive(witnessPath, Buffer.alloc(0));
  const sourceDb = new DatabaseSync(sourcePath);
  try {
    configure(sourceDb);
    sourceDb.exec("BEGIN IMMEDIATE");
    sourceDb.exec(sourceSchema);
    sourceDb
      .prepare("INSERT INTO synthetic_continuity_source VALUES(1,?)")
      .run(C(source.history));
    sourceDb.exec("COMMIT");
  } finally {
    sourceDb.close();
  }
  const witnessDb = new DatabaseSync(witnessPath);
  try {
    configure(witnessDb);
    provisionSpoolKeyWitnessStore(
      witnessDb,
      configuration,
      admin,
      keys.witness,
    );
  } finally {
    witnessDb.close();
  }
  const config = {
    protocol: "POSTA_SYNTHETIC_CONTINUITY_COMPOSITION_V1",
    ledgerConfigurationSha256: ledger.configurationSha256,
    anchor: snapshot.anchor,
    publicKeys: snapshot.publicKeys,
    initialSource: source,
    signingKeysSha256: Object.fromEntries(
      pipelineRoles.map((role) => [role, sha(encoded[role])]),
    ),
  };
  const bytes = C(config);
  writeExclusive(join(ledger.directory, "composition.json"), bytes);
  syncDirectory(ledger.directory);
  return Object.freeze({
    directory: ledger.directory,
    compositionSha256: sha(bytes),
  });
}
export function openSyntheticContinuityComposition(options) {
  pilot();
  const input = exact(options, ["directory", "compositionSha256", "fault"]),
    directory = directoryPath(input.directory);
  if (
    typeof input.compositionSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.compositionSha256) ||
    ![
      null,
      "after-reserve",
      "before-source",
      "before-source-commit",
      "after-source",
      "before-do",
      "before-do-commit",
      "after-do",
      "before-confirm",
      "after-confirm",
      "hold-after-source",
      "signal-lock-contention",
    ].includes(input.fault)
  )
    fail();
  const path = join(directory, "composition.json");
  privateEntry(path);
  if (lstatSync(path).size > CONTINUITY_MAX_BYTES) fail();
  const bytes = readFileSync(path);
  if (sha(bytes) !== input.compositionSha256) fail();
  const config = exact(
    parseStrictJson(bytes, { maxBytes: CONTINUITY_MAX_BYTES, maxDepth: 16 }),
    [
      "protocol",
      "ledgerConfigurationSha256",
      "anchor",
      "publicKeys",
      "initialSource",
      "signingKeysSha256",
    ],
  );
  if (
    config.protocol !== "POSTA_SYNTHETIC_CONTINUITY_COMPOSITION_V1" ||
    !C(config).equals(bytes)
  )
    fail();
  const source = captureContinuitySourceArtifacts(config.initialSource),
    keys = {};
  const pins = [[path, privateEntry(path), input.compositionSha256]];
  for (const role of pipelineRoles) {
    const keyPath = join(directory, `synthetic-${role}.pk8`);
    privateEntry(keyPath);
    if (lstatSync(keyPath).size > 4096) fail();
    const keyBytes = readFileSync(keyPath);
    if (sha(keyBytes) !== config.signingKeysSha256[role]) fail();
    keys[role] = createPrivateKey({
      key: keyBytes,
      type: "pkcs8",
      format: "der",
    });
    if (
      keys[role].asymmetricKeyType !== "ed25519" ||
      sha(
        createPublicKey(keys[role]).export({ type: "spki", format: "der" }),
      ) !== config.anchor.trustKeys[`${role}KeySha256`]
    )
      fail();
    pins.push([keyPath, privateEntry(keyPath), sha(keyBytes)]);
  }
  for (const name of ["source.sqlite", "witness.sqlite"]) {
    const file = join(directory, name);
    pins.push([file, privateEntry(file), null]);
  }
  const pipeline = {
    config,
    source,
    keys,
    directory,
    fault: input.fault,
    admin: createPublicKey({
      key: Buffer.from(
        config.publicKeys.administrativePublicKeySpki,
        "base64url",
      ),
      type: "spki",
      format: "der",
    }),
    guard() {
      pilot();
      for (const [file, identity, digest] of pins) {
        if (!same(privateEntry(file), identity)) fail();
        if (
          digest &&
          (lstatSync(file).size > CONTINUITY_MAX_BYTES ||
            sha(readFileSync(file)) !== digest)
        )
          fail();
      }
    },
  };
  return openLedger(
    {
      directory,
      configurationSha256: config.ledgerConfigurationSha256,
      fault: null,
    },
    pipeline,
  );
}
