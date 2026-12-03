import { supportedApplicationSchema } from "./supported-application-schema.mjs";
// Diagnostic only for a quiesced, standalone snapshot; this is not a host
// authority, a SQLite fencing mechanism, or permission to open the live DB.
// An immutable SQLite connection deliberately ignores WAL, so any WAL/SHM
// beside the snapshot causes refusal, including empty files.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { inspectDatabase, loadMigrations } from "./migrations/runner.mjs";

function observedSnapshot(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path !== resolve(path) || realpathSync(path) !== path || existsSync(`${path}-wal`) || existsSync(`${path}-shm`)) throw new Error("Snapshot indisponível.");
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Snapshot indisponível.");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
}

export async function inspectOfflineBootstrapSnapshot(path) {
  let db;
  try {
    const before = observedSnapshot(path);
    const migrations = await loadMigrations();
    db = new DatabaseSync(`${pathToFileURL(path).href}?immutable=1`, { readOnly: true });
    db.exec("PRAGMA query_only=ON; BEGIN");
    const status = inspectDatabase(db, migrations, {});
    if (!supportedApplicationSchema(status)) throw new Error("Catálogo incompatível.");
    db.exec("COMMIT");
    db.close();
    db = null;
    const after = observedSnapshot(path);
    if (before.some((value, index) => value !== after[index])) throw new Error("Snapshot alterado.");
    return Object.freeze({ catalogVersion: status.schemaVersion, catalogVerified: true, operationalReady: false });
  } catch {
    try { db?.close(); } catch {}
    throw new Error("Inspeção de snapshot indisponível.");
  }
}
