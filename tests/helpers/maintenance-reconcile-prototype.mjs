// TEST-ONLY: this is a transaction model, not an operational reconciliation
// command. A caller-supplied fixture callback cannot prove process fencing,
// evidence provenance, coverage of legacy holders, or provider outcomes.
// ownerUserId and tenantId are fixed by trusted fixture composition, never
// accepted as authority from an operation. This is not authentication for a
// real host: production would need an independent trusted identity source.
export function createLegacyFixtureReconciler(db, { ownerUserId, tenantId, clock }) {
  if (typeof ownerUserId !== "string" || !ownerUserId || typeof tenantId !== "string" || !tenantId || typeof clock !== "function") throw new Error("Contexto inválido.");
  return function reconcileLegacyFixture(input) {
  const { session, generation, operationId, leaseKey, expectedKind, evidenceDigest, classify, verifyFixture, testHook = () => {} } = input;
  if (!/^[a-f0-9]{64}$/.test(session || "") ||
      !/^[a-f0-9]{32}$/.test(operationId || "") || !/^[a-f0-9]{64}$/.test(evidenceDigest || "") ||
      !/^posta_maintenance_lease:[a-f0-9-]{36}$/.test(leaseKey || "") ||
      !["startup", "http", "worker"].includes(expectedKind) ||
      !["local_no_external_effect", "external_result_unknown"].includes(classify) ||
      typeof verifyFixture !== "function") throw new Error("Parâmetros inválidos.");
  const auditKey = `fixture_reconciliation:${operationId}`;
  db.exec("BEGIN IMMEDIATE");
  try {
    // The clock and session are read only after obtaining the SQLite write
    // lock, so waiting for another transaction cannot predate authorization.
    const now = clock();
    if (!Number.isSafeInteger(now) || now < 0 || now > 8640000000000000) throw new Error("Relógio inválido.");
    const user = db.prepare(`SELECT users.id,users.tenant,tenants.demo FROM sessions
      JOIN users ON users.id=sessions.user JOIN tenants ON tenants.id=users.tenant
      WHERE sessions.token=? AND sessions.expires>?`).get(session, now);
    if (!user || user.demo || user.id !== ownerUserId || user.tenant !== tenantId) throw new Error("Não autorizado.");
    const state = db.prepare("SELECT value FROM meta WHERE key='posta_maintenance_state'").get()?.value;
    const current = db.prepare("SELECT value FROM meta WHERE key='posta_maintenance_generation'").get()?.value;
    if (state !== "active" || current !== generation) throw new Error("Manutenção divergente.");
    const existing = db.prepare("SELECT value FROM meta WHERE key=?").get(auditKey);
    if (existing) {
      const previous = JSON.parse(existing.value);
      if (previous.userId !== user.id || previous.generation !== generation || previous.leaseKey !== leaseKey ||
          previous.kind !== expectedKind || previous.evidenceDigest !== evidenceDigest || previous.classification !== classify) {
        throw new Error("Decisão conflitante.");
      }
      if (db.prepare("SELECT 1 FROM meta WHERE key=?").get(leaseKey)) throw new Error("Lease reapareceu; reconciliação necessária.");
      db.exec("COMMIT");
      return { status: "already_reconciled" };
    }
    if (db.prepare("SELECT value FROM meta WHERE key=?").get(leaseKey)?.value !== expectedKind) throw new Error("Lease divergente.");
    if (verifyFixture({ generation, leaseKey, expectedKind, evidenceDigest, classify }) !== true) throw new Error("Evidência recusada.");
    const audit = { userId: user.id, generation, leaseKey, kind: expectedKind, evidenceDigest, classification: classify, at: new Date(now).toISOString() };
    db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(auditKey, JSON.stringify(audit));
    testHook("after-audit");
    if (db.prepare("DELETE FROM meta WHERE key=? AND value=?").run(leaseKey, expectedKind).changes !== 1) throw new Error("Lease divergente.");
    testHook("after-delete");
    db.exec("COMMIT");
    return { status: "reconciled" };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
  };
}
