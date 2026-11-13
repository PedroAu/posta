// Experimental pure planner. Inputs must come from an authenticated snapshot
// captured at receipt and an exclusively held, authoritative replay snapshot.
// This module neither authenticates either snapshot nor mutates a database.
import { types } from 'node:util';

function readRows(value) {
  if (!Array.isArray(value) || types.isProxy(value) || value.length > 128) throw new Error('unsubscribe scope unavailable');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== value.length + 1) throw new Error('unsubscribe scope unavailable');
  const rows = new Map();
  const activePurposes = new Set();
  for (let i = 0; i < value.length; i++) {
    const entry = descriptors[i];
    const row = entry && 'value' in entry ? entry.value : null;
    if (!row || typeof row !== 'object' || Array.isArray(row) || types.isProxy(row) || ![Object.prototype, null].includes(Object.getPrototypeOf(row))) throw new Error('unsubscribe scope unavailable');
    const fields = Object.getOwnPropertyDescriptors(row);
    if (Reflect.ownKeys(fields).length !== 3 || ['epochId', 'purposeId', 'active'].some(field => !fields[field] || !('value' in fields[field]))) throw new Error('unsubscribe scope unavailable');
    const { epochId, purposeId, active } = Object.fromEntries(Object.entries(fields).map(([name, descriptor]) => [name, descriptor.value]));
    for (const id of [epochId, purposeId]) {
      if (typeof id !== 'string' || !id || Buffer.byteLength(id) > 128 || id.includes('\0') || Buffer.from(id, 'utf8').toString('utf8') !== id) throw new Error('unsubscribe scope unavailable');
    }
    if (typeof active !== 'boolean') throw new Error('unsubscribe scope unavailable');
    // The ledger permits at most one active epoch per purpose. Treat an
    // impossible snapshot as untrusted rather than revoking by guesswork.
    if (active && activePurposes.has(purposeId)) throw new Error('unsubscribe scope unavailable');
    if (active) activePurposes.add(purposeId);
    const identity = JSON.stringify([epochId, purposeId]);
    if (rows.has(identity)) throw new Error('unsubscribe scope unavailable');
    rows.set(identity, Object.freeze({ epochId, purposeId, active }));
  }
  return rows;
}

export function planUnsubscribeScope(captured, observed) {
  const before = readRows(captured), after = readRows(observed);
  const revoke = [], laterActive = [];
  for (const [id, row] of before) {
    const current = after.get(id);
    // Epochs are immutable and cannot transition from revoked back to active.
    if (!current || (!row.active && current.active)) throw new Error('unsubscribe scope unavailable');
    if (row.active && current.active) revoke.push(Object.freeze({ epochId: row.epochId, purposeId: row.purposeId }));
  }
  for (const [id, row] of after) {
    if (!before.has(id) && row.active) laterActive.push(Object.freeze({ epochId: row.epochId, purposeId: row.purposeId }));
  }
  const order = (a, b) => Buffer.compare(Buffer.from(JSON.stringify([a.epochId, a.purposeId])), Buffer.from(JSON.stringify([b.epochId, b.purposeId])));
  return Object.freeze({ revoke: Object.freeze(revoke.sort(order)), laterActive: Object.freeze(laterActive.sort(order)) });
}
