// Private read-only proof for the pinned public token lookup. The 0019
// profile requires the gateway issued by the closed Linux fixture loader.
import { createHash } from 'node:crypto';
import { classifyRevisionIdentityBusinessCatalogueV2 } from './stage-revision-identity-schema-v2.mjs';
import { assertOperationalUnsubscribeReceiptFixtureGateway } from './operational-main-coordinator-context-engine.mjs';
import { capturePublicTokenLookup } from './operational-public-token-domain.mjs';
import { canonicalRowV2 } from './authenticated-row-multiset-v2.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';
import { consentDomainFailure as failure } from './operational-consent-domain.mjs';
import {
  assertMainCheckpointV2GatewayDatabase, assertMainUnsubscribeInspectReadBatch,
  withMainUnsubscribeInspectReadBatch, captureMainCheckpointV2ReadRoots,
  describeMainCheckpointV2ReadRoots, describeMainCheckpointV2Gateway,
  pageMainCheckpointV2ReadSet,
} from './main-checkpoint-v2-gateway.mjs';

const proofs = new WeakMap();
const indexes = Object.freeze({
  jobs: 'read_jobs_token_v1', bindings: 'read_staged_job_v1',
  staging: 'read_staging_id_v1', materializations: 'read_materializations_v1',
  audit: 'read_schedule_audit_v1',
});
const fail = () => { throw failure(503); };
const text = value => {
  if (typeof value !== 'string' || !value.isWellFormed()) fail();
  return { type: 'text', value: Buffer.from(value, 'utf8') };
};
const anchorIdentity = anchor => JSON.stringify(['installationId', 'storeId', 'generationId', 'epochId', 'policyVersion', 'tenantId', 'ownerEmail'].map(key => anchor[key]));
const sqlEqual = (left, right) => left !== null && right !== null && left === right;
const add = (left, right) => {
  const result = left + right;
  if (!Number.isSafeInteger(result)) fail();
  return result;
};

function rowOf(item) {
  const result = Object.create(null);
  for (const cell of item.cells) {
    if (Object.hasOwn(result, cell.name)) fail();
    result[cell.name] = cell;
  }
  return result;
}
function field(row, name, kind) {
  if (!Object.hasOwn(row, name)) fail();
  let value = row[name];
  if (value && typeof value === 'object' && Object.hasOwn(value, 'type')) {
    if (value.type === 'null') return null;
    const bytes = Buffer.from(value.value);
    if (kind === 'text' && value.type === 'text') {
      const decoded = bytes.toString('utf8');
      if (!Buffer.from(decoded, 'utf8').equals(bytes)) fail();
      value = decoded;
    } else if (kind === 'integer' && value.type === 'integer') {
      const decoded = bytes.toString('ascii');
      if (!/^(0|-?[1-9][0-9]*)$/.test(decoded) || !Buffer.from(decoded, 'ascii').equals(bytes)) fail();
      value = BigInt(decoded);
    } else fail();
  }
  if (value === null) return null;
  if (kind === 'text' && typeof value === 'string') return value;
  if (kind === 'integer' && typeof value === 'bigint') return value;
  fail();
}

function consumePages({ indexId, values, root, indexRoot, readPage, hash, check }) {
  const seen = new Set(), rows = [];
  let cursor, pages = 0, first = true, primaryRoot, total = 0;
  hash.update(JSON.stringify([indexId, values]));
  do {
    if (++pages > 1024) fail();
    const page = readPage(cursor);
    check();
    if (page.globalRoot !== root || page.indexRoot !== indexRoot || !Array.isArray(page.items) ||
      page.items.length > 128 || !Number.isSafeInteger(page.cardinality) || page.cardinality < 0 ||
      page.rangeExhausted !== (page.nextCursor === null) || page.complete !== (first && page.nextCursor === null)) fail();
    if (primaryRoot === undefined) primaryRoot = page.primaryRoot;
    else if (primaryRoot !== page.primaryRoot) fail();
    let counted = 0;
    for (const item of page.items) {
      if (!Number.isSafeInteger(item.count) || item.count < 1) fail();
      counted = add(counted, item.count);
      const bytes = canonicalRowV2(item.cells);
      hash.update(JSON.stringify([item.count, bytes.length])); hash.update(bytes);
      rows.push(Object.freeze({ row: rowOf(item), count: item.count }));
    }
    if (counted !== page.cardinality) fail();
    total = add(total, counted);
    hash.update(JSON.stringify([page.indexRoot, page.primaryRoot, page.cardinality, page.nextCursor, page.rangeExhausted]));
    if (page.nextCursor !== null) {
      if (typeof page.nextCursor !== 'string' || !page.nextCursor.length || !page.items.length || seen.has(page.nextCursor)) fail();
      seen.add(page.nextCursor);
    }
    cursor = page.nextCursor; first = false;
  } while (cursor !== null);
  hash.update(JSON.stringify([indexId, total, pages]));
  return rows;
}
function readRows(gateway, root, roots, name, values, hash, check) {
  check();
  const indexId = indexes[name], selected = roots.indexes.find(row => row.id === indexId);
  if (!selected || roots.indexes.filter(row => row.id === indexId).length !== 1) fail();
  const cells = values.map(text);
  return consumePages({ indexId, values, root, indexRoot: selected.root, hash, check,
    readPage: cursor => pageMainCheckpointV2ReadSet(gateway, { expectedGlobalRoot: root, indexId, cells, cursor, limit: 128 }) });
}

