import { DatabaseSync } from "node:sqlite";
import { openMainCheckpointV2Gateway } from "../../server/intake/main-checkpoint-v2-gateway.mjs";
import { createAsyncCommitExecutor } from "../../server/intake/async-commit-executor.mjs";
const [path, stage, rawGenesis] = process.argv.slice(2), genesis = JSON.parse(rawGenesis), db = new DatabaseSync(path);
db.function("posta_crash", () => { if (stage === "before-commit") process.kill(process.pid, "SIGKILL"); return 0; });
const options = { db, installationId: "installation", storeId: "main", generationId: "new-generation", epochId: "epoch", policyVersion: "policy",
  integrityKey: Buffer.alloc(32, 7), assertFence: () => true, maxRows: 1000, maxBytes: 1000000, maxNodes: 100000 };
db.exec("BEGIN"); const gateway = openMainCheckpointV2Gateway({ ...options, expectedRoot: genesis.snapshot }); db.exec("COMMIT");
const authority = { async reserve() { return { transport: "RESPONSE_RECEIVED" }; }, async confirm() { process.kill(process.pid, "SIGKILL"); },
  async observe() { return { transport: "RESPONSE_RECEIVED", remoteState: "PREPARED" }; } };
const executor = createAsyncCommitExecutor({ ...options, authority, genesis, maxJournalEntries: 20, resourceKind: "main", mainCheckpointV2: gateway });
const realExec = db.exec.bind(db);
db.exec = sql => { if (sql === "COMMIT" && stage === "before-commit") process.kill(process.pid, "SIGKILL"); return realExec(sql); };
await executor.run({ db, phase: "replay-main" }, view => view.prepare("INSERT OR IGNORE INTO suppressions(tenant,email,created) VALUES(?,?,?)").run("tenant", "a@example.invalid", "now"));
throw new Error("crash boundary was not reached");
