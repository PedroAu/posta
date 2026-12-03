// Disposable Linux/systemd fixture preparation. This file is never imported by
// the production entrypoint and only writes fixed synthetic paths after an
// explicit container marker is present.
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, chownSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createStore } from "../../server/db.mjs";
import { initializeManagedSpoolSchema } from "../../server/intake/spool-schema.mjs";
import { applyUp, loadMigrations } from "../../server/migrations/runner.mjs";

const source = "/var/lib/posta-recovery/candidate";
const mainPath = `${source}/main.sqlite`;
const spoolPath = `${source}/spool.sqlite`;
const dirtyPath = `${source}/generation.dirty`;
const manifestPath = "/etc/posta/recovery/posta-recovery-manifest.json";
const fail = () => new Error("recovery-only systemd fixture unavailable");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

if (
	process.platform !== "linux" ||
	process.geteuid?.() !== 0 ||
	process.env.NODE_ENV !== "test" ||
	process.env.POSTA_RECOVERY_FIXTURE !== "1" ||
	process.argv.length !== 2 ||
	readFileSync("/run/posta-recovery-fixture-only", "utf8") !==
		"disposable-recovery-only\n"
)
	throw fail();
const group = Number.parseInt(process.env.POSTA_RECOVERY_FIXTURE_GID ?? "", 10);
if (!Number.isSafeInteger(group) || group <= 0) throw fail();

const generationId = randomUUID();
const store = createStore(mainPath);
applyUp({
	db: store.db,
	databasePath: mainPath,
	migrations: await loadMigrations(),
	backupDirectory: "/run/posta-recovery-fixture-backups",
	env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" },
});
store.db
	.prepare("INSERT INTO intake_replay_applied VALUES(?,?,?,?)")
	.run(
		"fixture-install",
		"fixture-applied",
		Buffer.from([1]),
		"2026-01-01T00:00:00.000Z",
	);
store.db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE");
store.db.close();

const spool = new DatabaseSync(spoolPath);
spool.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
initializeManagedSpoolSchema(spool);
spool.exec("COMMIT");
spool
	.prepare(
		"INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
	)
	.run(
		"fixture-pending",
		"fixture-install",
		"fixture-tenant",
		generationId,
		"unsubscribe",
		"fixture-policy",
		Buffer.alloc(32, 1),
		Buffer.alloc(32, 2),
		"fixture-key",
		"fixture-epoch",
		Buffer.alloc(12, 3),
		Buffer.from("fixture-cipher"),
		Buffer.alloc(16, 4),
		"2026-01-01T00:00:00.000Z",
		"pending",
	);
spool.close();

const dirty = {
	boot: randomUUID(),
	generation: generationId,
	invocation: "a".repeat(32),
	v: 1,
};
writeFileSync(dirtyPath, `${JSON.stringify(dirty)}\n`, { mode: 0o440 });
for (const path of [mainPath, spoolPath, dirtyPath]) {
	chownSync(path, 0, group);
	chmodSync(path, 0o440);
}
const manifest = {
	version: 1,
	installationId: "fixture-install",
	storeId: "fixture-spool",
	generationId,
	epochId: "fixture-epoch",
	policyVersion: "fixture-policy",
	rootDigest: "1".repeat(64),
	bindingDigest: "2".repeat(64),
	mainSha256: sha256(readFileSync(mainPath)),
	spoolSha256: sha256(readFileSync(spoolPath)),
	dirtySha256: sha256(readFileSync(dirtyPath)),
};
writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`, { mode: 0o400 });
chownSync(manifestPath, 0, 0);
chmodSync(manifestPath, 0o400);
