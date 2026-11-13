// Internal candidate for a future authenticated frozen token index. This does
// not authenticate a snapshot, establish a fence, authorize an ACK, or enable
// production ingress. The caller must hold the common exclusion and establish
// freshness of the complete consent snapshot before using this value.
import { createHmac } from 'node:crypto';
import { types } from 'node:util';

function record(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('unsubscribe identity unavailable');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== fields.length || fields.some(key => !Object.hasOwn(descriptors, key) || !('value' in descriptors[key]))) throw new Error('unsubscribe identity unavailable');
  return Object.fromEntries(fields.map(key => [key, descriptors[key].value]));
}
function text(value, max) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > max || value.includes('\0')) throw new Error('unsubscribe identity unavailable');
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.toString('utf8') !== value) throw new Error('unsubscribe identity unavailable');
  return bytes;
}
function frame(bytes) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

export function deriveUnsubscribeDeliveryId(input) {
  const { key, installationId, tenantId, token, consentEpochs } = record(input, ['key', 'installationId', 'tenantId', 'token', 'consentEpochs']);
  if (!Buffer.isBuffer(key) || key.length !== 32 || !Array.isArray(consentEpochs) || types.isProxy(consentEpochs) || consentEpochs.length > 128) throw new Error('unsubscribe identity unavailable');
  const descriptors = Object.getOwnPropertyDescriptors(consentEpochs);
  if (Reflect.ownKeys(descriptors).length !== consentEpochs.length + 1 || Array.from({ length: consentEpochs.length }, (_, index) => descriptors[index]).some(entry => !entry || !('value' in entry))) throw new Error('unsubscribe identity unavailable');
  const activePurposes = new Set();
  const pairs = Array.from({ length: consentEpochs.length }, (_, index) => {
    const epoch = record(descriptors[index].value, ['epochId', 'purposeId', 'active']);
    if (typeof epoch.active !== 'boolean') throw new Error('unsubscribe identity unavailable');
    if (epoch.active && activePurposes.has(epoch.purposeId)) throw new Error('unsubscribe identity unavailable');
    if (epoch.active) activePurposes.add(epoch.purposeId);
    return { identity: Buffer.concat([frame(text(epoch.epochId, 128)), frame(text(epoch.purposeId, 128))]), active: epoch.active };
  }).sort((a, b) => Buffer.compare(a.identity, b.identity));
  if (pairs.some((pair, index) => index > 0 && pair.identity.equals(pairs[index - 1].identity))) throw new Error('unsubscribe identity unavailable');
  const count = Buffer.alloc(4); count.writeUInt32BE(pairs.length);
  return createHmac('sha256', key).update(Buffer.concat([
    frame(Buffer.from('posta/unsubscribe-delivery-scope/v3')), frame(text(installationId, 128)),
    frame(text(tenantId, 128)), frame(text(token, 1024)), count, ...pairs.map(pair => Buffer.concat([pair.identity, Buffer.from([pair.active ? 1 : 0])])),
  ])).digest('hex');
}
