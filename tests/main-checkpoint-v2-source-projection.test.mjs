import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import { prepareMainCheckpointV2Migration, openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway,
  beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation } from "../server/intake/main-checkpoint-v2-gateway.mjs";
import { rebuildMainCheckpointV2SourceProjection, verifyMainCheckpointV2MigrationCopy } from "../server/intake/main-checkpoint-v2-source-projection.mjs";
import { loadMigrations } from "../server/migrations/runner.mjs";

const digest = path => createHash("sha256").update(readFileSync(path)).digest("hex");
async function fixture({ fullSchema = false, differentCopy = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "posta-v2-projection-")), sourcePath = join(dir, "source.sqlite"), targetPath = join(dir, "target.sqlite");
  const build = new DatabaseSync(sourcePath);
  if (fullSchema) {
    build.exec("BEGIN; CREATE TABLE schema_migrations(id TEXT PRIMARY KEY,name TEXT NOT NULL,checksum TEXT NOT NULL,applied_at TEXT NOT NULL,reversible INTEGER NOT NULL CHECK(reversible IN (0,1)),description TEXT NOT NULL)");
    for (const migration of await loadMigrations()) {
      migration.up(build);
      build.prepare("INSERT INTO schema_migrations VALUES(?,?,?,?,?,?)").run(migration.id, migration.name, migration.checksum, "2026-12-02T00:00:00.000Z", migration.reversible ? 1 : 0, migration.description);
    }
    build.exec("COMMIT");
  }
  else {
    build.exec("CREATE TABLE contacts(tenant TEXT,id TEXT PRIMARY KEY,value BLOB,g TEXT GENERATED ALWAYS AS(hex(value)) STORED); CREATE TABLE jobs(id INTEGER); CREATE TABLE suppressions(tenant TEXT,email TEXT); CREATE TABLE intake_replay_applied(id TEXT); CREATE TABLE business_history(event TEXT,value BLOB); INSERT INTO contacts(tenant,id,value) VALUES('t',NULL,x'00ff'),('t',NULL,x'00ff'),('t','p',x'00'); INSERT INTO jobs VALUES(-10),(2); INSERT INTO suppressions VALUES('t',CAST(x'ff0041' AS TEXT)); INSERT INTO business_history VALUES('immutable',x'ff00')");
  }
  build.close(); copyFileSync(sourcePath, targetPath);
  const sourceDb = new DatabaseSync(sourcePath, { readOnly: true }), targetDb = new DatabaseSync(targetPath);
  sourceDb.exec("PRAGMA query_only=ON; BEGIN"); targetDb.exec("BEGIN");
  const base = { installationId: "installation", storeId: "main", policyVersion: "policy", assertFence: () => true, maxRows: 10000, maxBytes: 10000000, maxNodes: 1000000 };
  const source = { ...base, db: sourceDb, generationId: "old-generation", epochId: "old-epoch", integrityKey: Buffer.alloc(32, 4) };
  const target = { ...base, db: targetDb, generationId: "new-generation", epochId: "new-epoch", integrityKey: Buffer.alloc(32, 8) };
  const expectedSourceCommitment = computeMainCommitment(source).commitment;
  if (differentCopy) targetDb.exec("INSERT INTO business_history VALUES('different copy',x'00')");
  const sourceOnCopy = { ...source, db: targetDb };
  const prepared = prepareMainCheckpointV2Migration({ source: sourceOnCopy, target, expectedSourceCommitment: computeMainCommitment(sourceOnCopy).commitment });
  const args = { source, target, expectedSourceCommitment, expectedGenesisRoot: prepared.root };
  return { args, prepared, sourcePath, close() { sourceDb.close(); targetDb.close(); rmSync(dir, { recursive: true, force: true }); } };
}
test("sealed readonly V1 projects into independently keyed V2 and verifies the physical copy without changing source bytes", async () => {
  const f = await fixture();
  try {
    const before = digest(f.sourcePath), evidence = verifyMainCheckpointV2MigrationCopy(f.args);
    assert.equal(evidence.sourceCommitment, f.args.expectedSourceCommitment);
    assert.equal(evidence.sourceRebuildRoot, f.prepared.root); assert.equal(evidence.targetRebuildRoot, f.prepared.root);
    assert.equal(evidence.schemaHash, f.prepared.schema); assert.equal(evidence.indexCatalogHash, f.prepared.indexCatalogHash);
    assert.equal(evidence.activationPermitted, false); assert.equal(evidence.authorityVerified, false);
    assert.equal(f.args.target.db.prepare("SELECT count(*) n FROM contacts WHERE id IS NULL").get().n, 2);
    assert.equal(digest(f.sourcePath), before);
    assert.equal(f.args.source.db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name LIKE 'posta_main_v2_%'").get().n, 0);
  } finally { f.close(); }
});
test("projection qualifies the full additive 0013 application schema without omitting schema_migrations", async () => {
  const f = await fixture({ fullSchema: true });
  try {
    const evidence = verifyMainCheckpointV2MigrationCopy(f.args);
    assert.equal(evidence.sourceRebuildRoot, f.prepared.root);
    assert.equal(evidence.rowCount, f.args.source.db.prepare("SELECT (SELECT count(*) FROM schema_migrations)+(SELECT count(*) FROM campaign_queue_quota) n").get().n);
    assert.ok(f.args.source.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='campaign_schedule_staging'").get());
  } finally { f.close(); }
});
test("reopen after a legitimate V2 commit still projects source to genesis while copy qualification requires genesis", async () => {
  const f = await fixture(); let gateway;
  try {
    gateway = openMainCheckpointV2Gateway({ ...f.args.target, expectedRoot: f.prepared.root });
    beginMainCheckpointV2Mutation(gateway, f.prepared.root);
    f.args.target.db.exec("UPDATE contacts SET value=x'0102' WHERE id='p'");
    const next = finishMainCheckpointV2Mutation(gateway); closeMainCheckpointV2Gateway(gateway);
    assert.notEqual(next.commitment, f.prepared.root);
    assert.equal(rebuildMainCheckpointV2SourceProjection(f.args).sourceRebuildRoot, f.prepared.root);
    assert.throws(() => verifyMainCheckpointV2MigrationCopy(f.args));
    gateway = openMainCheckpointV2Gateway({ ...f.args.target, expectedRoot: next.commitment });
  } finally { closeMainCheckpointV2Gateway(gateway); f.close(); }
});
test("projection refuses a different source commitment, different copy, unsupported business schema transformation or absent fence", async () => {
  const f = await fixture();
  try {
    assert.throws(() => rebuildMainCheckpointV2SourceProjection({ ...f.args, expectedSourceCommitment: "0".repeat(64) }));
    assert.throws(() => rebuildMainCheckpointV2SourceProjection({ ...f.args, source: { ...f.args.source, assertFence: () => false } }));
    assert.throws(() => rebuildMainCheckpointV2SourceProjection({ ...f.args, target: { ...f.args.target, generationId: f.args.source.generationId } }));
    f.args.target.db.exec("CREATE INDEX changed_business_schema ON business_history(event)");
    assert.throws(() => rebuildMainCheckpointV2SourceProjection(f.args));
  } finally { f.close(); }
  const different = await fixture({ differentCopy: true });
  try { assert.throws(() => verifyMainCheckpointV2MigrationCopy(different.args)); }
  finally { different.close(); }
});
