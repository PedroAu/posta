// Experimental worker: process-local isolation only, not a trusted service,
// durable index, authenticated cut, cross-process fence, or production path.
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { buildMemoryTokenIndex, TokenNotInIndex } from './token-reference-snapshot.mjs';

let index;
let db;
const deliveryKey = Buffer.from(workerData.deliveryKey), lookupKey = Buffer.from(workerData.lookupKey);
try {
  const path = workerData.sourcePath;
  if (process.env.NODE_ENV === 'production' || typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw new Error();
  const directory = lstatSync(dirname(path)), before = lstatSync(path);
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid === null || !directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0 || !before.isFile() || before.uid !== uid || (before.mode & 0o077) !== 0 || before.nlink !== 1) throw new Error();
  db = new DatabaseSync(path, { readOnly: true });
  const after = lstatSync(path);
  if (after.dev !== before.dev || after.ino !== before.ino || !after.isFile() || after.nlink !== 1) throw new Error();
  db.exec('PRAGMA query_only=ON; BEGIN');
  index = buildMemoryTokenIndex({ db, installationId: workerData.installationId, tenantId: workerData.tenantId, deliveryKey, lookupKey, maxRecords: workerData.maxRecords, assertFence: () => true });
  db.exec('COMMIT'); db.close(); db = undefined;
  deliveryKey.fill(0); lookupKey.fill(0);
  workerData.deliveryKey.fill(0); workerData.lookupKey.fill(0);
  const commitment = index.commitment();
  parentPort.postMessage({ type: 'ready', count: commitment.count, commitment: commitment.digest });
  parentPort.on('message', message => {
    if (message?.type === 'close') { index.close(); parentPort.close(); return; }
    if (message?.type !== 'resolve' || !Number.isSafeInteger(message.id) || typeof message.token !== 'string') return;
    try {
      const value = index.resolve(message.token);
      parentPort.postMessage({ type: 'result', id: message.id, deliveryId: value.deliveryId, reference: value.reference });
      value.reference.fill(0);
    } catch (error) { parentPort.postMessage({ type: error instanceof TokenNotInIndex ? 'missing' : 'unavailable', id: message.id }); }
  });
} catch {
  if (db?.isTransaction) { try { db.exec('ROLLBACK'); } catch {} }
  try { db?.close(); } catch {}
  index?.close(); deliveryKey.fill(0); lookupKey.fill(0);
  workerData.deliveryKey.fill(0); workerData.lookupKey.fill(0);
  parentPort.postMessage({ type: 'unavailable' }); parentPort.close();
}