export function consumeUnsubscribePagesFixture(pages) {
  if (process.platform !== 'linux' || process.env.NODE_ENV !== 'test' ||
    process.env.POSTA_TEST_SLICE !== '1' || process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined ||
    !Array.isArray(pages) || !pages.length) fail();
  return consumePages({ indexId: indexes.jobs, values: ['fixture'], root: 'root', indexRoot: 'index',
    hash: createHash('sha256'), check: () => true,
    readPage: cursor => pages[cursor === undefined ? 0 : Number(cursor)] ?? fail() });
}

function projectToken(read, anchor, request) {
  let visible = 0, foundTenant = null, foundId = null;
  for (const { row: job, count: jobCount } of read('jobs', [request.payload.token])) {
    const token = field(job, 'token', 'text'), mode = field(job, 'mode', 'text');
    if (token !== request.payload.token) fail();
    if (!['smtp', 'ses', 'ses-test'].includes(mode)) continue;
    const id = field(job, 'id', 'text'), tenant = field(job, 'tenant', 'text');
    const status = field(job, 'status', 'text'), campaign = field(job, 'campaign', 'text'), contact = field(job, 'contact', 'text');
    const bindings = id === null ? [] : read('bindings', [id]);
    for (const bindingEntry of bindings.length ? bindings : [{ row: null, count: 1 }]) {
      const jobBindingRow = bindingEntry.row;
      if (jobBindingRow && field(jobBindingRow, 'job', 'text') !== id) fail();
      const intent = jobBindingRow ? field(jobBindingRow, 'intent_id', 'text') : null;
      const stages = intent === null ? [] : read('staging', [intent]);
      for (const stageEntry of stages.length ? stages : [{ row: null, count: 1 }]) {
        const stage = stageEntry.row;
        if (stage && field(stage, 'intent_id', 'text') !== intent) fail();
        let admitted = false;
        if (!jobBindingRow) admitted = status !== null && status !== 'staged';
        else if (stage && sqlEqual(field(jobBindingRow, 'tenant', 'text'), tenant) &&
          sqlEqual(field(jobBindingRow, 'contact', 'text'), contact) &&
          sqlEqual(field(stage, 'tenant', 'text'), tenant) &&
          sqlEqual(field(stage, 'campaign', 'text'), campaign) &&
          field(stage, 'state', 'text') === 'published') {
          const stageId = field(stage, 'intent_id', 'text');
          if (stageId !== null) {
            const materializations = read('materializations', [stageId]);
            const audit = read('audit', [stageId, 'cancel']);
            const hasMaterialization = materializations.some(({ row }) =>
              sqlEqual(field(row, 'intent_id', 'text'), stageId) &&
              sqlEqual(field(row, 'tenant', 'text'), field(stage, 'tenant', 'text')) &&
              sqlEqual(field(row, 'campaign', 'text'), field(stage, 'campaign', 'text')) &&
              sqlEqual(field(row, 'revision', 'text'), field(stage, 'revision', 'text')) &&
              sqlEqual(field(row, 'job_count', 'integer'), field(stage, 'total', 'integer')));
            if (audit.some(({ row }) => field(row, 'intent_id', 'text') !== stageId || field(row, 'action', 'text') !== 'cancel')) fail();
            admitted = hasMaterialization && audit.length === 0;
          }
        }
        if (!admitted) continue;
        const contribution = jobCount * bindingEntry.count * stageEntry.count;
        if (!Number.isSafeInteger(contribution)) fail();
        visible = add(visible, contribution);
        if (visible > 1) fail();
        foundTenant = tenant; foundId = id;
      }
    }
  }
  if (!visible) return Object.freeze({ found: false });
  if (typeof foundId !== 'string' || !foundId.length || typeof foundTenant !== 'string') fail();
  return Object.freeze({ found: foundTenant === anchor.tenantId });
}

