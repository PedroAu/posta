// In-process ordering only. The supplied lock remains responsible for
// cross-process exclusion and must retain its capability throughout the work.
// This module neither creates a host fence nor authorizes production work.
import { AsyncLocalStorage } from 'node:async_hooks';
import { types } from 'node:util';
import { requireSynchronousGuard } from './guard-result.mjs';

export function createExperimentalLocalSerialArbiter({ withGlobalLock, waitTimeoutMs = 10000, maxWaiting = 32 }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof withGlobalLock !== 'function' || types.isProxy(withGlobalLock) ||
      !Number.isSafeInteger(waitTimeoutMs) || waitTimeoutMs < 1 || waitTimeoutMs > 60000 || !Number.isSafeInteger(maxWaiting) || maxWaiting < 1 || maxWaiting > 128) throw new Error('local arbiter unavailable');
  const context = new AsyncLocalStorage();
  const marker = Object.freeze({});
  let closed = false, uncertain = false, active = null;
  const waiting = [];
  const unavailable = () => new Error('local arbiter unavailable');
  function seal() {
    if (closed) return;
    closed = true;
    if (active) uncertain = true;
    for (const entry of waiting.splice(0)) { clearTimeout(entry.timer); entry.reject(unavailable()); }
  }
  function pump() {
    if (closed || active || waiting.length === 0) return;
    const entry = waiting.shift();
    clearTimeout(entry.timer);
    const operation = Promise.resolve().then(async () => {
      if (closed || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw unavailable();
      let accepting = true, calls = 0, completed = false, expected, work;
      try {
        const result = await context.run(marker, () => withGlobalLock((...args) => {
          if (!accepting || closed || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || ++calls !== 1) throw unavailable();
          work = Promise.resolve().then(() => {
            const capability = args[0];
            if (!accepting || closed || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof capability?.assertHeld !== 'function') throw unavailable();
            // This check detects an observed release before work begins. It
            // cannot prove a truthful capability or continuous exclusion.
            requireSynchronousGuard(capability.assertHeld(), 'local arbiter unavailable', false);
            if (!accepting || closed || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw unavailable();
            return context.run(marker, () => entry.callback(...args));
          }).then(value => { expected = value; completed = true; return value; });
          // A broken external lock may discard the callback promise; keep it
          // observed and retain ownership until the work actually settles.
          void work.catch(() => {});
          return work;
        }));
        if (calls !== 1 || !completed || result !== expected) throw unavailable();
        return result;
      } finally {
        accepting = false;
        if (work) await work.catch(() => {});
      }
    });
    active = operation;
    operation.then(value => {
      if (closed || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) { seal(); entry.reject(unavailable()); }
      else entry.resolve(value);
    }, error => { seal(); entry.reject(error); }).finally(() => {
      active = null;
      pump();
    });
  }
  function run(callback) {
    if (closed || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof callback !== 'function' || types.isProxy(callback)) return Promise.reject(unavailable());
    if (context.getStore() === marker || waiting.length >= maxWaiting) { seal(); return Promise.reject(unavailable()); }
    return new Promise((resolve, reject) => {
      const entry = { callback, resolve, reject, timer: null };
      entry.timer = setTimeout(() => { seal(); }, waitTimeoutMs);
      waiting.push(entry);
      pump();
    });
  }
  return Object.freeze({ run, seal, async closeAndWait() { seal(); if (active) await active.catch(() => {}); return Object.freeze({ closed: true, uncertain }); } });
}
