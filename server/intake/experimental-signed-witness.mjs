// Laboratory adapter for the independent administrative witness described by
// ADR-018. It authenticates a response contract but does not choose, provision
// or prove an independent witness, TLS channel, operator boundary or durable
// anti-rollback floor. Production and Lambda usage are deliberately refused.
import { createHash, KeyObject, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';

const unavailable = () => new Error('signed witness unavailable');
const hash = /^[0-9a-f]{64}$/;
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uint64 = /^(0|[1-9][0-9]{0,19})$/;
const maxUint64 = (1n << 64n) - 1n;
const responseFields = ['format', 'witnessId', 'witnessVersion', 'challenge', 'request',
  'operationId', 'kind', 'state', 'winner', 'installationId', 'generationId', 'epochId',
  'subjectId', 'account', 'region', 'tableName', 'tableId', 'rootVersion', 'bindingDigest'];
const signedWitnessCapabilities = new WeakMap();

function activeLaboratory() {
  return process.env.NODE_ENV === 'test' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
}

function activeOperational() {
  return process.env.NODE_ENV === 'production' && Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);
}

function safeCounter(value) {
  if (typeof value !== 'string' || !uint64.test(value) || BigInt(value) > maxUint64) throw unavailable();
  return value;
}

function safeIdentity(value, kind) {
  const subject = kind === 'main' ? 'storeId' : 'sessionId';
  const fields = ['installationId', 'generationId', 'epochId', 'rootVersion', 'digest', 'table', subject];
  const normalizedFields = ['installationId', 'generationId', 'epochId', 'subjectId', 'rootVersion', 'bindingDigest', 'table'];
  let input, normalized = false;
  try { input = capturePlainData(value, fields); }
  catch {
    try { input = capturePlainData(value, normalizedFields); normalized = true; }
    catch { throw unavailable(); }
  }
  const digest = normalized ? input.bindingDigest : input.digest;
  const subjectId = normalized ? input.subjectId : input[subject];
  if (Object.keys(input).length !== (normalized ? normalizedFields.length : fields.length) ||
      !id.test(input.installationId ?? '') || !id.test(input.generationId ?? '') ||
      !id.test(input.epochId ?? '') || !hash.test(digest ?? '') ||
      (kind === 'main' ? !id.test(subjectId ?? '') : !uuid.test(subjectId ?? ''))) throw unavailable();
  const table = capturePlainData(input.table, ['account', 'region', 'tableName', 'tableId']);
  if (Object.keys(table).length !== 4 || !/^[0-9]{12}$/.test(table.account ?? '') ||
      !/^[a-z]{2}(?:-gov)?-[a-z]+-[1-9]$/.test(table.region ?? '') ||
      !/^[A-Za-z0-9_.-]{3,255}$/.test(table.tableName ?? '') ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(table.tableId ?? '')) throw unavailable();
  return Object.freeze({ installationId: input.installationId, generationId: input.generationId,
    epochId: input.epochId, subjectId, rootVersion: safeCounter(input.rootVersion),
    bindingDigest: digest, table: Object.freeze({ account: table.account, region: table.region,
      tableName: table.tableName, tableId: table.tableId }) });
}

export function captureSignedWitnessPlan(value) {
  const fields = ['format', 'operationId', 'kind', 'previous', 'pending', 'barrier',
    'clean', 'admission', 'ack', 'send'];
  const plan = capturePlainData(value, fields);
  if (Object.keys(plan).length !== fields.length || plan.format !== 1 ||
      !hash.test(plan.operationId ?? '') || !['main', 'dlq'].includes(plan.kind) ||
      plan.clean !== false || plan.admission !== false || plan.ack !== false || plan.send !== false) throw unavailable();
  const previous = safeIdentity(plan.previous, plan.kind);
  const pending = safeIdentity(plan.pending, plan.kind);
  const barrier = safeIdentity(plan.barrier, plan.kind);
  const same = (a, b) => a.installationId === b.installationId &&
    ['account', 'region', 'tableName', 'tableId'].every(field => a.table[field] === b.table[field]);
  if (!same(previous, pending) || !same(previous, barrier) ||
      (plan.kind === 'main' && (previous.subjectId !== pending.subjectId || previous.subjectId !== barrier.subjectId)) ||
      (plan.kind === 'dlq' && (previous.subjectId === pending.subjectId || previous.subjectId === barrier.subjectId ||
        pending.subjectId === barrier.subjectId)) ||
      previous.generationId === pending.generationId || previous.generationId === barrier.generationId ||
      pending.generationId === barrier.generationId || previous.epochId === pending.epochId ||
      previous.epochId === barrier.epochId || pending.epochId === barrier.epochId ||
      BigInt(pending.rootVersion) !== BigInt(previous.rootVersion) + 1n ||
      pending.rootVersion !== barrier.rootVersion || pending.bindingDigest === barrier.bindingDigest) throw unavailable();
  const planBinding = identity => Object.freeze({ installationId: identity.installationId,
    generationId: identity.generationId, epochId: identity.epochId, rootVersion: identity.rootVersion,
    digest: identity.bindingDigest, table: identity.table,
    ...(plan.kind === 'main' ? { storeId: identity.subjectId } : { sessionId: identity.subjectId }) });
  const summary = Object.freeze({ kind: plan.kind, previous: planBinding(previous),
    pending: planBinding(pending), barrier: planBinding(barrier) });
  const operationId = createHash('sha256').update(Buffer.from(JSON.stringify(
    ['posta/two-domain-root-transition/v1', summary]))).digest('hex');
  if (operationId !== plan.operationId) throw unavailable();
  return Object.freeze({ format: 1, operationId: plan.operationId, kind: plan.kind,
    previous, pending, barrier, clean: false, admission: false, ack: false, send: false });
}

