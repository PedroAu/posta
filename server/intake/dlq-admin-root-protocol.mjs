// Administrative transaction construction only. A signed bundle and CAS do
// not prove that an old host, SQS receive, or SES call has been fenced.
import { timingSafeEqual } from 'node:crypto';
import { loadDlqMediatorBinding } from './dlq-mediator-binding-loader.mjs';

const verified = new WeakSet();
const max = (1n << 64n) - 1n;
const s = value => ({ S: value });
const n = value => ({ N: value });
const unavailable = () => new Error('DLQ administrative root unavailable');

export function verifyDlqAdminBinding(bundleBytes, trustedPins) {
  const loaded = loadDlqMediatorBinding(bundleBytes, trustedPins);
  const result = Object.freeze({ binding: loaded.binding, table: loaded.envelope.payload.table, digest: loaded.expectedBindingDigest, publicKey: loaded.publicKey });
  verified.add(result);
  return result;
}

function values(value) {
  if (!verified.has(value)) throw unavailable();
  const b = value.binding;
  return { table: value.table.tableName, installationId: b.installationId, generationId: b.generationId, sessionId: b.sessionId, version: b.rootVersion, digest: value.digest };
}
function keys(v) {
  const pk = s(`DLQROOT#${v.installationId}`);
  return { root: { pk, sk: s('BINDING') }, generation: { pk, sk: s(`GEN#${v.generationId}`) }, session: { pk, sk: s(`SESSION#${v.sessionId}`) }, version: { pk, sk: s(`VERSION#${v.version}`) } };
}
function entries(v) {
  const k = keys(v);
  const identity = { installation_id: s(v.installationId), generation_id: s(v.generationId), session_id: s(v.sessionId), root_version: n(v.version), binding_digest: s(v.digest), protocol: n('1') };
  const put = key => ({ Put: { TableName: v.table, Item: { ...key, ...identity }, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' } });
  return { identity, keys: k, put };
}

// Explicit first installation only. Missing records are never proof that an
// older installation did not exist: caller must establish that separately.
export function buildDlqRootInitialProvision(value) {
  const v = values(value);
  if (v.version !== '1') throw unavailable();
  const e = entries(v);
  const root = e.put(e.keys.root);
  root.Put.Item.phase = s('CLOSED');
  return { TransactItems: [root, e.put(e.keys.generation), e.put(e.keys.session), e.put(e.keys.version)] };
}

// Observe only the administrative root and its immutable identity ledgers.
// This does not inspect queue state, reservations, recovery readiness or a
// physical fence.
export function buildDlqRootObservation(value) {
  const v = values(value), e = entries(v);
  return { TransactItems: [e.keys.root, e.keys.generation, e.keys.session, e.keys.version]
    .map(key => ({ Get: { TableName: v.table, Key: key } })) };
}

export function parseDlqRootObservation(value, response) {
  buildDlqRootObservation(value);
  if (response?.$metadata?.httpStatusCode !== 200 || !Array.isArray(response.Responses) || response.Responses.length !== 4 || [0, 1, 2, 3].some(index => !Object.hasOwn(response.Responses, index)) || response.Responses.some(row => !row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(key => key !== 'Item'))) throw unavailable();
  const v = values(value), e = entries(v), rows = response.Responses.map(row => row.Item);
  function exact(actual, expected) {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual) || Object.keys(actual).sort().join(',') !== Object.keys(expected).sort().join(',')) return false;
    return Object.entries(expected).every(([field, wanted]) => {
      const actualValue = actual[field], type = Object.keys(wanted)[0];
      return actualValue && typeof actualValue === 'object' && !Array.isArray(actualValue) && Object.keys(actualValue).length === 1 && actualValue[type] === wanted[type];
    });
  }
  const item = key => ({ ...key, ...e.identity });
  const ledgersMatch = [e.keys.generation, e.keys.session, e.keys.version].every((key, index) => exact(rows[index + 1], item(key)));
  const phase = ledgersMatch ? ['CLOSED', 'ACTIVE', 'RETIRED'].find(state => exact(rows[0], { ...item(e.keys.root), phase: s(state) })) : undefined;
  const status = phase ? 'BINDING_VISIBLE' : rows.every(row => row === undefined) ? 'ABSENT' : 'DIVERGED';
  return Object.freeze({ status, ...(phase ? { phase } : {}), clean: false, admission: false, ack: false });
}

// Separate administrative identity only. Requires the old identity and an
// unambiguous forward version; registry entries are never reused or deleted.
export function buildDlqRootAdvance(previous, next) {
  const a = values(previous), b = values(next);
  const keyA = previous.publicKey.export({ type: 'spki', format: 'der' });
  const keyB = next.publicKey.export({ type: 'spki', format: 'der' });
  if (keyA.length !== keyB.length || !timingSafeEqual(keyA, keyB) || ['account', 'region', 'tableName', 'tableId'].some(field => previous.table[field] !== next.table[field]) || a.installationId !== b.installationId || a.generationId === b.generationId || a.sessionId === b.sessionId || a.digest === b.digest || BigInt(a.version) >= max || BigInt(b.version) !== BigInt(a.version) + 1n) throw unavailable();
  const old = entries(a), fresh = entries(b);
  const identity = { ':installation': s(a.installationId), ':generation': s(a.generationId), ':session': s(a.sessionId), ':version': n(a.version), ':digest': s(a.digest), ':protocol': n('1') };
  const condition = 'installation_id = :installation AND generation_id = :generation AND session_id = :session AND root_version = :version AND binding_digest = :digest AND protocol = :protocol';
  return { TransactItems: [
    { Put: { TableName: b.table, Item: { ...fresh.keys.root, ...fresh.identity, phase: s('CLOSED') }, ConditionExpression: `${condition} AND #phase = :retired`, ExpressionAttributeNames: { '#phase': 'phase' }, ExpressionAttributeValues: { ...identity, ':retired': s('RETIRED') } } },
    { ConditionCheck: { TableName: a.table, Key: old.keys.generation, ConditionExpression: condition, ExpressionAttributeValues: identity } },
    { ConditionCheck: { TableName: a.table, Key: old.keys.session, ConditionExpression: condition, ExpressionAttributeValues: identity } },
    { ConditionCheck: { TableName: a.table, Key: old.keys.version, ConditionExpression: condition, ExpressionAttributeValues: identity } },
    fresh.put(fresh.keys.generation), fresh.put(fresh.keys.session), fresh.put(fresh.keys.version),
  ] };
}

// Race a possibly delayed advance with a different signed generation. The
// winner occupies the same version. If this barrier wins, ledger tombstones
// also prevent reusing the pending generation and session. Neither outcome
// proves host fencing, and a lost barrier response remains uncertain.
export function buildDlqRootRecoveryBarrier(previous, pending, barrier) {
  buildDlqRootAdvance(previous, pending);
  const transaction = buildDlqRootAdvance(previous, barrier);
  const p = values(pending), b = values(barrier);
  if (p.generationId === b.generationId || p.sessionId === b.sessionId || p.digest === b.digest) throw unavailable();
  const pendingEntries = entries(p);
  for (const key of [pendingEntries.keys.generation, pendingEntries.keys.session]) {
    const tombstone = pendingEntries.put(key);
    tombstone.Put.Item.state = s('REJECTED');
    transaction.TransactItems.push(tombstone);
  }
  return transaction;
}

// An administrative activation is a separate step. Absence of a session or
// reservation is not a fence; independent containment and reconciliation
// must be proven before executing this transaction.
export function buildDlqRootActivate(value) {
  const v = values(value), e = entries(v);
  const identity = { ':installation': s(v.installationId), ':generation': s(v.generationId), ':session': s(v.sessionId), ':version': n(v.version), ':digest': s(v.digest), ':protocol': n('1') };
  const condition = 'installation_id = :installation AND generation_id = :generation AND session_id = :session AND root_version = :version AND binding_digest = :digest AND protocol = :protocol';
  const check = key => ({ ConditionCheck: { TableName: v.table, Key: key, ConditionExpression: condition, ExpressionAttributeValues: identity } });
  const queueKey = sk => ({ pk: s(`DLQ#${v.installationId}`), sk: s(sk) });
  return { TransactItems: [
    { Update: { TableName: v.table, Key: e.keys.root, UpdateExpression: 'SET #phase = :active', ConditionExpression: `${condition} AND #phase = :closed`, ExpressionAttributeNames: { '#phase': 'phase' }, ExpressionAttributeValues: { ...identity, ':closed': s('CLOSED'), ':active': s('ACTIVE') } } },
    check(e.keys.generation), check(e.keys.session), check(e.keys.version),
    { ConditionCheck: { TableName: v.table, Key: queueKey('LATEST_OPERATION'), ConditionExpression: 'installation_id = :installation AND protocol = :protocol AND #state = :ready', ExpressionAttributeNames: { '#state': 'state' }, ExpressionAttributeValues: { ':installation': s(v.installationId), ':protocol': n('4'), ':ready': s('READY') } } },
    ...['SESSION_OWNER', 'READ_RESERVATION'].map(sk => ({ ConditionCheck: { TableName: v.table, Key: queueKey(sk), ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' } })),
  ] };
}

// Retire the current generation even while a reservation exists. This checks
// the same root item as all mediated writes, but cannot cancel a receive or
// commit which happened before this transaction won. RETIRED cannot be
// reactivated by buildDlqRootActivate; recovery must advance generation.
export function buildDlqRootRetire(value) {
  const v = values(value), e = entries(v);
  const identity = { ':installation': s(v.installationId), ':generation': s(v.generationId), ':session': s(v.sessionId), ':version': n(v.version), ':digest': s(v.digest), ':protocol': n('1') };
  const condition = 'installation_id = :installation AND generation_id = :generation AND session_id = :session AND root_version = :version AND binding_digest = :digest AND protocol = :protocol';
  const check = key => ({ ConditionCheck: { TableName: v.table, Key: key, ConditionExpression: condition, ExpressionAttributeValues: identity } });
  return { TransactItems: [
    { Update: { TableName: v.table, Key: e.keys.root, UpdateExpression: 'SET #phase = :retired', ConditionExpression: `${condition} AND #phase IN (:active, :closed)`, ExpressionAttributeNames: { '#phase': 'phase' }, ExpressionAttributeValues: { ...identity, ':active': s('ACTIVE'), ':closed': s('CLOSED'), ':retired': s('RETIRED') } } },
    check(e.keys.generation), check(e.keys.session), check(e.keys.version),
  ] };
}

// Atomically observes both candidate versions and their immutable ledgers.
// PREVIOUS_VISIBLE does not prove that a timed-out advance cannot still land.
export function buildDlqRootAdvanceObservation(previous, next) {
  // Reuse all checks on trusted bindings, table identity and version order.
  buildDlqRootAdvance(previous, next);
  const a = values(previous), b = values(next), old = entries(a), fresh = entries(b);
  return { TransactItems: [old.keys.root, old.keys.generation, old.keys.session, old.keys.version, fresh.keys.generation, fresh.keys.session, fresh.keys.version].map(key => ({ Get: { TableName: a.table, Key: key } })) };
}

export function parseDlqRootAdvanceObservation(previous, next, response) {
  buildDlqRootAdvanceObservation(previous, next);
  if (response?.$metadata?.httpStatusCode !== 200 || !Array.isArray(response.Responses) || response.Responses.length !== 7) throw unavailable();
  const items = response.Responses.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => key !== 'Item')) throw unavailable();
    return entry.Item;
  });
  const a = values(previous), b = values(next), old = entries(a), fresh = entries(b);
  function matches(item, key, value, isRoot = false) {
    const expectedFields = isRoot ? 'binding_digest,generation_id,installation_id,phase,pk,protocol,root_version,session_id,sk' : 'binding_digest,generation_id,installation_id,pk,protocol,root_version,session_id,sk';
    if (!item || typeof item !== 'object' || Object.keys(item).sort().join(',') !== expectedFields) return false;
    if (isRoot && (!item.phase || Object.keys(item.phase).length !== 1 || !['CLOSED', 'ACTIVE', 'RETIRED'].includes(item.phase.S))) return false;
    const expected = { ...key, ...entries(value).identity };
    return Object.keys(expected).every(field => {
      const actual = item[field], want = expected[field];
      return actual && typeof actual === 'object' && Object.keys(actual).length === 1 && Object.keys(want).length === 1 && actual[Object.keys(want)[0]] === want[Object.keys(want)[0]];
    });
  }
  const oldIntact = matches(items[1], old.keys.generation, a) && matches(items[2], old.keys.session, a) && matches(items[3], old.keys.version, a);
  const newIntact = matches(items[4], fresh.keys.generation, b) && matches(items[5], fresh.keys.session, b) && matches(items[6], fresh.keys.version, b);
  const newAbsent = items.slice(4).every(item => item === undefined);
  let status = 'DIVERGED';
  if (oldIntact && newIntact && matches(items[0], fresh.keys.root, b, true)) status = 'NEXT_VISIBLE';
  else if (oldIntact && newAbsent && matches(items[0], old.keys.root, a, true)) status = 'PREVIOUS_VISIBLE';
  return Object.freeze({ status, ...(status !== 'DIVERGED' ? { phase: items[0].phase.S } : {}), clean: false, admission: false, ack: false });
}

// One snapshot includes both outcomes and the pending-identity tombstones.
// A visible previous root does not exclude an operation still in flight.
export function buildDlqRootRecoveryBarrierObservation(previous, pending, barrier) {
  buildDlqRootRecoveryBarrier(previous, pending, barrier);
  const a = values(previous), old = entries(a), p = entries(values(pending)), b = entries(values(barrier));
  return { TransactItems: [old.keys.root, old.keys.generation, old.keys.session, old.keys.version, p.keys.generation, p.keys.session, b.keys.generation, b.keys.session, b.keys.version].map(key => ({ Get: { TableName: a.table, Key: key } })) };
}

export function parseDlqRootRecoveryBarrierObservation(previous, pending, barrier, response) {
  buildDlqRootRecoveryBarrierObservation(previous, pending, barrier);
  if (response?.$metadata?.httpStatusCode !== 200 || !Array.isArray(response.Responses) || response.Responses.length !== 9) throw unavailable();
  const rows = response.Responses;
  if (rows.some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => key !== 'Item'))) throw unavailable();
  const project = indices => ({ $metadata: { httpStatusCode: 200 }, Responses: indices.map(i => rows[i]) });
  const pendingView = parseDlqRootAdvanceObservation(previous, pending, project([0, 1, 2, 3, 4, 5, 8]));
  const barrierView = parseDlqRootAdvanceObservation(previous, barrier, project([0, 1, 2, 3, 6, 7, 8]));
  const expected = buildDlqRootRecoveryBarrier(previous, pending, barrier).TransactItems.slice(-2).map(item => item.Put.Item);
  function exact(item, wanted) {
    if (!item || typeof item !== 'object' || Object.keys(item).sort().join(',') !== Object.keys(wanted).sort().join(',')) return false;
    return Object.keys(wanted).every(key => {
      const actual = item[key], value = wanted[key], type = Object.keys(value)[0];
      return actual && typeof actual === 'object' && Object.keys(actual).length === 1 && actual[type] === value[type];
    });
  }
  const barrierTombstones = exact(rows[4].Item, expected[0]) && exact(rows[5].Item, expected[1]);
  const absent = indices => indices.every(i => rows[i].Item === undefined);
  let status = 'DIVERGED', phase;
  if (barrierView.status === 'NEXT_VISIBLE' && barrierTombstones) { status = 'BARRIER_VISIBLE'; phase = barrierView.phase; }
  else if (pendingView.status === 'NEXT_VISIBLE' && absent([6, 7])) { status = 'PENDING_VISIBLE'; phase = pendingView.phase; }
  else if (barrierView.status === 'PREVIOUS_VISIBLE' && absent([4, 5])) { status = 'PREVIOUS_VISIBLE'; phase = barrierView.phase; }
  return Object.freeze({ status, ...(phase ? { phase } : {}), clean: false, admission: false, ack: false });
}
