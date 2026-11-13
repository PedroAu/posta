// Experimental worker-backed, in-memory index. No result proves freshness,
// host isolation, durable storage, or authorizes an HTTP acknowledgement.
import { Worker } from 'node:worker_threads';
import { types } from 'node:util';
import { TokenNotInIndex } from './token-reference-snapshot.mjs';

export async function createIsolatedTokenIndex(options) {
  if (process.env.NODE_ENV === 'production') throw new Error('token index unavailable');
  const fields = ['sourcePath', 'installationId', 'tenantId', 'deliveryKey', 'lookupKey', 'maxRecords', 'timeoutMs'];
  if (!options || typeof options !== 'object' || Array.isArray(options) || types.isProxy(options) || ![Object.prototype, null].includes(Object.getPrototypeOf(options))) throw new Error('token index unavailable');
  const descriptors = Object.getOwnPropertyDescriptors(options);
  if (Reflect.ownKeys(descriptors).length !== fields.length || fields.some(name => !descriptors[name] || !('value' in descriptors[name]))) throw new Error('token index unavailable');
  const config = Object.fromEntries(fields.map(name => [name, descriptors[name].value]));
  if (typeof config.sourcePath !== 'string' || typeof config.installationId !== 'string' || typeof config.tenantId !== 'string' || !Buffer.isBuffer(config.deliveryKey) || config.deliveryKey.length !== 32 || !Buffer.isBuffer(config.lookupKey) || config.lookupKey.length !== 32 || !Number.isSafeInteger(config.maxRecords) || config.maxRecords < 1 || config.maxRecords > 100000 || !Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 300000) throw new Error('token index unavailable');
  const deliveryKey = Buffer.from(config.deliveryKey), lookupKey = Buffer.from(config.lookupKey);
  let worker;
  try {
    worker = new Worker(new URL('./token-index-worker.mjs', import.meta.url), { workerData: { ...config, deliveryKey, lookupKey } });
  } finally { deliveryKey.fill(0); lookupKey.fill(0); }
  let closed = false, ready = false, count = 0, commitment, nextId = 0;
  const pending = new Map();
  let resolveReady, rejectReady;
  const readyPromise = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const fail = (terminate = false) => {
    if (closed) return;
    closed = true;
    if (!ready) rejectReady(new Error('token index unavailable'));
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('token index unavailable')); }
    pending.clear();
    if (terminate) void worker.terminate();
  };
  const exited = new Promise(resolve => worker.once('exit', () => { fail(); resolve(); }));
  worker.on('error', () => fail(true));
  worker.on('message', message => {
    if (closed || !message || typeof message !== 'object') return;
    if (message.type === 'ready' && !ready && Number.isSafeInteger(message.count) && message.count >= 0 && message.count <= config.maxRecords && typeof message.commitment === 'string' && /^[a-f0-9]{64}$/.test(message.commitment)) {
      ready = true; count = message.count; commitment = message.commitment; resolveReady(); return;
    }
    if (message.type === 'unavailable' && !ready) { fail(true); return; }
    if (!Number.isSafeInteger(message.id) || !pending.has(message.id)) { fail(true); return; }
    const item = pending.get(message.id); pending.delete(message.id); clearTimeout(item.timer);
    if (message.type === 'missing') { item.reject(new TokenNotInIndex()); return; }
    if (message.type === 'unavailable') { item.reject(new Error('token index unavailable')); return; }
    if (message.type !== 'result' || typeof message.deliveryId !== 'string' || !/^[a-f0-9]{64}$/.test(message.deliveryId) || !(message.reference instanceof Uint8Array) || message.reference.length < 1 || message.reference.length > 16384) { item.reject(new Error('token index unavailable')); fail(true); return; }
    item.resolve(Object.freeze({ deliveryId: message.deliveryId, reference: Buffer.from(message.reference) }));
  });
  const timer = setTimeout(() => fail(true), config.timeoutMs);
  try { await readyPromise; }
  catch { await worker.terminate(); throw new Error('token index unavailable'); }
  finally { clearTimeout(timer); }
  return Object.freeze({
    resolve(token) {
      if (closed || pending.size >= 20 || nextId >= Number.MAX_SAFE_INTEGER) return Promise.reject(new Error('token index unavailable'));
      if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return Promise.reject(new TokenNotInIndex());
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => fail(true), config.timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try { worker.postMessage({ type: 'resolve', id, token }); } catch { fail(true); }
      });
    },
    status() { return Object.freeze({ count, closed, durable: false, authenticated: false, httpAcknowledgementPermitted: false }); },
    snapshot() {
      if (closed) throw new Error('token index unavailable');
      return Object.freeze({ digest: commitment, count, authenticated: false, fresh: false, httpAcknowledgementPermitted: false });
    },
    async close() {
      if (!closed) { try { worker.postMessage({ type: 'close' }); } finally { fail(); } }
      const timeout = setTimeout(() => { void worker.terminate(); }, 1000);
      try { await exited; } finally { clearTimeout(timeout); }
    },
  });
}