function safeChallenge(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw unavailable();
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== value) throw unavailable();
  return value;
}

function captureResponse(value) {
  const response = capturePlainData(value, responseFields);
  if (Object.keys(response).length !== responseFields.length || response.format !== 1 ||
      !id.test(response.witnessId ?? '') || !hash.test(response.operationId ?? '') ||
      !['reserve', 'observe', 'resolve'].includes(response.request) ||
      !['main', 'dlq'].includes(response.kind) || !['PREPARED', 'RESOLVED'].includes(response.state) ||
      !id.test(response.installationId ?? '') || !id.test(response.generationId ?? '') ||
      !id.test(response.epochId ?? '') || !id.test(response.subjectId ?? '') ||
      !/^[0-9]{12}$/.test(response.account ?? '') ||
      !/^[a-z]{2}(?:-gov)?-[a-z]+-[1-9]$/.test(response.region ?? '') ||
      !/^[A-Za-z0-9_.-]{3,255}$/.test(response.tableName ?? '') ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(response.tableId ?? '') ||
      !hash.test(response.bindingDigest ?? '')) throw unavailable();
  safeCounter(response.witnessVersion);
  safeCounter(response.rootVersion);
  safeChallenge(response.challenge);
  if ((response.state === 'PREPARED' && response.winner !== null) ||
      (response.state === 'RESOLVED' && !['PENDING', 'BARRIER'].includes(response.winner))) throw unavailable();
  return Object.freeze({ ...response });
}

export function signedWitnessResponseBytes(value) {
  const response = captureResponse(value);
  return Buffer.from(JSON.stringify(['posta/administrative-witness-response/ed25519/v1',
    ...responseFields.map(field => response[field])]), 'utf8');
}

function stateDigest(response) {
  return createHash('sha256').update(JSON.stringify(['posta/administrative-witness-state/v1',
    response.witnessId, response.witnessVersion, response.operationId, response.kind, response.state,
    response.winner, response.installationId, response.generationId, response.epochId,
    response.subjectId, response.account, response.region, response.tableName, response.tableId,
    response.rootVersion, response.bindingDigest])).digest();
}

function expectedIdentity(plan, response) {
  if (response.state === 'PREPARED' || response.winner === 'PENDING') return plan.pending;
  return plan.barrier;
}

function verifyResponse({ value, signature, publicKey, plan, witnessId, challenge, request, winner,
  previousVersion, previousStateDigest }) {
  const response = captureResponse(value);
  if (!(publicKey instanceof KeyObject) || publicKey.type !== 'public' ||
      publicKey.asymmetricKeyType !== 'ed25519' || typeof signature !== 'string' ||
      !/^[A-Za-z0-9_-]{86}$/.test(signature)) throw unavailable();
  const signatureBytes = Buffer.from(signature, 'base64url');
  if (signatureBytes.length !== 64 || signatureBytes.toString('base64url') !== signature ||
      !verify(null, signedWitnessResponseBytes(response), publicKey, signatureBytes)) throw unavailable();
  const expected = expectedIdentity(plan, response);
  if (response.witnessId !== witnessId || response.challenge !== challenge || response.request !== request ||
      response.operationId !== plan.operationId || response.kind !== plan.kind ||
      response.installationId !== expected.installationId || response.generationId !== expected.generationId ||
      response.epochId !== expected.epochId || response.subjectId !== expected.subjectId ||
      response.rootVersion !== expected.rootVersion || response.bindingDigest !== expected.bindingDigest ||
      ['account', 'region', 'tableName', 'tableId'].some(field => response[field] !== expected.table[field]) ||
      (request === 'resolve' && (response.state !== 'RESOLVED' || response.winner !== winner))) throw unavailable();
  const version = BigInt(response.witnessVersion);
  const digest = stateDigest(response);
  if (previousVersion !== undefined && (version < previousVersion ||
      (version === previousVersion && (!previousStateDigest || previousStateDigest.length !== digest.length ||
        !timingSafeEqual(previousStateDigest, digest))))) throw unavailable();
  return { response, version, digest };
}

