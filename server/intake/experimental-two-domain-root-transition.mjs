// Laboratory coordinator for an administrative transition split across an
// independent witness and the DynamoDB root. It never grants admission and is
// unavailable in production/Lambda. The witness transport, signatures, IAM
// and physical independence remain external requirements.
import { createHash } from 'node:crypto';
import { buildFreshnessRootRecoveryBarrier } from './freshness-admin-root-protocol.mjs';
import { buildDlqRootRecoveryBarrier } from './dlq-admin-root-protocol.mjs';

const unavailable = () => new Error('two-domain transition unavailable');
const hash = /^[a-f0-9]{64}$/;
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const closed = extra => Object.freeze({ ...extra, clean: false, admission: false, ack: false, send: false });
const trustedPlans = new WeakMap();

function safeBinding(value, kind) {
  const binding = value?.binding, table = value?.table;
  if (!binding || typeof binding !== 'object' || Array.isArray(binding) || !table ||
      typeof table !== 'object' || Array.isArray(table) || typeof value.digest !== 'string' ||
      !hash.test(value.digest)) throw unavailable();
  const common = ['installationId', 'generationId', 'epochId'];
  if (common.some(key => typeof binding[key] !== 'string' || !id.test(binding[key])) ||
      typeof binding.rootVersion !== 'string' || !/^[1-9][0-9]{0,19}$/.test(binding.rootVersion) ||
      BigInt(binding.rootVersion) > (1n << 64n) - 1n ||
      typeof table.account !== 'string' || !/^[0-9]{12}$/.test(table.account) ||
      typeof table.region !== 'string' || !/^[a-z]{2}(?:-gov)?-[a-z]+-[1-9]$/.test(table.region) ||
      typeof table.tableName !== 'string' || !/^[A-Za-z0-9_.-]{3,255}$/.test(table.tableName) ||
      typeof table.tableId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(table.tableId)) throw unavailable();
  const specific = kind === 'main'
    ? { storeId: binding.storeId }
    : { sessionId: binding.sessionId };
  if ((kind === 'main' && (typeof specific.storeId !== 'string' || !id.test(specific.storeId))) ||
      (kind === 'dlq' && (typeof specific.sessionId !== 'string' || !uuid.test(specific.sessionId)))) throw unavailable();
  return Object.freeze({ installationId: binding.installationId, generationId: binding.generationId,
    epochId: binding.epochId, rootVersion: binding.rootVersion, digest: value.digest,
    table: Object.freeze({ account: table.account, region: table.region,
      tableName: table.tableName, tableId: table.tableId }), ...specific });
}

export function buildExperimentalTwoDomainPlan({ kind, previous, pending, barrier }) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME ||
      !['main', 'dlq'].includes(kind)) throw unavailable();
  // Reuse the root protocol's trusted-binding, key, table, version and
  // distinct-identity checks before exposing a witness plan.
  if (kind === 'main') buildFreshnessRootRecoveryBarrier(previous, pending, barrier);
  else buildDlqRootRecoveryBarrier(previous, pending, barrier);
  const summary = Object.freeze({ kind, previous: safeBinding(previous, kind),
    pending: safeBinding(pending, kind), barrier: safeBinding(barrier, kind) });
  const bytes = Buffer.from(JSON.stringify(['posta/two-domain-root-transition/v1', summary]));
  const operationId = createHash('sha256').update(bytes).digest('hex');
  const plan = Object.freeze({ format: 1, operationId, ...summary, clean: false,
    admission: false, ack: false, send: false });
  trustedPlans.set(plan, Object.freeze({ previous, pending, barrier }));
  return plan;
}

function exactObservation(plan, value, expectedState) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      value.operationId !== plan.operationId || value.state !== expectedState ||
      value.clean !== false || value.admission !== false || value.ack !== false || value.send !== false) throw unavailable();
  if (expectedState === 'PREPARED') {
    if (Object.keys(value).sort().join(',') !== 'ack,admission,clean,operationId,send,state,winner' || value.winner !== null) throw unavailable();
  } else if (Object.keys(value).sort().join(',') !== 'ack,admission,clean,operationId,send,state,winner' ||
      !['PENDING', 'BARRIER'].includes(value.winner)) throw unavailable();
  return value;
}

