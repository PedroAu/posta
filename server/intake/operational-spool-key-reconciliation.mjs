// Resolve inclusion of the exact durable intent after the global or scoped
// HEAD has advanced. Current independent witness verification is deliberately
// outside this pure historical inspector; no writable-key capability is minted.
import { capturePlainData } from '../plain-data.mjs';
import { types } from 'node:util';
import { buildOperationalSpoolKeyReservation } from './operational-spool-key-reservation.mjs';
import { inspectOperationalSpoolKeyIndex } from './operational-spool-key-index-audit.mjs';
const unavailable = () => new Error('spool key reconciliation unavailable');
const gates = Object.freeze({ authorityCurrent: false, materialUnique: false, materialWritePermitted: false,
  continuity: false, epochFresh: false, admission: false, ack: false, send: false });
function exact(value, fields) {
  const result = capturePlainData(value, fields);
  if (Object.keys(result).length !== fields.length) throw unavailable();
  return result;
}
function sameItem(value, expected) {
  try {
    const actual = exact(value, Object.keys(expected));
    return Object.entries(expected).every(([field, wanted]) => {
      const type = Object.keys(wanted)[0]; return exact(actual[field], [type])[type] === wanted[type];
    });
  } catch { return false; }
}
function captureRows(value) {
  if (!Array.isArray(value) || types.isProxy(value)) throw unavailable();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const length = descriptors.length?.value;
  if (!Number.isSafeInteger(length) || length < 0 || length > 32768 || Reflect.ownKeys(descriptors).length !== length + 1) throw unavailable();
  return Object.freeze(Array.from({ length }, (_, index) => {
    const descriptor = descriptors[String(index)];
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw unavailable();
    const row = capturePlainData(descriptor.value);
    return Object.freeze(Object.fromEntries(Object.entries(row).map(([name, raw]) => {
      const attribute = capturePlainData(raw, ['S','N']);
      const fields = Object.keys(attribute);
      if (fields.length !== 1 || typeof attribute[fields[0]] !== 'string') throw unavailable();
      return [name, attribute];
    })));
  }));
}
export function reconcileOperationalSpoolKeyReservation(reservationOptions, history) {
  const built = buildOperationalSpoolKeyReservation(reservationOptions);
  const input = exact(history, ['initialGlobalHead','currentGlobalHead','items']);
  const snapshot = { initialGlobalHead: exact(input.initialGlobalHead, ['version','digest']),
    currentGlobalHead: exact(input.currentGlobalHead, ['version','digest']), items: captureRows(input.items) };
  const audited = inspectOperationalSpoolKeyIndex({ table: reservationOptions.table, root: reservationOptions.root,
    administrativePublicKey: reservationOptions.administrativePublicKey, ...snapshot });
  let included = false;
  if (audited.indexMatchesHistory) {
    // All entries were captured and validated by the synchronous audit above;
    // no await or caller callback separates that audit from exact inclusion.
    const records = new Map(snapshot.items.map(item => [`${item.pk.S}\0${item.sk.S}`, item]));
    included = BigInt(snapshot.currentGlobalHead.version) >= BigInt(built.nextGlobalHead.version) &&
      built.expectedItems.filter(item => item.sk.S !== 'HEAD').every(item =>
        sameItem(records.get(`${item.pk.S}\0${item.sk.S}`), item));
  }
  return Object.freeze({ reservationObserved: included, historicalInclusion: included,
    operationDigest: built.operationDigest, ...gates });
}