// The fixture tests the SQL projection in schemas that can contain duplicates
// forbidden by 0018. It is not a proof and is unavailable in operational mode.
export function projectUnsubscribeTokenFixture(reader, anchor, input) {
  if (process.platform !== 'linux' || process.env.NODE_ENV !== 'test' ||
    process.env.POSTA_TEST_SLICE !== '1' || process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined ||
    typeof reader !== 'function') fail();
  return projectToken(reader, anchor, capturePublicTokenLookup(input));
}

export function proveOperationalUnsubscribeInspect(db, gateway, expectedRoot, anchor, request, assertFence) {
  requireSynchronousGuard(assertFence(), 'Unsubscribe inspection unavailable.');
  assertMainCheckpointV2GatewayDatabase(gateway, db);
  return withMainUnsubscribeInspectReadBatch(gateway, { expectedRoot, anchor, request, assertFence });
}
export function proveOperationalUnsubscribeInspectInBatch(db, gateway, expectedRoot, anchor, input, assertFence, batchToken) {
  const request = capturePublicTokenLookup(input);
  const check = () => {
    requireSynchronousGuard(assertFence(), 'Unsubscribe inspection unavailable.');
    assertMainCheckpointV2GatewayDatabase(gateway, db);
    assertMainUnsubscribeInspectReadBatch(gateway, batchToken);
    if (db.isTransaction !== true) fail();
  };
  check();
  const schema = classifyRevisionIdentityBusinessCatalogueV2(db);
  if (schema === '0017') return undefined;
  if (schema === '0019') assertOperationalUnsubscribeReceiptFixtureGateway(gateway);
  else if (schema !== '0018') fail();
  const catalogue = describeMainCheckpointV2Gateway(gateway).indexCatalogHash;
  const receipt = captureMainCheckpointV2ReadRoots(gateway, { expectedGlobalRoot: expectedRoot });
  const roots = describeMainCheckpointV2ReadRoots(gateway, receipt);
  if (!Object.values(indexes).every(indexId => roots.indexes.filter(row => row.id === indexId).length === 1)) fail();
  const hash = createHash('sha256');
  const read = (name, values) => readRows(gateway, expectedRoot, roots, name, values, hash, check);
  const result = projectToken(read, anchor, request);
  if (describeMainCheckpointV2Gateway(gateway).indexCatalogHash !== catalogue ||
    describeMainCheckpointV2ReadRoots(gateway, receipt).globalRoot !== expectedRoot) fail();
  check();
  const proof = Object.freeze({});
  proofs.set(proof, { db, gateway, root: expectedRoot, schema, catalogue,
    anchor: anchorIdentity(anchor), request: JSON.stringify(request),
    transcript: hash.digest('hex'), result });
  return proof;
}
export function finishOperationalUnsubscribeInspect(proof, db, gateway, expectedRoot, anchor, request, assertFence) {
  const before = proofs.get(proof); if (!before) fail(); proofs.delete(proof);
  if (before.db !== db || before.gateway !== gateway || before.root !== expectedRoot ||
    before.anchor !== anchorIdentity(anchor) || before.request !== JSON.stringify(request)) fail();
  const fresh = proveOperationalUnsubscribeInspect(db, gateway, expectedRoot, anchor, request, assertFence);
  const after = proofs.get(fresh); if (fresh) proofs.delete(fresh);
  if (!after || before.schema !== after.schema || before.catalogue !== after.catalogue ||
    before.transcript !== after.transcript || before.result.found !== after.result.found) fail();
  return Object.freeze(after.result);
}
export function closeOperationalUnsubscribeInspect(proof) { if (proof) proofs.delete(proof); }
