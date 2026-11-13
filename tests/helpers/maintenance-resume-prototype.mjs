import { randomUUID } from "node:crypto";
import { maintenanceStatus } from "../../server/maintenance.mjs";

// TEST-ONLY proof of transactional predicates. The callbacks are synthetic;
// they are not an operational attestor, and this file is not a production CLI.
export function resumePrototype(db, { session, owner, generation, evidenceDigest, env, verifyFixture, now = Date.now(), testHook = () => {} }) {
  if (!/^[a-f0-9]{64}$/.test(session || "") || !owner ||
      !/^[a-f0-9]{64}$/.test(evidenceDigest || "") || typeof verifyFixture !== "function") {
    throw new Error("Parâmetros inválidos.");
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const user = db.prepare(`SELECT users.id,users.email,tenants.demo FROM sessions
      JOIN users ON users.id=sessions.user JOIN tenants ON tenants.id=users.tenant
      WHERE sessions.token=? AND sessions.expires>?`).get(session, now);
    if (!user || user.demo || user.email.toLowerCase() !== owner.toLowerCase()) throw new Error("Não autorizado.");
    const current = db.prepare("SELECT value FROM meta WHERE key='posta_maintenance_generation'").get()?.value;
    const status = maintenanceStatus(db);
    if (!status.active || !status.drained || !current || current !== generation ||
        env.SEND_ENABLED !== "false" || env.TEST_SEND_ENABLED !== "false") {
      throw new Error("Manutenção não pode ser encerrada.");
    }
    // Synchronous only, while holding the write lock. The caller must verify
    // schema/ledger/evidence and external fencing; the fixture cannot do that.
    if (verifyFixture({ db, generation, evidenceDigest }) !== true) throw new Error("Evidência recusada.");
    db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(
      `posta_maintenance_audit:${randomUUID()}`,
      JSON.stringify({ action: "resume_test_only", userId: user.id, generation, evidenceDigest, at: new Date(now).toISOString() }),
    );
    testHook("after-audit");
    db.prepare("UPDATE meta SET value='inactive' WHERE key='posta_maintenance_state'").run();
    testHook("after-state");
    db.exec("COMMIT");
    testHook("after-commit");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}
