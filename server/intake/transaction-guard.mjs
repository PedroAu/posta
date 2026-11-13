// Internal sequencing primitive. It does not establish a real fencing authority
// or protect against callers with direct access to a database connection.
export function createTransactionGuard({ verifyFence }) {
  if (typeof verifyFence !== "function") throw new Error("fence verifier unavailable");
  const issued = new WeakMap();
  let closed = false;
  let busy = false;

  function verify(scope, generation) {
    const result = verifyFence(scope);
    if (result && typeof result.then === "function") throw new Error("asynchronous fence unsupported");
    if (!result || result.valid !== true || result.lockHeld !== true || typeof result.generation !== "string" || !result.generation || (generation !== undefined && result.generation !== generation)) throw new Error("fencing unavailable");
    return result.generation;
  }

  function withAttempt(scope, work) {
    if (closed || busy || typeof scope !== "string" || !scope || typeof work !== "function") throw new Error("invalid attempt");
    busy = true;
    let capability;
    try {
      const generation = verify(scope);
      capability = Object.freeze(Object.create(null));
      issued.set(capability, { scope, generation, active: true, transaction: false });
      const result = work(capability);
      if (result && typeof result.then === "function") throw new Error("asynchronous work unsupported");
      verify(scope, generation);
      return result;
    } finally {
      const state = capability && issued.get(capability);
      if (state) state.active = false;
      busy = false;
    }
  }

  function commit(db, capability, scope, work) {
    const state = issued.get(capability);
    if (closed || !state?.active || state.scope !== scope || state.transaction || !db || db.isTransaction !== false || typeof work !== "function") throw new Error("invalid transaction capability");
    state.transaction = true;
    let started = false;
    try {
      verify(scope, state.generation);
      db.exec("BEGIN IMMEDIATE");
      started = true;
      const result = work();
      if (result && typeof result.then === "function") throw new Error("asynchronous work unsupported");
      verify(scope, state.generation);
      db.exec("COMMIT");
      started = false;
      // Losing authority after commit is uncertain, never report success.
      verify(scope, state.generation);
      return result;
    } catch (error) {
      if (started) { try { db.exec("ROLLBACK"); } catch {} }
      state.active = false;
      throw error;
    } finally {
      state.transaction = false;
    }
  }

  function close() { closed = true; }
  return Object.freeze({ withAttempt, commit, close });
}
