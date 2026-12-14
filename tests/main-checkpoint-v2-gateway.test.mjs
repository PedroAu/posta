import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import { auditInstalledMainCheckpointV2, rebuildInstalledMainCheckpointV2, closeMainCheckpointV2 } from "../server/intake/main-checkpoint-v2.mjs";
import { prepareMainCheckpointV2Migration, openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway, verifyMainCheckpointV2GatewayReadSet,
  beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation, computeMainCheckpointV2Gateway } from "../server/intake/main-checkpoint-v2-gateway.mjs";
import { createAsyncCommitExecutor, FRESHNESS_JOURNAL_SCHEMA } from "../server/intake/async-commit-executor.mjs";

function options(db, generationId = "new-generation", assertFence = () => true) {
  return { db, installationId: "installation", storeId: "main", generationId, epochId: "epoch", policyVersion: "policy",
    integrityKey: Buffer.alloc(32, 7), assertFence, maxRows: 1000, maxBytes: 1000000, maxNodes: 100000 };
}
function fixture(path = ":memory:", assertFence = () => true) {
  const db = new DatabaseSync(path); db.function("posta_crash", () => 0);
  db.exec("PRAGMA journal_mode=WAL; BEGIN; CREATE TABLE contacts(id TEXT PRIMARY KEY,value BLOB); CREATE TABLE jobs(id TEXT PRIMARY KEY); CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,UNIQUE(tenant,email)); CREATE TABLE intake_replay_applied(id TEXT); INSERT INTO contacts VALUES(NULL,x'00ff'),(NULL,x'00ff')");
  db.exec(FRESHNESS_JOURNAL_SCHEMA.head); db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
  const source = options(db, "old-generation", assertFence), target = options(db, "new-generation", assertFence);
  const sourceCommitment = computeMainCommitment(source).commitment;
  const migration = prepareMainCheckpointV2Migration({ source, target, expectedSourceCommitment: sourceCommitment });
  const genesis = { position: "0", version: "0", commitment: "a".repeat(64), snapshot: migration.root };
  db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
  const gateway = openMainCheckpointV2Gateway({ ...target, expectedRoot: migration.root }); db.exec("COMMIT");
  return { db, target, sourceCommitment, migration, gateway, genesis };
}
const insert = view => view.prepare("INSERT OR IGNORE INTO suppressions(tenant,email,created) VALUES(?,?,?)").run("tenant", "a@example.invalid", "now");
function authority(confirmation = async () => ({ transport: "RESPONSE_RECEIVED" })) {
  return { async reserve() { return { transport: "RESPONSE_RECEIVED" }; }, confirm: confirmation,
    async observe(request) { return { transport: "RESPONSE_RECEIVED", remoteState: request.nextCommitment === undefined ? "PREPARED" : "CONFIRMED" }; } };
}
function oracle(f) {
  const rebuilt = rebuildInstalledMainCheckpointV2(f.target);
  try { assert.equal(rebuilt.root, computeMainCheckpointV2Gateway(f.gateway).commitment); return rebuilt.root; }
  finally { closeMainCheckpointV2(rebuilt); }
}
test("full read audit matches proof reconstruction and rejects drift even with unchanged root records", () => {
  const f = fixture();
  try {
    f.db.exec("BEGIN");
    const rebuilt = rebuildInstalledMainCheckpointV2(f.target);
    try { assert.deepEqual(auditInstalledMainCheckpointV2(f.target), rebuilt); }
    finally { closeMainCheckpointV2(rebuilt); }
    const before = verifyMainCheckpointV2GatewayReadSet(f.gateway);
    const trigger = f.db.prepare("SELECT sql FROM sqlite_schema WHERE name='posta_v2_capture_update_contacts'").get().sql;
    f.db.exec("DROP TRIGGER posta_v2_capture_update_contacts; UPDATE contacts SET value=x'0100' WHERE rowid=1");
    f.db.exec(trigger);
    assert.equal(computeMainCheckpointV2Gateway(f.gateway).commitment, before.commitment);
    assert.throws(() => verifyMainCheckpointV2GatewayReadSet(f.gateway));
    f.db.exec("ROLLBACK; BEGIN");
    assert.deepEqual(verifyMainCheckpointV2GatewayReadSet(f.gateway), before);
  } finally { closeMainCheckpointV2Gateway(f.gateway); f.db.close(); }
});
test("V1 migration preserves NULL duplicates and executor commits V2 tree, effect and journal together", async () => {
  const f = fixture(); let executor;
  try {
    assert.notEqual(f.migration.root, f.sourceCommitment);
    assert.equal(f.db.prepare("SELECT count(*) n FROM contacts").get().n, 2);
    executor = createAsyncCommitExecutor({ ...f.target, authority: authority(), genesis: f.genesis, maxJournalEntries: 20, resourceKind: "main", mainCheckpointV2: f.gateway });
    assert.equal((await executor.run({ db: f.db, phase: "replay-main" }, insert)).confirmed, true);
    f.db.exec("BEGIN"); const root = oracle(f); const head = f.db.prepare("SELECT * FROM posta_freshness_head").get();
    assert.equal(head.snapshot, root); assert.equal(head.position, "1");
    assert.equal(f.db.prepare("SELECT snapshot FROM posta_freshness_log").get().snapshot, root); f.db.exec("COMMIT");
    closeMainCheckpointV2Gateway(f.gateway);
    f.db.exec("BEGIN"); f.gateway = openMainCheckpointV2Gateway({ ...f.target, expectedRoot: root }); oracle(f); f.db.exec("COMMIT");
  } finally { executor?.close(); closeMainCheckpointV2Gateway(f.gateway); f.db.close(); }
});
test("V2 executor rolls back effect/capture/tree/journal on failure and refuses forged gateway", async () => {
  const f = fixture(); let executor;
  try {
    for (const fake of [{}, false, null, 0]) assert.throws(() => createAsyncCommitExecutor({ ...f.target, authority: authority(), genesis: f.genesis, maxJournalEntries: 20, resourceKind: "main", mainCheckpointV2: fake }));
    executor = createAsyncCommitExecutor({ ...f.target, authority: authority(), genesis: f.genesis, maxJournalEntries: 20, resourceKind: "main", mainCheckpointV2: f.gateway });
    await assert.rejects(executor.run({ db: f.db, phase: "replay-main" }, view => { insert(view); throw new Error("injected"); }));
    assert.equal(f.db.prepare("SELECT count(*) n FROM suppressions").get().n, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM posta_main_v2_changes").get().n, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM posta_freshness_log").get().n, 0);
    closeMainCheckpointV2Gateway(f.gateway); f.db.exec("BEGIN");
    f.gateway = openMainCheckpointV2Gateway({ ...f.target, expectedRoot: f.genesis.snapshot }); oracle(f); f.db.exec("ROLLBACK");
  } finally { executor?.close(); closeMainCheckpointV2Gateway(f.gateway); f.db.close(); }
});
test("V2 private transaction capability refuses ledger/scope SQL and fences each statement with SQL-only capture", async () => {
  for (const attack of ["DELETE FROM posta_main_v2_changes", "DELETE FROM posta_main_v2_capture_scope", "INSERT INTO posta_main_v2_capture_scope VALUES(1,'fake',0,0,100,100000)", "PRAGMA trusted_schema=ON", "lost-fence"]) {
    let held = true; const f = fixture(":memory:", () => held); let executor;
    try {
      executor = createAsyncCommitExecutor({ ...f.target, authority: authority(), genesis: f.genesis, maxJournalEntries: 20, resourceKind: "main", mainCheckpointV2: f.gateway });
      await assert.rejects(executor.run({ db: f.db, phase: "replay-main" }, view => {
        if (attack === "lost-fence") { held = false; return insert(view); }
        return view.prepare(attack).run();
      }));
      held = true;
      // After a lost fence the owning supervisor must roll back/contain; it
      // is unsafe to demand the executor perform writes without its fence.
      if (f.db.isTransaction) f.db.exec("ROLLBACK");
      assert.equal(f.db.prepare("SELECT count(*) n FROM suppressions").get().n, 0);
      assert.equal(f.db.prepare("SELECT count(*) n FROM posta_main_v2_changes").get().n, 0);
      assert.equal(f.db.prepare("SELECT count(*) n FROM posta_main_v2_capture_scope").get().n, 0);
      assert.equal(f.db.prepare("PRAGMA trusted_schema").get().trusted_schema, 0);
    } finally { held = true; executor?.close(); closeMainCheckpointV2Gateway(f.gateway); f.db.close(); }
  }
});
test("V2 tree follows actual savepoint/transaction rollback rather than an advanced JS root", () => {
  const f = fixture();
  try {
    f.db.exec("BEGIN; SAVEPOINT outer"); beginMainCheckpointV2Mutation(f.gateway, f.genesis.snapshot);
    f.db.exec("SAVEPOINT discarded; INSERT INTO suppressions VALUES('tenant','discard@example.invalid','now'); ROLLBACK TO discarded; RELEASE discarded");
    f.db.exec("INSERT INTO suppressions VALUES('tenant','kept@example.invalid','now')"); finishMainCheckpointV2Mutation(f.gateway);
    assert.notEqual(oracle(f), f.genesis.snapshot);
    f.db.exec("ROLLBACK TO outer; RELEASE outer"); assert.equal(oracle(f), f.genesis.snapshot); f.db.exec("ROLLBACK");
  } finally { closeMainCheckpointV2Gateway(f.gateway); f.db.close(); }
});
test("V2 reopen full audit refuses raw data, node, orphan and schema tampering", () => {
  for (const mutation of ["UPDATE posta_main_v2_tree_nodes SET hash='" + "0".repeat(64) + "' WHERE prefix=''",
    "INSERT INTO posta_main_v2_tree_nodes VALUES('contacts','orphan','" + "0".repeat(64) + "',1)",
    "DROP TRIGGER posta_v2_capture_insert_contacts", "UPDATE posta_main_v2_tree_rows SET row_count=row_count+1"]) {
    const f = fixture();
    try { closeMainCheckpointV2Gateway(f.gateway); f.db.exec(`BEGIN; ${mutation}`); assert.throws(() => openMainCheckpointV2Gateway({ ...f.target, expectedRoot: f.genesis.snapshot })); f.db.exec("ROLLBACK"); }
    finally { closeMainCheckpointV2Gateway(f.gateway); f.db.close(); }
  }
});
test("V2 process death before commit rolls back tree; death after commit preserves root+journal", async () => {
  for (const stage of ["before-commit", "after-commit"]) {
    const dir = mkdtempSync(join(tmpdir(), "posta-v2-crash-")), path = join(dir, "main.sqlite");
    const f = fixture(path), genesis = f.genesis; closeMainCheckpointV2Gateway(f.gateway); f.db.close();
    try {
      const child = spawnSync(process.execPath, ["tests/helpers/main-checkpoint-v2-crash-child.mjs", path, stage, JSON.stringify(genesis)], { cwd: process.cwd(), encoding: "utf8" });
      assert.equal(child.signal, "SIGKILL", child.stderr);
      const db = new DatabaseSync(path); db.function("posta_crash", () => 0); const target = options(db); db.exec("BEGIN");
      const head = db.prepare("SELECT * FROM posta_freshness_head").get();
      const gateway = openMainCheckpointV2Gateway({ ...target, expectedRoot: head.snapshot });
      let recovery;
      try {
        const rebuilt = rebuildInstalledMainCheckpointV2(target); assert.equal(rebuilt.root, head.snapshot); closeMainCheckpointV2(rebuilt);
        assert.equal(db.prepare("SELECT count(*) n FROM suppressions").get().n, stage === "before-commit" ? 0 : 1);
        assert.equal(db.prepare("SELECT count(*) n FROM posta_freshness_log").get().n, stage === "before-commit" ? 0 : 1);
        db.exec("ROLLBACK");
        if (stage === "after-commit") {
          let confirmed = false, confirmations = 0;
          const remote = { async reserve() { throw new Error("recovery must not reserve again"); }, async confirm() { confirmations++; confirmed = true; return { transport: "RESPONSE_RECEIVED" }; },
            async observe() { return { transport: "RESPONSE_RECEIVED", remoteState: confirmed ? "CONFIRMED" : "PREPARED" }; } };
          recovery = createAsyncCommitExecutor({ ...target, authority: remote, genesis, maxJournalEntries: 20, resourceKind: "main", mainCheckpointV2: gateway });
          assert.equal((await recovery.reconcileCommitted()).reconciled, true);
          assert.equal(confirmations, 1);
          assert.equal(db.prepare("SELECT count(*) n FROM suppressions").get().n, 1);
          assert.equal(db.prepare("SELECT count(*) n FROM posta_freshness_log").get().n, 1);
        }
      } finally { recovery?.close(); closeMainCheckpointV2Gateway(gateway); if (db.isTransaction) db.exec("ROLLBACK"); db.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
test("migration tree construction rollback restores complete V1 and refuses a mismatched source commitment", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE contacts(id TEXT PRIMARY KEY); CREATE TABLE jobs(id TEXT); CREATE TABLE suppressions(email TEXT); CREATE TABLE intake_replay_applied(id TEXT); INSERT INTO contacts VALUES(NULL),(NULL); BEGIN");
    const source = options(db, "old"), target = options(db), before = computeMainCommitment(source).commitment;
    assert.throws(() => prepareMainCheckpointV2Migration({ source, target, expectedSourceCommitment: "0".repeat(64) }));
    assert.equal(computeMainCommitment(source).commitment, before);
    const prepared = prepareMainCheckpointV2Migration({ source, target, expectedSourceCommitment: before });
    assert.equal(prepared.activationPermitted, false); assert.equal(prepared.migrationLinkComplete, false);
    db.exec("ROLLBACK; BEGIN"); assert.equal(computeMainCommitment(source).commitment, before);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name LIKE 'posta_main_v2_%'").get().n, 0);
    db.exec("ROLLBACK");
  } finally { db.close(); }
});
test("unported business readers retain full physical validation before external reservation", async () => {
  const f = fixture(); let executor, reservations = 0;
  try {
    const trigger = f.db.prepare("SELECT sql FROM sqlite_schema WHERE name='posta_v2_capture_update_contacts'").get().sql;
    f.db.exec("BEGIN; DROP TRIGGER posta_v2_capture_update_contacts; UPDATE contacts SET value=x'ffff'");
    f.db.exec(trigger); f.db.exec("COMMIT");
    executor = createAsyncCommitExecutor({ ...f.target, authority: { ...authority(), async reserve() { reservations++; return { transport: "RESPONSE_RECEIVED" }; } },
      genesis: f.genesis, maxJournalEntries: 20, resourceKind: "main", mainCheckpointV2: f.gateway });
    await assert.rejects(executor.run({ db: f.db, phase: "replay-main" }, insert));
    assert.equal(reservations, 0);
  } finally { executor?.close(); closeMainCheckpointV2Gateway(f.gateway); f.db.close(); }
});
