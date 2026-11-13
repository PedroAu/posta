import { types } from 'node:util';

// Fence checks are synchronous: an async result cannot establish that the
// fence is held at this instant. Observe genuine promise rejections before
// rejecting the result, so a configuration error does not crash the process.
export function requireSynchronousGuard(result, message, allowUndefined = true) {
  if (result === true || (allowUndefined && result === undefined)) return;
  if (types.isPromise(result)) { try { Promise.prototype.then.call(result, undefined, () => {}); } catch {} }
  throw new Error(message);
}
