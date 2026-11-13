// Laboratory-only global exclusion for processes that all cooperate. An
// advisory lock does not stop legacy writers, directory replacement, other
// hosts, or already-started provider calls. Never use it as host fencing.
import { acquireMaintenanceFence } from '../maintenance-fence.mjs';

export function createExperimentalCooperativeGlobalLock({ directory }) {
  if (process.env.NODE_ENV === 'production') throw new Error('global lock unavailable');
  let closed = false, poisoned = false, active = null;
  function releaseOrPoison(release) {
    try { if (release) release(); }
    catch (error) { poisoned = true; throw error; }
  }
  async function withGlobalLock(callback) {
    if (closed || poisoned || active || process.env.NODE_ENV === 'production' || typeof callback !== 'function') throw new Error('global lock unavailable');
    // Reserve synchronously before yielding so another call on this instance
    // cannot race the acquisition. The helper uses a nonblocking OS flock.
    let finish;
    active = new Promise(resolve => { finish = resolve; });
    let release, held = false, entered = false;
    try {
      release = acquireMaintenanceFence(directory, 'exclusive');
      held = true;
      const capability = Object.freeze({ assertHeld() {
        if (!held || closed || process.env.NODE_ENV === 'production') throw new Error('global lock unavailable');
        release.assertHeld();
        return true;
      } });
      entered = true;
      const result = await callback(capability);
      capability.assertHeld();
      return result;
    } catch (error) {
      // Once work started, an error may mean a commit or external request was
      // dispatched. This instance must never grant another operation.
      if (entered) poisoned = true;
      throw error;
    } finally {
      held = false;
      try { releaseOrPoison(release); }
      finally { active = null; finish(); }
    }
  }
  return Object.freeze({
    withGlobalLock,
    // Invalidates the capability immediately, but retains flock until the
    // running callback settles. It cannot cancel a dispatched external call.
    async close() { closed = true; if (active) await active; },
  });
}
