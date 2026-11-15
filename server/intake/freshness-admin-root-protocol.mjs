// Experimental administrative transactions. A signed binding and DynamoDB
// conditions do not prove physical containment, reconciliation or admission.
import { timingSafeEqual } from 'node:crypto';
import { loadMediatorBinding } from './mediator-binding-loader.mjs';

const trusted = new WeakSet();
const unavailable = () => new Error('freshness administration unavailable');
const s = value => ({ S: value });
const n = value => ({ N: value });
const max = (1n << 64n) - 1n;

export function verifyFreshnessAdminBinding(bytes, pins) {
  const loaded = loadMediatorBinding(bytes, pins);
  const result = Object.freeze({ binding: loaded.binding, table: loaded.envelope.payload.table, digest: loaded.expectedBindingDigest, publicKey: loaded.publicKey });
  trusted.add(result);
  return result;
}

function entries(value) {
  if (!trusted.has(value)) throw unavailable();
  const b = value.binding;
  const table = value.table.tableName;
  const pk = s(`FRESHROOT#${b.installationId}#STORE#${b.storeId}`);
  const key = name => ({ pk, sk: s(name) });
  const keys = { root: key('MEDIATOR_BINDING'), generation: key(`GEN#${b.generationId}`), epoch: key(`EPOCH#${b.epochId}`), version: key(`VERSION#${b.rootVersion}`) };
  const identity = { protocol: n('1'), installation_id: s(b.installationId), store_id: s(b.storeId), generation_id: s(b.generationId), epoch_id: s(b.epochId), root_version: n(b.rootVersion), binding_digest: s(value.digest) };
  const put = k => ({ Put: { TableName: table, Item: { ...k, ...identity }, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' } });
  const vals = { ':protocol': n('1'), ':installation': s(b.installationId), ':store': s(b.storeId), ':generation': s(b.generationId), ':epoch': s(b.epochId), ':version': n(b.rootVersion), ':digest': s(value.digest) };
  const condition = 'protocol = :protocol AND installation_id = :installation AND store_id = :store AND generation_id = :generation AND epoch_id = :epoch AND root_version = :version AND binding_digest = :digest';
  const check = k => ({ ConditionCheck: { TableName: table, Key: k, ConditionExpression: condition, ExpressionAttributeValues: vals } });
  return { table, keys, identity, put, vals, condition, check };
}

// Explicit first installation only; absence of records does not establish that
// an installation, restored table or earlier generation never existed.
export function buildFreshnessRootInitialProvision(value) {
  const e = entries(value);
  if (value.binding.rootVersion !== '1') throw unavailable();
  const root = e.put(e.keys.root);
  root.Put.Item.phase = s('CLOSED');
  return { TransactItems: [root, e.put(e.keys.generation), e.put(e.keys.epoch), e.put(e.keys.version)] };
}

// Competes with a possibly delayed initial provision for the same root and
// version. If the barrier wins, the pending identity is permanently occupied
// by rejection records; neither outcome proves that initial provisioning was
// appropriate for a restored or previously used installation.
export function buildFreshnessRootInitialBarrier(pending, barrier) {
  buildFreshnessRootInitialProvision(pending);
  const transaction = buildFreshnessRootInitialProvision(barrier);
  const a = pending.binding, b = barrier.binding;
  const x = pending.publicKey.export({ type: 'spki', format: 'der' });
  const y = barrier.publicKey.export({ type: 'spki', format: 'der' });
  if (x.length !== y.length || !timingSafeEqual(x, y) || ['account', 'region', 'tableName', 'tableId'].some(field => pending.table[field] !== barrier.table[field]) || a.installationId !== b.installationId || a.storeId !== b.storeId || a.generationId === b.generationId || a.epochId === b.epochId || pending.digest === barrier.digest) throw unavailable();
  const p = entries(pending);
  for (const key of [p.keys.generation, p.keys.epoch]) {
    const tombstone = p.put(key);
    tombstone.Put.Item.state = s('REJECTED');
    transaction.TransactItems.push(tombstone);
  }
  return transaction;
}

export function buildFreshnessRootInitialBarrierObservation(pending, barrier) {
  buildFreshnessRootInitialBarrier(pending, barrier);
  const p = entries(pending), b = entries(barrier);
  return { TransactItems: [p.keys.root, p.keys.generation, p.keys.epoch, b.keys.generation, b.keys.epoch, p.keys.version].map(key => ({ Get: { TableName: p.table, Key: key } })) };
}

export function parseFreshnessRootInitialBarrierObservation(pending, barrier, response) {
  const transaction = buildFreshnessRootInitialBarrier(pending, barrier);
  if (response?.$metadata?.httpStatusCode !== 200 || !Array.isArray(response.Responses) || response.Responses.length !== 6 || [0, 1, 2, 3, 4, 5].some(index => !Object.hasOwn(response.Responses, index)) || response.Responses.some(row => !row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(key => key !== 'Item'))) throw unavailable();
  const rows = response.Responses;
  const view = indices => ({ $metadata: { httpStatusCode: 200 }, Responses: indices.map(index => rows[index]) });
  const p = parseFreshnessRootObservation(pending, view([0, 1, 2, 5]));
  const b = parseFreshnessRootObservation(barrier, view([0, 3, 4, 5]));
  function exact(actual, expected) {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual) || Object.keys(actual).sort().join(',') !== Object.keys(expected).sort().join(',')) return false;
    return Object.entries(expected).every(([key, want]) => {
      const attr = actual[key], type = Object.keys(want)[0];
      return attr && typeof attr === 'object' && !Array.isArray(attr) && Object.keys(attr).length === 1 && attr[type] === want[type];
    });
  }
  let status = 'DIVERGED', phase;
  if (p.status === 'BINDING_VISIBLE' && rows[3].Item === undefined && rows[4].Item === undefined) { status = 'PENDING_VISIBLE'; phase = p.phase; }
  else if (b.status === 'BINDING_VISIBLE' && exact(rows[1].Item, transaction.TransactItems[4].Put.Item) && exact(rows[2].Item, transaction.TransactItems[5].Put.Item)) { status = 'BARRIER_VISIBLE'; phase = b.phase; }
  else if (rows.every(row => row.Item === undefined)) status = 'ABSENT';
  return Object.freeze({ status, ...(phase ? { phase } : {}), clean: false, admission: false, ack: false });
}

// Retirement closes future conditional authority transactions, but cannot
// revoke a previously committed reservation or fence a process or SES call.
export function buildFreshnessRootRetire(value) {
  const e = entries(value);
  return { TransactItems: [
    { Update: { TableName: e.table, Key: e.keys.root, UpdateExpression: 'SET #phase = :retired', ConditionExpression: `${e.condition} AND #phase IN (:active, :closed)`, ExpressionAttributeNames: { '#phase': 'phase' }, ExpressionAttributeValues: { ...e.vals, ':active': s('ACTIVE'), ':closed': s('CLOSED'), ':retired': s('RETIRED') } } },
    e.check(e.keys.generation), e.check(e.keys.epoch), e.check(e.keys.version),
  ] };
}

// Observe the root and the three identity records in the same snapshot.
// ABSENT is not proof of first installation or that an earlier request cannot
// arrive later. RETIRED does not prove a local process or SES call is stopped.
export function buildFreshnessRootObservation(value) {
  const e = entries(value);
  return { TransactItems: [e.keys.root, e.keys.generation, e.keys.epoch, e.keys.version].map(key => ({ Get: { TableName: e.table, Key: key } })) };
}

export function parseFreshnessRootObservation(value, response) {
  buildFreshnessRootObservation(value);
  if (response?.$metadata?.httpStatusCode !== 200 || !Array.isArray(response.Responses) || response.Responses.length !== 4 || [0, 1, 2, 3].some(index => !Object.hasOwn(response.Responses, index)) || response.Responses.some(row => !row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(key => key !== 'Item'))) throw unavailable();
  const e = entries(value), rows = response.Responses.map(row => row.Item);
  const item = key => ({ ...key, ...e.identity });
  function exact(actual, expected) {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual) || Object.keys(actual).sort().join(',') !== Object.keys(expected).sort().join(',')) return false;
    return Object.entries(expected).every(([key, expectedValue]) => {
      const attr = actual[key], type = Object.keys(expectedValue)[0];
      return attr && typeof attr === 'object' && !Array.isArray(attr) && Object.keys(attr).length === 1 && attr[type] === expectedValue[type];
    });
  }
  const recordsMatch = [e.keys.generation, e.keys.epoch, e.keys.version].every((key, index) => exact(rows[index + 1], item(key)));
  const phase = recordsMatch ? ['CLOSED', 'ACTIVE', 'RETIRED'].find(state => exact(rows[0], { ...item(e.keys.root), phase: s(state) })) : undefined;
  const status = phase ? 'BINDING_VISIBLE' : rows.every(row => row === undefined) ? 'ABSENT' : 'DIVERGED';
  return Object.freeze({ status, ...(phase ? { phase } : {}), clean: false, admission: false, ack: false });
}

