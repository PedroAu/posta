// Synthetic local benchmark. Does not open an operational DB or send messages.
import { DatabaseSync } from "node:sqlite";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import { prepareMainCheckpointV2Migration, openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway, pageMainCheckpointV2RevisionMembers,
  beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation, computeMainCheckpointV2Gateway } from "../server/intake/main-checkpoint-v2-gateway.mjs";

const sizes = (process.argv[2] ?? "64,256").split(",").map(Number);
if (sizes.some(n => !Number.isSafeInteger(n) || n < 1 || n > 10000)) throw new Error("Synthetic size must be 1..10000");
const results = [];
for (const size of sizes) {
  const db = new DatabaseSync(":memory:"); let gateway;
  try {
    db.exec("BEGIN; CREATE TABLE contacts(id TEXT PRIMARY KEY,value TEXT); CREATE TABLE jobs(id TEXT); CREATE TABLE suppressions(email TEXT); CREATE TABLE intake_replay_applied(id TEXT); CREATE TABLE campaign_revision_members(revision TEXT NOT NULL,contact TEXT NOT NULL,email TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(revision,contact)); CREATE TABLE campaign_schedule_intents(id TEXT PRIMARY KEY,tenant TEXT,due_at TEXT)");
    const insert = db.prepare("INSERT INTO campaign_revision_members VALUES('r',?,?,?)");
    for (let i = 0; i < size; i++) insert.run(String(i).padStart(8, "0"), `${i}@example.invalid`, `Synthetic ${i}`);
    const target = { db, installationId: "synthetic", storeId: "main", generationId: "new", epochId: "e", policyVersion: "p", integrityKey: Buffer.alloc(32, 7), assertFence: () => true, maxRows: size + 100, maxBytes: 100000000, maxNodes: 3000000 };
    const source = { ...target, generationId: "old" }, expectedSourceCommitment = computeMainCommitment(source).commitment;
    let started = performance.now();
    const migration = prepareMainCheckpointV2Migration({ source, target, expectedSourceCommitment });
    const migrationMs = performance.now() - started;
    started = performance.now(); gateway = openMainCheckpointV2Gateway({ ...target, expectedRoot: migration.root }); const reopenMs = performance.now() - started;
    db.exec("COMMIT");
    const histogram = monitorEventLoopDelay({ resolution: 1 }); histogram.enable();
    await new Promise(resolve => setTimeout(resolve, 5));
    const pageMs = []; let cursor, rows = 0;
    do {
      await new Promise(resolve => setImmediate(resolve)); db.exec("BEGIN"); started = performance.now();
      const page = pageMainCheckpointV2RevisionMembers(gateway, { expectedGlobalRoot: migration.root, tenant: "t", revision: "r", cursor, limit: 128 });
      pageMs.push(performance.now() - started); rows += page.rows.length; cursor = page.nextCursor; db.exec("COMMIT");
    } while (cursor);
    await new Promise(resolve => setTimeout(resolve, 5)); histogram.disable();
    db.exec("BEGIN"); started = performance.now(); beginMainCheckpointV2Mutation(gateway, migration.root);
    db.exec("INSERT INTO jobs VALUES('unrelated')"); finishMainCheckpointV2Mutation(gateway); const unrelatedMutationMs = performance.now() - started;
    const newRoot = computeMainCheckpointV2Gateway(gateway).commitment; db.exec("COMMIT");
    if (rows !== size || newRoot === migration.root) throw new Error("Benchmark integrity mismatch");
    results.push({ rows: size, migrationMs, reopenMs, pageLimit: 128, pages: pageMs.length, pageMs,
      eventLoopDelayMaxMs: histogram.max / 1e6, unrelatedMutationMs,
      primaryNodes: db.prepare("SELECT count(*) n FROM posta_main_v2_tree_nodes").get().n,
      orderedNodes: db.prepare("SELECT count(*) n FROM posta_main_v2_index_nodes").get().n,
      rssBytes: process.memoryUsage().rss });
  } finally { closeMainCheckpointV2Gateway(gateway); db.close(); }
}
process.stdout.write(`${JSON.stringify({ version: 1, node: process.version, synthetic: true, ac9Accepted: false,
  limitation: "Measures internal authenticated pages and event loop only; no HTTP probes, provider, supervisor or runtime staging composition.", results }, null, 2)}\n`);
