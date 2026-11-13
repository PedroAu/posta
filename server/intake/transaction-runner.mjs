// Internal transaction sequencing. The default is for the existing isolated
// primitives only; it is not an operational fencing mechanism. A managed
// composition must supply its own transaction runner and must never expose it.
export function runIntakeTransaction(db, runner, operation) {
  if (typeof operation !== "function" || (runner !== undefined && typeof runner !== "function")) throw new Error("transaction unavailable");
  if (runner) {
    let active = true;
    let calls = 0;
    try {
      const value = runner(db, () => {
        if (!active || ++calls !== 1) throw new Error("transaction runner unavailable");
        const result = operation();
        if (result && typeof result.then === "function") throw new Error("asynchronous transaction unsupported");
        return result;
      });
      if (value && typeof value.then === "function") throw new Error("asynchronous transaction unsupported");
      if (calls !== 1) throw new Error("transaction runner unavailable");
      return value;
    } finally { active = false; }
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = operation();
    if (value && typeof value.then === "function") throw new Error("asynchronous transaction unsupported");
    db.exec("COMMIT");
    return value;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}