// Advance leaves the replacement CLOSED. Old identity records are checked,
// new generation, epoch and version records are created once and retained.
export function buildFreshnessRootAdvance(previous, next) {
  const a = entries(previous), b = entries(next), x = previous.binding, y = next.binding;
  const oldKey = previous.publicKey.export({ type: 'spki', format: 'der' });
  const newKey = next.publicKey.export({ type: 'spki', format: 'der' });
  if (oldKey.length !== newKey.length || !timingSafeEqual(oldKey, newKey) || ['account', 'region', 'tableName', 'tableId'].some(field => previous.table[field] !== next.table[field]) || x.installationId !== y.installationId || x.storeId !== y.storeId || x.generationId === y.generationId || x.epochId === y.epochId || previous.digest === next.digest || BigInt(x.rootVersion) >= max || BigInt(y.rootVersion) !== BigInt(x.rootVersion) + 1n) throw unavailable();
  return { TransactItems: [
    { Put: { TableName: b.table, Item: { ...b.keys.root, ...b.identity, phase: s('CLOSED') }, ConditionExpression: `${a.condition} AND #phase = :retired`, ExpressionAttributeNames: { '#phase': 'phase' }, ExpressionAttributeValues: { ...a.vals, ':retired': s('RETIRED') } } },
    a.check(a.keys.generation), a.check(a.keys.epoch), a.check(a.keys.version),
    b.put(b.keys.generation), b.put(b.keys.epoch), b.put(b.keys.version),
  ] };
}

