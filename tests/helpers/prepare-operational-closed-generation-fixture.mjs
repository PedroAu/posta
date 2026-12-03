// Disposable Linux/systemd preparation for OPERATIONAL_CLOSED_GENERATION_V1.
import { chmodSync, chownSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createStore } from "../../server/db.mjs";
import { initializeManagedSpoolSchema } from "../../server/intake/spool-schema.mjs";
import { applyUp, loadMigrations } from "../../server/migrations/runner.mjs";

const mainPath = "/opt/posta/data/posta.db";
const spoolPath = "/var/lib/posta-coordinator/spool.db";
const fail = () => new Error("operational closed fixture unavailable");

if (
	process.platform !== "linux" ||
	process.geteuid?.() !== 0 ||
	process.env.NODE_ENV !== "test" ||
	process.env.POSTA_OPERATIONAL_CLOSED_FIXTURE !== "1" ||
	process.argv.length !== 2 ||
	readFileSync("/run/posta-operational-closed-fixture-only", "utf8") !==
		"disposable-operational-closed\n"
)
	throw fail();
const uid = Number.parseInt(process.env.POSTA_COORDINATOR_UID ?? "", 10);
const gid = Number.parseInt(process.env.POSTA_CHANNEL_GID ?? "", 10);
if (![uid, gid].every((value) => Number.isSafeInteger(value) && value > 0))
	throw fail();

const store = createStore(mainPath);
applyUp({
	db: store.db,
	databasePath: mainPath,
	migrations: await loadMigrations(),
	backupDirectory: "/run/posta-operational-closed-migration-backups",
	env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" },
});
store.db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE");
store.db.close();

const spool = new DatabaseSync(spoolPath);
spool.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
try {
	initializeManagedSpoolSchema(spool);
	spool.exec("COMMIT");
} catch (error) {
	if (spool.isTransaction) spool.exec("ROLLBACK");
	throw error;
}
spool.exec("PRAGMA journal_mode=DELETE");
spool.close();

for (const path of [mainPath, spoolPath]) {
	chownSync(path, uid, gid);
	chmodSync(path, 0o640);
}
