// Offline reconstruction of the registry index from the complete global OP
// chain. Expected heads must come from authenticated independent observations
// in the eventual issuer. This pure function never mints an attestation.
import { createHash, KeyObject } from 'node:crypto';
import { captureFreshnessTableAnchor } from './freshness-table-anchor.mjs';
import { capturePlainData } from '../plain-data.mjs';
import { types } from 'node:util';
import { parseStrictJson } from './strict-json.mjs';
import { buildOperationalSpoolKeyReservation } from './operational-spool-key-reservation.mjs';
const unavailable = () => new Error('spool key index audit unavailable');
const maxRows = 32768;
const flags = Object.freeze({ authorityCurrent: false, materialUnique: false, materialWritePermitted: false, admission: false, ack: false, send: false });
function exact(value, fields) { const result = capturePlainData(value, fields); if (Object.keys(result).length !== fields.length) throw unavailable(); return result; }
function array(value, limit) {
  if (!Array.isArray(value) || types.isProxy(value)) throw unavailable();
  const d = Object.getOwnPropertyDescriptors(value); const size = d.length?.value;
  if (!Number.isSafeInteger(size) || size < 0 || size > limit || Reflect.ownKeys(d).length !== size + 1) throw unavailable();
  return Array.from({ length: size }, (_, i) => { if (!d[String(i)] || !Object.hasOwn(d[String(i)], 'value')) throw unavailable(); return d[String(i)].value; });
}
function item(value) {
  const record = capturePlainData(value);
  if (!Object.hasOwn(record, 'pk') || !Object.hasOwn(record, 'sk')) throw unavailable();
  return Object.freeze(Object.fromEntries(Object.entries(record).map(([field, raw]) => {
    const attribute = capturePlainData(raw, ['S','N']); const names = Object.keys(attribute);
    if (names.length !== 1 || typeof attribute[names[0]] !== 'string') throw unavailable();
    return [field, Object.freeze({ [names[0]]: attribute[names[0]] })];
  })));
}
const key = row => `${row.pk.S}\0${row.sk.S}`;
const equal = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([field, value]) => JSON.stringify(value) === JSON.stringify(b[field]));
function uint(value) { if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) > (1n << 64n) - 1n) throw unavailable(); return BigInt(value); }
export function inspectOperationalSpoolKeyIndex(options) {
  const input = exact(options, ['table','root','initialGlobalHead','currentGlobalHead','administrativePublicKey','items']);
  let operationCount = 0;
  try {
    const initial = exact(input.initialGlobalHead, ['version','digest']); const current = exact(input.currentGlobalHead, ['version','digest']);
    if (initial.version !== '0' || typeof initial.digest !== 'string' || typeof current.digest !== 'string' || !/^[a-f0-9]{64}$/.test(initial.digest) || !/^[a-f0-9]{64}$/.test(current.digest)) throw unavailable();
    uint(current.version);
    const root = exact(input.root, ['protocol','authorityDomainId','signerSha256','witnessPinsSha256','phase']);
    if (root.protocol !== 'POSTA_SPOOL_KEY_ROOT_V1' || root.phase !== 'ACTIVE' || typeof root.authorityDomainId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(root.authorityDomainId)) throw unavailable();
    captureFreshnessTableAnchor(input.table);
    if (!(input.administrativePublicKey instanceof KeyObject) || input.administrativePublicKey.type !== 'public' || input.administrativePublicKey.asymmetricKeyType !== 'ed25519' ||
        createHash('sha256').update(input.administrativePublicKey.export({ type: 'spki', format: 'der' })).digest('hex') !== root.signerSha256 ||
        typeof root.witnessPinsSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(root.witnessPinsSha256)) throw unavailable();
    const prefix = `SPOOLKEYGLOBAL#${root.authorityDomainId}`;
    const rows = new Map();
    for (const raw of array(input.items, maxRows)) {
      const row = item(raw);
      if (typeof row.pk.S !== 'string' || typeof row.sk.S !== 'string' || rows.has(key(row))) throw unavailable();
      rows.set(key(row), row);
    }
    const expected = new Map();
    const rootRow = { pk: { S: prefix }, sk: { S: 'ROOT' }, protocol: { S: root.protocol }, authority_domain_id: { S: root.authorityDomainId }, signer_sha256: { S: root.signerSha256 }, witness_pins_sha256: { S: root.witnessPinsSha256 }, phase: { S: root.phase } };
    const initialRow = { pk: { S: prefix }, sk: { S: 'HEAD' }, protocol: { N: '1' }, authority_domain_id: { S: root.authorityDomainId }, version: { N: initial.version }, digest: { S: initial.digest } };
    expected.set(key(rootRow), rootRow); expected.set(key(initialRow), initialRow);
    const operations = [...rows.values()].filter(row => row.pk.S === prefix && row.sk.S.startsWith('OP#'));
    for (const row of operations) uint(row.global_version?.N);
    operations.sort((a, b) => uint(a.global_version.N) < uint(b.global_version.N) ? -1 : uint(a.global_version.N) === uint(b.global_version.N) ? 0 : 1);
    if (operations.length > 4096 || BigInt(operations.length) !== uint(current.version)) throw unavailable();
    let head = { ...initial };
    for (const operation of operations) {
      if (typeof operation.statement_bytes?.S !== 'string') throw unavailable();
      const document = parseStrictJson(Buffer.from(operation.statement_bytes.S), { maxBytes: 16384, maxDepth: 12 });
      if (!Array.isArray(document) || document.length !== 2 || document[0] !== 'posta/spool-key-reservation/v1') throw unavailable();
      const statement = capturePlainData(document[1]);
      if (typeof statement.installationId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(statement.installationId) || uint(statement.registryVersion) >= 4096n) throw unavailable();
      const scoped = `SPOOLKEYREGISTRY#${root.authorityDomainId}#INSTALL#${statement.installationId}`;
      const records = Array.from({ length: Number(statement.registryVersion) + 1 }, (_, i) => {
        const raw = rows.get(`${scoped}\0RECORD#${i}`)?.record_bytes?.S;
        if (typeof raw !== 'string') throw unavailable();
        return Buffer.from(raw, 'utf8');
      });
      const fingerprints = array(statement.materials, 2).map(value => {
        const material = capturePlainData(value);
        return { purpose: material.purpose, materialSha256: material.materialSha256 };
      });
      const built = buildOperationalSpoolKeyReservation({ table: input.table, root, globalHead: head,
        operationId: operation.sk.S.slice(3), registryRecords: records, administrativePublicKey: input.administrativePublicKey,
        materialFingerprints: fingerprints });
      if (!equal(operation, built.expectedItems[2])) throw unavailable();
      for (const row of built.expectedItems) {
        const existing = expected.get(key(row));
        if (existing && row.sk.S !== 'HEAD' && row.sk.S !== 'ROOT') throw unavailable();
        if (existing && row.sk.S === 'ROOT' && !equal(existing, row)) throw unavailable();
        expected.set(key(row), row);
      }
      head = built.nextGlobalHead; operationCount++;
    }
    if (head.version !== current.version || head.digest !== current.digest || expected.size !== rows.size ||
        [...expected].some(([name, row]) => !rows.has(name) || !equal(rows.get(name), row))) throw unavailable();
    return Object.freeze({ indexMatchesHistory: true, operationCount, ...flags });
  } catch {
    return Object.freeze({ indexMatchesHistory: false, operationCount, ...flags });
  }
}