// Atomically observes the previous root, both immutable identity ledgers and
// the candidate version. PREVIOUS_VISIBLE does not prove that a dispatched
// advance cannot still commit; callers must use the competing barrier before
// resolving an ambiguous mutation.
export function buildFreshnessRootAdvanceObservation(previous, next) {
  buildFreshnessRootAdvance(previous, next);
  const a = entries(previous), b = entries(next);
  return { TransactItems: [a.keys.root, a.keys.generation, a.keys.epoch, a.keys.version, b.keys.generation, b.keys.epoch, b.keys.version]
    .map(key => ({ Get: { TableName: a.table, Key: key } })) };
}

export function parseFreshnessRootAdvanceObservation(previous, next, response) {
  buildFreshnessRootAdvanceObservation(previous, next);
  if (response?.$metadata?.httpStatusCode !== 200 || !Array.isArray(response.Responses) ||
      response.Responses.length !== 7 || Array.from({ length: 7 }, (_, index) => index)
        .some(index => !Object.hasOwn(response.Responses, index)) ||
      response.Responses.some(row => !row || typeof row !== 'object' || Array.isArray(row) ||
        Object.keys(row).some(key => key !== 'Item'))) throw unavailable();
  const rows = response.Responses.map(row => row.Item), a = entries(previous), b = entries(next);
  function exact(actual, expected) {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual) ||
        Object.keys(actual).sort().join(',') !== Object.keys(expected).sort().join(',')) return false;
    return Object.entries(expected).every(([key, wanted]) => {
      const value = actual[key], type = Object.keys(wanted)[0];
      return value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === 1 && value[type] === wanted[type];
    });
  }
  const item = (entry, key) => ({ ...key, ...entry.identity });
  const oldIntact = exact(rows[1], item(a, a.keys.generation)) &&
    exact(rows[2], item(a, a.keys.epoch)) && exact(rows[3], item(a, a.keys.version));
  const nextIntact = exact(rows[4], item(b, b.keys.generation)) &&
    exact(rows[5], item(b, b.keys.epoch)) && exact(rows[6], item(b, b.keys.version));
  const nextAbsent = rows.slice(4).every(row => row === undefined);
  const phase = entry => ['CLOSED', 'ACTIVE', 'RETIRED'].find(state =>
    exact(rows[0], { ...item(entry, entry.keys.root), phase: s(state) }));
  let status = 'DIVERGED', visiblePhase;
  if (oldIntact && nextIntact && (visiblePhase = phase(b))) status = 'NEXT_VISIBLE';
  else if (oldIntact && nextAbsent && (visiblePhase = phase(a))) status = 'PREVIOUS_VISIBLE';
  return Object.freeze({ status, ...(status !== 'DIVERGED' ? { phase: visiblePhase } : {}),
    clean: false, admission: false, ack: false });
}

