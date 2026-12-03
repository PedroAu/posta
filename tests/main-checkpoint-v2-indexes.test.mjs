import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import { rebuildInstalledMainCheckpointV2, closeMainCheckpointV2 } from "../server/intake/main-checkpoint-v2.mjs";
import { prepareMainCheckpointV2Migration, openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway, beginMainCheckpointV2Mutation,
  finishMainCheckpointV2Mutation, computeMainCheckpointV2Gateway, pageMainCheckpointV2RevisionMembers, pageMainCheckpointV2DueIntents } from "../server/intake/main-checkpoint-v2-gateway.mjs";

const cutoff = "2026-12-02T12:00:00.000Z";
function fixture() {
  const db = new DatabaseSync(":memory:"); db.exec(`BEGIN;
    CREATE TABLE contacts(id TEXT PRIMARY KEY,value BLOB); CREATE TABLE jobs(id TEXT); CREATE TABLE suppressions(email TEXT); CREATE TABLE intake_replay_applied(id TEXT);
    CREATE TABLE campaign_revision_members(revision TEXT NOT NULL,contact TEXT NOT NULL,email TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(revision,contact),UNIQUE(revision,email));
    CREATE TABLE campaign_schedule_intents(id TEXT PRIMARY KEY NOT NULL,tenant TEXT NOT NULL,campaign TEXT NOT NULL,revision TEXT NOT NULL,mode TEXT NOT NULL,due_at TEXT NOT NULL,input_offset TEXT NOT NULL,actor TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE campaign_schedule_audit(intent_id TEXT,action TEXT);
    CREATE TRIGGER member_fanout AFTER INSERT ON contacts BEGIN INSERT INTO campaign_revision_members VALUES('r',NEW.id,NEW.id||'@example.invalid','from trigger'); END;`);
  for (const id of ["a", "b", "c", "d", "é", "😀"]) db.prepare("INSERT INTO campaign_revision_members VALUES('r',?,?,?)").run(id, `${id}@example.invalid`, `Nome ${id}`);
  db.prepare("INSERT INTO campaign_revision_members VALUES('other','x','x@example.invalid','Other')").run();
  for (const [id, tenant, date] of [["i1", "t", cutoff], ["i2", "t", cutoff], ["i3", "t", "2026-12-02T12:00:00.001Z"], ["i4", "u", cutoff]])
    db.prepare("INSERT INTO campaign_schedule_intents VALUES(?,?,?,'r','ses',?,'Z','actor',?)").run(id, tenant, `campaign-${id}`, date, cutoff);
  db.exec("INSERT INTO campaign_schedule_audit VALUES('i1','cancel')");
  const target = { db, installationId: "i", storeId: "main", generationId: "new", epochId: "e", policyVersion: "p", integrityKey: Buffer.alloc(32, 5), assertFence: () => true, maxRows: 1000, maxBytes: 1000000, maxNodes: 100000 };
  const source = { ...target, generationId: "old" }, expectedSourceCommitment = computeMainCommitment(source).commitment;
  const migration = prepareMainCheckpointV2Migration({ source, target, expectedSourceCommitment });
  const gateway = openMainCheckpointV2Gateway({ ...target, expectedRoot: migration.root }); return { db, target, gateway, root: migration.root };
}
function root(f) { return computeMainCheckpointV2Gateway(f.gateway).commitment; }
function oracle(f) {
  const rebuilt = rebuildInstalledMainCheckpointV2(f.target);
  try { assert.equal(rebuilt.root, root(f)); assert.equal(rebuilt.indexState.indexes.length, 6); }
  finally { closeMainCheckpointV2(rebuilt); }
}
function close(f) { closeMainCheckpointV2Gateway(f.gateway); f.db.close(); }
test("members cursor is bound to index root, while each page binds the current global root", () => {
  const f = fixture();
  try {
    const request = { expectedGlobalRoot: f.root, tenant: "t", revision: "r", limit: 2 };
    const first = pageMainCheckpointV2RevisionMembers(f.gateway, request); assert.deepEqual(first.rows.map(row => row.contact), ["a", "b"]);
    beginMainCheckpointV2Mutation(f.gateway, f.root); f.db.exec("INSERT INTO jobs VALUES('unrelated')"); finishMainCheckpointV2Mutation(f.gateway);
    const changed = root(f); assert.notEqual(changed, f.root);
    assert.throws(() => pageMainCheckpointV2RevisionMembers(f.gateway, { ...request, cursor: first.nextCursor }));
    const second = pageMainCheckpointV2RevisionMembers(f.gateway, { ...request, expectedGlobalRoot: changed, cursor: first.nextCursor });
    assert.deepEqual(second.rows.map(row => row.contact), ["c", "d"]); assert.equal(second.indexRoot, first.indexRoot);
    beginMainCheckpointV2Mutation(f.gateway, changed); f.db.exec("UPDATE campaign_schedule_intents SET due_at='2026-12-01T00:00:00.000Z' WHERE id='i3'"); finishMainCheckpointV2Mutation(f.gateway);
    const third = pageMainCheckpointV2RevisionMembers(f.gateway, { ...request, expectedGlobalRoot: root(f), cursor: second.nextCursor });
    assert.deepEqual(third.rows.map(row => row.contact), ["é", "😀"]); assert.equal(third.indexRoot, first.indexRoot); assert.equal(third.complete, true); oracle(f);
    beginMainCheckpointV2Mutation(f.gateway, root(f)); f.db.exec("INSERT INTO contacts VALUES('fanout',x'00')"); finishMainCheckpointV2Mutation(f.gateway);
    assert.throws(() => pageMainCheckpointV2RevisionMembers(f.gateway, { ...request, expectedGlobalRoot: root(f), cursor: first.nextCursor }), { code: "INDEX_CURSOR_STALE" });
    oracle(f);
  } finally { close(f); }
});
test("due-intent index is inclusive, tenant-bound, and never hides terminal intentions", () => {
  const f = fixture();
  try {
    const page = pageMainCheckpointV2DueIntents(f.gateway, { expectedGlobalRoot: f.root, tenant: "t", cutoff, limit: 1 });
    assert.equal(page.rows[0].id, "i1");
    const next = pageMainCheckpointV2DueIntents(f.gateway, { expectedGlobalRoot: f.root, tenant: "t", cutoff, cursor: page.nextCursor, limit: 1 });
    assert.equal(next.rows[0].id, "i2"); assert.equal(next.complete, true);
    assert.throws(() => pageMainCheckpointV2DueIntents(f.gateway, { expectedGlobalRoot: f.root, tenant: "u", cutoff, cursor: page.nextCursor, limit: 1 }));
    assert.throws(() => pageMainCheckpointV2DueIntents(f.gateway, { expectedGlobalRoot: f.root, tenant: "t", cutoff: "2026-12-02T12:00:00Z" }));
    assert.throws(() => pageMainCheckpointV2DueIntents(f.gateway, { expectedGlobalRoot: f.root, tenant: "t", cutoff: "2026-02-30T00:00:00.000Z" }));
    oracle(f);
  } finally { close(f); }
});
test("capture updates both ordered indexes through replace, delete, trigger fanout and rollback", () => {
  const f = fixture();
  try {
    f.db.exec("SAVEPOINT discard"); beginMainCheckpointV2Mutation(f.gateway, f.root);
    f.db.exec("INSERT OR REPLACE INTO campaign_revision_members VALUES('r','replacement','a@example.invalid','New'); DELETE FROM campaign_schedule_intents WHERE id='i2'; INSERT INTO contacts VALUES('triggered',x'ff')");
    finishMainCheckpointV2Mutation(f.gateway); oracle(f);
    const members = pageMainCheckpointV2RevisionMembers(f.gateway, { expectedGlobalRoot: root(f), tenant: "t", revision: "r" });
    assert.ok(members.rows.some(row => row.contact === "triggered")); assert.ok(members.rows.some(row => row.contact === "replacement")); assert.ok(!members.rows.some(row => row.contact === "a"));
    assert.equal(pageMainCheckpointV2DueIntents(f.gateway, { expectedGlobalRoot: root(f), tenant: "t", cutoff }).rows.length, 1);
    f.db.exec("ROLLBACK TO discard; RELEASE discard"); assert.equal(root(f), f.root); oracle(f);
  } finally { close(f); }
});
test("physical row substitution and unowned index nodes cannot authorize a page or reopen", () => {
  const f = fixture();
  try {
    const ddl = f.db.prepare("SELECT sql FROM sqlite_schema WHERE name='posta_v2_capture_update_campaign_revision_members'").get().sql;
    f.db.exec("SAVEPOINT corrupt; DROP TRIGGER posta_v2_capture_update_campaign_revision_members; UPDATE campaign_revision_members SET name='substituted' WHERE revision='r' AND contact='a'"); f.db.exec(ddl);
    assert.throws(() => pageMainCheckpointV2RevisionMembers(f.gateway, { expectedGlobalRoot: f.root, tenant: "t", revision: "r" }));
    f.db.exec("ROLLBACK TO corrupt; RELEASE corrupt");
    closeMainCheckpointV2Gateway(f.gateway);
    f.db.prepare("INSERT INTO posta_main_v2_index_nodes VALUES('unowned','00',?,x'00',NULL,NULL,'00','00',1,?)").run("0".repeat(64), "0".repeat(64));
    assert.throws(() => openMainCheckpointV2Gateway({ ...f.target, expectedRoot: f.root }));
  } finally { close(f); }
});
test("index migration rejects invalid UTF-8, non-text key and noncanonical due time without silently omitting rows", () => {
  for (const invalid of ["UPDATE campaign_revision_members SET contact=CAST(x'80' AS TEXT) WHERE contact='a'", "UPDATE campaign_schedule_intents SET due_at='2026-12-02T12:00:00Z' WHERE id='i1'"]) {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("BEGIN; CREATE TABLE contacts(id TEXT); CREATE TABLE jobs(id TEXT); CREATE TABLE suppressions(email TEXT); CREATE TABLE intake_replay_applied(id TEXT); CREATE TABLE campaign_revision_members(revision TEXT,contact TEXT,email TEXT,name TEXT); CREATE TABLE campaign_schedule_intents(id TEXT,tenant TEXT,due_at TEXT); INSERT INTO campaign_revision_members VALUES('r','a','e','n'); INSERT INTO campaign_schedule_intents VALUES('i1','t','2026-12-02T12:00:00.000Z')");
      db.exec(invalid);
      const target = { db, installationId: "i", storeId: "main", generationId: "new", epochId: "e", policyVersion: "p", integrityKey: Buffer.alloc(32), assertFence: () => true, maxRows: 1000, maxBytes: 1000000 }, source = { ...target, generationId: "old" };
      const before = computeMainCommitment(source).commitment;
      assert.throws(() => prepareMainCheckpointV2Migration({ source, target, expectedSourceCommitment: before }));
    } finally { db.close(); }
  }
});