function safeEnvelope(value) {
  const envelope = capturePlainData(value, ['response', 'signature']);
  if (Object.keys(envelope).length !== 2) throw unavailable();
  return envelope;
}

export function createExperimentalSignedWitness(options) {
  return createSignedWitness(options, activeLaboratory, 'experimental');
}

export function createOperationalSignedWitness(options) {
  return createSignedWitness(options, activeOperational, 'operational');
}

function createSignedWitness({ plan: inputPlan, publicKey, witnessId, exchange,
  timeoutMs = 5000 }, runtimeAllowed, mode) {
  if (!runtimeAllowed() || !(publicKey instanceof KeyObject) || publicKey.type !== 'public' ||
      publicKey.asymmetricKeyType !== 'ed25519' || !id.test(witnessId ?? '') ||
      typeof exchange !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw unavailable();
  const plan = captureSignedWitnessPlan(inputPlan);
  let closed = false, busy = false, uncertain = false, previousVersion, previousStateDigest, active;
  const pending = new Set();
  async function invoke(request, winner = null) {
    if (!runtimeAllowed() || closed || busy || pending.size) throw unavailable();
    busy = true;
    const challenge = randomBytes(32).toString('base64url');
    const controller = new AbortController();
    const body = Object.freeze({ format: 1, request, challenge, operationId: plan.operationId,
      kind: plan.kind, winner, minimumWitnessVersion: previousVersion?.toString() ?? '0',
      expectedRootVersion: plan.pending.rootVersion, expectedBindingDigest: plan.pending.bindingDigest });
    let finish, timer;
    active = new Promise(resolve => { finish = resolve; });
    const operation = Promise.resolve().then(() => exchange(body, Object.freeze({ signal: controller.signal })));
    pending.add(operation);
    operation.then(() => pending.delete(operation), () => pending.delete(operation));
    try {
      const raw = await Promise.race([operation, new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, timeoutMs);
      })]);
      if (!runtimeAllowed() || closed || controller.signal.aborted) throw unavailable();
      const envelope = safeEnvelope(raw);
      const verified = verifyResponse({ value: envelope.response, signature: envelope.signature,
        publicKey, plan, witnessId, challenge, request, winner, previousVersion, previousStateDigest });
      previousVersion = verified.version;
      previousStateDigest = verified.digest;
      uncertain = false;
      return Object.freeze({ operationId: plan.operationId, state: verified.response.state,
        winner: verified.response.winner, clean: false, admission: false, ack: false, send: false });
    } catch {
      uncertain = true;
      controller.abort();
      throw unavailable();
    } finally {
      clearTimeout(timer);
      busy = false;
      active = undefined;
      finish();
    }
  }
  const capability = Object.freeze({
    reserve(value) {
      if (value !== inputPlan) throw unavailable();
      return invoke('reserve');
    },
    observe(operationId) {
      if (operationId !== plan.operationId) throw unavailable();
      return invoke('observe');
    },
    resolve(value) {
      const input = capturePlainData(value, ['operationId', 'winner', 'rootVersion', 'bindingDigest']);
      if (Object.keys(input).length !== 4 || input.operationId !== plan.operationId ||
          !['PENDING', 'BARRIER'].includes(input.winner)) throw unavailable();
      const expected = input.winner === 'PENDING' ? plan.pending : plan.barrier;
      if (input.rootVersion !== expected.rootVersion || input.bindingDigest !== expected.bindingDigest) throw unavailable();
      return invoke('resolve', input.winner);
    },
    status: () => Object.freeze({ closed, busy, pending: pending.size, uncertain,
      witnessVersion: previousVersion?.toString() ?? null, monotonicFloorDurable: false,
      clean: false, admission: false, ack: false, send: false }),
    async closeAndWait() {
      closed = true;
      if (active) await active;
      while (pending.size) await Promise.allSettled([...pending]);
      return Object.freeze({ closed: true, uncertain, clean: false, admission: false, ack: false, send: false });
    },
  });
  signedWitnessCapabilities.set(capability, mode);
  return capability;
}

// Internal brand check for compositions that must not accept an arbitrary
// object with look-alike witness methods. It does not turn the laboratory
// witness into a production trust root.
export function assertExperimentalSignedWitness(value) {
  if (signedWitnessCapabilities.get(value) !== 'experimental') throw unavailable();
  return value;
}

export function assertOperationalSignedWitness(value) {
  if (signedWitnessCapabilities.get(value) !== 'operational') throw unavailable();
  return value;
}