// Compete with a timed-out advance for the same version and consume its
// identity if the barrier wins. A delayed operation can still win first.
export function buildFreshnessRootRecoveryBarrier(previous, pending, barrier) {
  buildFreshnessRootAdvance(previous, pending);
  const transaction = buildFreshnessRootAdvance(previous, barrier);
  if (pending.binding.generationId === barrier.binding.generationId || pending.binding.epochId === barrier.binding.epochId || pending.digest === barrier.digest) throw unavailable();
  const p = entries(pending);
  for (const key of [p.keys.generation, p.keys.epoch]) {
    const tombstone = p.put(key);
    tombstone.Put.Item.state = s('REJECTED');
    transaction.TransactItems.push(tombstone);
  }
  return transaction;
}

// Observations are consistent snapshots, not proof that an in-flight write
// will not subsequently commit, nor evidence of physical fencing.
export function buildFreshnessRootRecoveryObservation(previous, pending, barrier) {
  buildFreshnessRootRecoveryBarrier(previous, pending, barrier);
  const a = entries(previous), p = entries(pending), b = entries(barrier);
  return { TransactItems: [a.keys.root, a.keys.generation, a.keys.epoch, a.keys.version, p.keys.generation, p.keys.epoch, b.keys.generation, b.keys.epoch, b.keys.version].map(key => ({ Get: { TableName: a.table, Key: key } })) };
}

export function parseFreshnessRootRecoveryObservation(previous, pending, barrier, response) {
  buildFreshnessRootRecoveryObservation(previous, pending, barrier);
  if (response?.$metadata?.httpStatusCode !== 200 || !Array.isArray(response.Responses) || response.Responses.length !== 9 || Array.from({ length: 9 }, (_, index) => index).some(index => !Object.hasOwn(response.Responses, index)) || response.Responses.some(row => !row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(key => key !== 'Item'))) throw unavailable();
  const rows = response.Responses.map(row => row.Item), a = entries(previous), p = entries(pending), b = entries(barrier);
  function exact(actual, expected) {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual) || Object.keys(actual).sort().join(',') !== Object.keys(expected).sort().join(',')) return false;
    return Object.keys(expected).every(key => {
      const x = actual[key], y = expected[key], type = Object.keys(y)[0];
      return x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length === 1 && x[type] === y[type];
    });
  }
  const item = (entry, key) => ({ ...key, ...entry.identity });
  const records = (entry, indices) => exact(rows[indices[0]], item(entry, entry.keys.generation)) && exact(rows[indices[1]], item(entry, entry.keys.epoch)) && exact(rows[indices[2]], item(entry, entry.keys.version));
  const root = entry => ['CLOSED', 'ACTIVE', 'RETIRED'].find(phase => exact(rows[0], { ...item(entry, entry.keys.root), phase: s(phase) }));
  const tombstone = (entry, key) => ({ ...item(entry, key), state: s('REJECTED') });
  const absent = indices => indices.every(i => rows[i] === undefined);
  let status = 'DIVERGED', phase;
  if (records(a, [1, 2, 3])) {
    if ((phase = root(b)) && records(b, [6, 7, 8]) && exact(rows[4], tombstone(p, p.keys.generation)) && exact(rows[5], tombstone(p, p.keys.epoch))) status = 'BARRIER_VISIBLE';
    else if ((phase = root(p)) && records(p, [4, 5, 8]) && absent([6, 7])) status = 'PENDING_VISIBLE';
    else if ((phase = root(a)) && absent([4, 5, 6, 7, 8])) status = 'PREVIOUS_VISIBLE';
  }
  return Object.freeze({ status, ...(status !== 'DIVERGED' ? { phase } : {}), clean: false, admission: false, ack: false });
}