function winnerIdentity(plan, winner) {
  return winner === 'PENDING' ? plan.pending : plan.barrier;
}

export function createExperimentalTwoDomainTransition({ plan, witness, administrator, recoveryAdministrator }) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME ||
      !plan || typeof plan !== 'object' || !hash.test(plan.operationId ?? '') || !trustedPlans.has(plan) ||
      typeof witness?.reserve !== 'function' || typeof witness?.observe !== 'function' ||
      typeof witness?.resolve !== 'function' || typeof administrator?.advance !== 'function' ||
      typeof administrator?.observeAdvance !== 'function' ||
      typeof recoveryAdministrator?.observeAdvance !== 'function' ||
      typeof recoveryAdministrator?.installRecoveryBarrier !== 'function' ||
      typeof recoveryAdministrator?.observeRecovery !== 'function' ||
      recoveryAdministrator === administrator) throw unavailable();
  let running = false, finished = false;
  const roots = trustedPlans.get(plan);
  const allowed = () => process.env.NODE_ENV === 'test' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
  async function observeWitness() {
    if (!allowed()) throw unavailable();
    const observation = await witness.observe(plan.operationId);
    if (!allowed()) throw unavailable();
    return observation?.state === 'RESOLVED'
      ? exactObservation(plan, observation, 'RESOLVED')
      : exactObservation(plan, observation, 'PREPARED');
  }
  async function resolve(winner) {
    const identity = winnerIdentity(plan, winner);
    if (!allowed()) throw unavailable();
    try { await witness.resolve(Object.freeze({ operationId: plan.operationId, winner,
      rootVersion: identity.rootVersion, bindingDigest: identity.digest })); } catch { /* Observe below. */ }
    const observation = await observeWitness();
    if (observation.state !== 'RESOLVED' || observation.winner !== winner) throw unavailable();
    finished = true;
    return closed({ status: 'RESOLVED', winner, operationId: plan.operationId });
  }
  async function reconcileRoot(root, permitBarrier) {
    const first = await root.observeAdvance(roots.previous, roots.pending);
    if (!allowed() || first?.transport !== 'RESPONSE_RECEIVED') throw unavailable();
    if (first.status === 'NEXT_VISIBLE') return resolve('PENDING');
    if (first.status !== 'PREVIOUS_VISIBLE' || !permitBarrier) throw unavailable();
    // A previous snapshot does not exclude a delayed advance. The barrier
    // competes for the same version and identities; only the joint recovery
    // snapshot may select the witness winner.
    try { await root.installRecoveryBarrier(roots.previous, roots.pending, roots.barrier); } catch { /* Observe below. */ }
    const recovery = await root.observeRecovery(roots.previous, roots.pending, roots.barrier);
    if (!allowed() || recovery?.transport !== 'RESPONSE_RECEIVED') throw unavailable();
    if (recovery.status === 'PENDING_VISIBLE') return resolve('PENDING');
    if (recovery.status === 'BARRIER_VISIBLE') return resolve('BARRIER');
    throw unavailable();
  }
  async function exclusive(action) {
    if (running || finished || !allowed()) throw unavailable();
    running = true;
    try { return await action(); }
    catch { return closed({ status: 'UNCERTAIN', operationId: plan.operationId }); }
    finally { running = false; }
  }
  return Object.freeze({
    start: () => exclusive(async () => {
      const reserved = await witness.reserve(plan);
      exactObservation(plan, reserved, 'PREPARED');
      if (!allowed()) throw unavailable();
      try { await administrator.advance(roots.previous, roots.pending); } catch { /* Reconcile below. */ }
      return reconcileRoot(administrator, false);
    }),
    recover: () => exclusive(async () => {
      const observation = await observeWitness();
      if (observation.state === 'RESOLVED') {
        finished = true;
        return closed({ status: 'RESOLVED', winner: observation.winner, operationId: plan.operationId });
      }
      return reconcileRoot(recoveryAdministrator, true);
    }),
    status: () => closed({ running, finished, operationId: plan.operationId }),
  });
}
