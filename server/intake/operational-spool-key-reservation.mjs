// Pure administrative reservation builder. No client, source of trust, key
// generation, witness or writable-key capability is exposed by this module.
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { capturePlainData } from '../plain-data.mjs';
import { captureFreshnessTableAnchor } from './freshness-table-anchor.mjs';
import { parseOperationalSpoolKeyRegistry, verifyOperationalSpoolKeyRegistryChain } from './operational-spool-key-registry.mjs';

const unavailable = () => new Error('spool key reservation unavailable');
const hash = /^[a-f0-9]{64}$/;
const id = /^[A-Za-z0-9._-]{1,128}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const max = (1n << 64n) - 1n;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const S = value => ({ S: value });
const N = value => ({ N: value });
const absent = 'attribute_not_exists(pk) AND attribute_not_exists(sk)';
const gates = Object.freeze({ authorityCurrent: false, materialWritePermitted: false, materialUnique: false, continuity: false, epochFresh: false, admission: false, ack: false, send: false });
function exact(value, fields) {
  const result = capturePlainData(value, fields);
  if (Object.keys(result).length !== fields.length || fields.some(field => !Object.hasOwn(result, field))) throw unavailable();
  return result;
}
function text(value, regex = id) { if (typeof value !== 'string' || !regex.test(value)) throw unavailable(); return value; }
function counter(value) { text(value, /^(0|[1-9][0-9]{0,19})$/); if (BigInt(value) > max) throw unavailable(); return value; }
function array(value, limit) {
  if (!Array.isArray(value) || types.isProxy(value)) throw unavailable();
  const descriptors = Object.getOwnPropertyDescriptors(value); const size = descriptors.length?.value;
  if (!Number.isSafeInteger(size) || size < 1 || size > limit || Reflect.ownKeys(descriptors).length !== size + 1) throw unavailable();
  return Array.from({ length: size }, (_, index) => {
    const descriptor = descriptors[String(index)];
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw unavailable();
    return descriptor.value;
  });
}
function condition(item) {
  const ExpressionAttributeNames = {}; const ExpressionAttributeValues = {};
  const terms = Object.entries(item).map(([field, value], index) => {
    ExpressionAttributeNames[`#c${index}`] = field; ExpressionAttributeValues[`:c${index}`] = value;
    return `#c${index} = :c${index}`;
  });
  return { ConditionExpression: terms.join(' AND '), ExpressionAttributeNames, ExpressionAttributeValues };
}
const key = (partition, sort) => ({ pk: S(partition), sk: S(sort) });
const sameItem = (actual, expected) => {
  try {
    const captured = exact(actual, Object.keys(expected));
    return Object.entries(expected).every(([field, value]) => {
      const type = Object.keys(value)[0];
      return exact(captured[field], [type])[type] === value[type];
    });
  } catch { return false; }
};
export function buildOperationalSpoolKeyReservation(options) {
  const input = exact(options, ['table','root','globalHead','operationId','registryRecords','administrativePublicKey','materialFingerprints']);
  const table = captureFreshnessTableAnchor(input.table);
  const root = exact(input.root, ['protocol','authorityDomainId','signerSha256','witnessPinsSha256','phase']);
  if (root.protocol !== 'POSTA_SPOOL_KEY_ROOT_V1' || root.phase !== 'ACTIVE') throw unavailable();
  text(root.authorityDomainId); text(root.signerSha256, hash); text(root.witnessPinsSha256, hash); text(input.operationId, uuid);
  const globalHead = exact(input.globalHead, ['version','digest']); counter(globalHead.version); text(globalHead.digest, hash);
  if (BigInt(globalHead.version) === max) throw unavailable();
  const records = array(input.registryRecords, 4096);
  const last = parseOperationalSpoolKeyRegistry(records.at(-1));
  const registryDigest = digest(records.at(-1));
  const history = verifyOperationalSpoolKeyRegistryChain({ records, publicKey: input.administrativePublicKey,
    expectedHeadDigest: registryDigest, expectedRegistryId: last.payload.registryId, expectedInstallationId: last.payload.installationId });
  if (digest(input.administrativePublicKey.export({ type: 'spki', format: 'der' })) !== root.signerSha256 ||
      last.payload.authorityDomainId !== root.authorityDomainId) throw unavailable();
  const previous = records.length > 1 ? parseOperationalSpoolKeyRegistry(records.at(-2)).payload : null;
  const newEntries = history.head.entries.filter(entry => !previous || previous.entries.find(prior => prior.purpose === entry.purpose).keyId !== entry.keyId);
  const fingerprints = array(input.materialFingerprints, 2).map(value => exact(value, ['purpose','materialSha256']));
  if (newEntries.length !== fingerprints.length || newEntries.length === 0 || fingerprints.some((value, index) =>
      value.purpose !== newEntries[index].purpose || typeof value.materialSha256 !== 'string' || !hash.test(value.materialSha256)) ||
      new Set(fingerprints.map(value => value.materialSha256)).size !== fingerprints.length) throw unavailable();
  const statement = Object.freeze({ protocol: 'POSTA_SPOOL_KEY_RESERVATION_V1', authorityDomainId: root.authorityDomainId,
    operationId: input.operationId, table, signerSha256: root.signerSha256, witnessPinsSha256: root.witnessPinsSha256,
    previousGlobalVersion: globalHead.version, previousGlobalDigest: globalHead.digest,
    installationId: history.head.installationId, registryId: history.head.registryId,
    registryVersion: history.head.version, registryDigest,
    materials: newEntries.map((entry, index) => ({ ...entry, materialSha256: fingerprints[index].materialSha256 })) });
  const statementBytes = JSON.stringify(['posta/spool-key-reservation/v1', statement]);
  const operationDigest = digest(statementBytes);
  const nextHead = Object.freeze({ version: String(BigInt(globalHead.version) + 1n), digest: operationDigest });
  const globalPartition = `SPOOLKEYGLOBAL#${root.authorityDomainId}`;
  const scopedPartition = `SPOOLKEYREGISTRY#${root.authorityDomainId}#INSTALL#${history.head.installationId}`;
  const rootItem = { ...key(globalPartition,'ROOT'), protocol: S(root.protocol), authority_domain_id: S(root.authorityDomainId), signer_sha256: S(root.signerSha256), witness_pins_sha256: S(root.witnessPinsSha256), phase: S('ACTIVE') };
  const globalBefore = { ...key(globalPartition,'HEAD'), protocol: N('1'), authority_domain_id: S(root.authorityDomainId), version: N(globalHead.version), digest: S(globalHead.digest) };
  const globalAfter = { ...globalBefore, version: N(nextHead.version), digest: S(nextHead.digest) };
  const globalCondition = condition(globalBefore);
  const updateGlobal = { Update: { TableName: table.tableName, Key: key(globalPartition,'HEAD'), ...globalCondition,
    UpdateExpression: 'SET #newVersion = :newVersion, #newDigest = :newDigest',
    ExpressionAttributeNames: { ...globalCondition.ExpressionAttributeNames, '#newVersion': 'version', '#newDigest': 'digest' },
    ExpressionAttributeValues: { ...globalCondition.ExpressionAttributeValues, ':newVersion': N(nextHead.version), ':newDigest': S(nextHead.digest) } } };
  const operationItem = { ...key(globalPartition,`OP#${input.operationId}`), protocol: N('1'), operation_digest: S(operationDigest), statement_bytes: S(statementBytes), global_version: N(nextHead.version), global_digest: S(nextHead.digest) };
  const scopedIdentity = { protocol: N('1'), authority_domain_id: S(root.authorityDomainId), installation_id: S(history.head.installationId), registry_id: S(history.head.registryId) };
  const recordItem = { ...key(scopedPartition,`RECORD#${history.head.version}`), ...scopedIdentity, registry_version: N(history.head.version), registry_digest: S(registryDigest), record_bytes: S(records.at(-1).toString('utf8')), operation_digest: S(operationDigest) };
  const headAfter = { ...key(scopedPartition,'HEAD'), ...scopedIdentity, registry_version: N(history.head.version), registry_digest: S(registryDigest) };
  const headBefore = previous ? { ...key(scopedPartition,'HEAD'), ...scopedIdentity, registry_version: N(previous.version), registry_digest: S(history.head.previousDigest) } : null;
  const materialItems = statement.materials.map(entry => ({ ...key(globalPartition,`MATERIAL#${entry.materialSha256}`), protocol: N('1'), authority_domain_id: S(root.authorityDomainId), installation_id: S(history.head.installationId), purpose: S(entry.purpose), key_id: S(entry.keyId), key_epoch_id: S(entry.epochId), material_sha256: S(entry.materialSha256), material_commitment: S(entry.materialCommitment), registry_digest: S(registryDigest), operation_digest: S(operationDigest) }));
  const keyItems = statement.materials.map((entry, index) => ({ ...materialItems[index], ...key(scopedPartition,`KEY#${entry.purpose}#${entry.keyId}`) }));
  const put = Item => ({ Put: { TableName: table.tableName, Item, ConditionExpression: absent } });
  const scopedHeadWrite = headBefore ? { Put: { TableName: table.tableName, Item: headAfter, ...condition(headBefore) } } : put(headAfter);
  const transaction = { TransactItems: [
    { ConditionCheck: { TableName: table.tableName, Key: key(globalPartition,'ROOT'), ...condition(rootItem) } },
    updateGlobal, put(operationItem), ...materialItems.map(put), ...keyItems.map(put), put(recordItem), scopedHeadWrite,
  ] };
  const uniqueKeys = transaction.TransactItems.map(item => { const action = Object.values(item)[0]; const selected = action.Key ?? action.Item; return `${selected.pk.S}\0${selected.sk.S}`; });
  if (new Set(uniqueKeys).size !== uniqueKeys.length) throw unavailable();
  // Same intent uses identical token; this does not authorize retry after a
  // lost response, nor replace observation of the persisted OP and witness.
  transaction.ClientRequestToken = digest(JSON.stringify(['posta/spool-key-reservation-transaction/v1', transaction])).slice(0,36);
  const expectedItems = [rootItem, globalAfter, operationItem, ...materialItems, ...keyItems, recordItem, headAfter];
  const observation = { TransactItems: expectedItems.map(item => ({ Get: { TableName: table.tableName, Key: { pk: item.pk, sk: item.sk } } })) };
  return Object.freeze({ transaction, observation, expectedItems, operationDigest, nextGlobalHead: nextHead, registryDigest, ...gates });
}
export function inspectOperationalSpoolKeyReservation(options, response) {
  const expected = buildOperationalSpoolKeyReservation(options);
  let matched = false;
  try {
    const captured = capturePlainData(response, ['Responses','$metadata','ConsumedCapacity']);
    const metadata = capturePlainData(captured.$metadata);
    const rows = array(captured.Responses, 100);
    matched = metadata.httpStatusCode === 200 && rows.length === expected.expectedItems.length &&
      rows.every((row, index) => sameItem(exact(row, ['Item']).Item, expected.expectedItems[index]));
  } catch { /* Unknown, partial or divergent observation stays closed. */ }
  return Object.freeze({ reservationObserved: matched, operationDigest: expected.operationDigest, ...gates });
}
