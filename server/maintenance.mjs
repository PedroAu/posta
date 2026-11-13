import { randomUUID } from "node:crypto";

const STATE = "posta_maintenance_state";
const GENERATION = "posta_maintenance_generation";
const LEASE_PREFIX = "posta_maintenance_lease:";

// The absence of a row preserves the legacy application's normal operation.
// An unknown value is never interpreted as permission to run.
export function maintenanceActive(db) {
  const row = db.prepare("SELECT value FROM meta WHERE key=?").get(STATE);
  if (!row || row.value === "inactive") return false;
  if (row.value === "active") return true;
  throw new Error("Estado de manutenção inválido; operação bloqueada.");
}

export function maintenanceStatus(db) {
  const active = maintenanceActive(db);
  const leases = db.prepare("SELECT COUNT(*) AS n FROM meta WHERE substr(key,1,?)=?").get(LEASE_PREFIX.length, LEASE_PREFIX).n;
  const processing = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='processing'").get().n;
  return { active, leases, processing, drained: active && leases === 0 && processing === 0 };
}

// A durable lease is acquired atomically against activation. A crash or an
// aborted response leaves it behind: inspection must not call that drained.
export function acquireOperation(db, kind) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (maintenanceActive(db)) {
      db.exec("ROLLBACK");
      return null;
    }
    const key = LEASE_PREFIX + randomUUID();
    db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(key, kind);
    db.exec("COMMIT");
    let released = false;
    return () => {
      if (!released) {
        db.prepare("DELETE FROM meta WHERE key=?").run(key);
        released = true;
      }
    };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

export function activateMaintenance(db, actor = "local-operator") {
  if (!/^[a-zA-Z0-9._@-]{1,100}$/.test(actor)) throw new Error("Identificação do operador inválida.");
  db.exec("BEGIN IMMEDIATE");
  try {
    // Check invalid prior values before updating; do not silently repair them.
    const wasActive = maintenanceActive(db);
    if (!wasActive) {
      // A fresh unpredictable generation prevents an old inspection from
      // authorizing a subsequent maintenance window.
      db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(GENERATION, randomUUID());
    }
    db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(STATE, "active");
    db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(`posta_maintenance_audit:${randomUUID()}`, JSON.stringify({ action: "activate", actor, at: new Date().toISOString() }));
    const status = maintenanceStatus(db);
    db.exec("COMMIT");
    return status;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}
