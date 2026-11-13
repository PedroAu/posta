// Internal control for journalled replay. Dependencies are trusted capabilities;
// neither a test double nor this module establishes exclusion or authority.
export function createAsyncReplayControl({ spoolDb, mainDb, spoolStore, mainTransactionRunner, spoolTransactionRunner, withAsyncIdentityLock }) {
  let busy = false;
  let poisoned = false;
  async function lock(id, action) {
    if (busy || poisoned || typeof mainTransactionRunner !== 'function' || typeof spoolTransactionRunner !== 'function' || typeof withAsyncIdentityLock !== 'function') throw new Error('async replay unavailable');
    busy = true;
    let open = true;
    let calls = 0;
    let completed = false;
    let expected;
    const pendingWork = [];
    const live = () => { if (!open || poisoned) throw new Error('async replay requires reconciliation'); };
    try {
      const result = await withAsyncIdentityLock(id, capability => {
        const pending = (async () => {
          live();
          if (++calls !== 1 || typeof capability?.assertHeld !== 'function') throw new Error('identity lock unavailable');
          const assertHeld = () => { live(); if (capability.assertHeld() !== true) throw new Error('identity lock unavailable'); live(); };
          const run = async (db, phase, callback) => {
            live(); assertHeld();
            const runner = db === mainDb ? mainTransactionRunner : db === spoolDb ? spoolTransactionRunner : null;
            if (!runner || db.isTransaction !== false) throw new Error('transaction unavailable');
            let invoked = 0;
            let accepting = true;
            let value;
            try {
              const outcome = await runner({ db, phase }, tx => {
                live(); assertHeld();
                if (!accepting || ++invoked !== 1 || db.isTransaction !== true || !tx || tx.isTransaction !== true || typeof tx.prepare !== 'function') throw new Error('transaction unavailable');
                value = callback(tx);
                if (value && typeof value.then === 'function') { Promise.resolve(value).catch(() => {}); throw new Error('transaction unavailable'); }
                assertHeld(); live();
                return value;
              });
              accepting = false;
              live(); assertHeld();
              if (invoked !== 1 || db.isTransaction !== false || outcome?.confirmed !== true || outcome.value !== value || outcome.clean !== false || outcome.httpAcknowledgementPermitted !== false) throw new Error('transaction unavailable');
              return value;
            } finally { accepting = false; }
          };
          assertHeld();
          const value = await action({ run, assertHeld });
          assertHeld();
          expected = value;
          completed = true;
          return value;
        })();
        pendingWork.push(pending);
        pending.catch(() => {});
        return pending;
      });
      live();
      if (calls !== 1 || !completed || result !== expected) throw new Error('identity lock unavailable');
      return Object.freeze({ ...result, clean: false, httpAcknowledgementPermitted: false });
    } catch {
      poisoned = true;
      spoolStore.markUncertain?.();
      throw new Error('async replay requires reconciliation');
    } finally {
      open = false;
      // A defective lock can discard the callback promise while a transaction
      // is still settling. Keep the connection owned until all work has ended.
      await Promise.allSettled(pendingWork);
      busy = false;
    }
  }
  return Object.freeze({ lock });
}
