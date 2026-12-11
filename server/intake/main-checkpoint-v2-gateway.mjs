// Internal adapter for the private executor. Host admission must select a V2
// anchor explicitly; importing this module does not admit a live generation.
import { canonicalRowV2, macV2 } from "./authenticated-row-multiset-v2.mjs";
import { closeMainCheckpointV2, deriveMainCheckpointV2Key, inspectMainCheckpointV2Catalogue, mainCheckpointV2Identity, mainCheckpointV2RootHash,
  rebuildMainCheckpointV2, rebuildInstalledMainCheckpointV2, scanMainCheckpointV2Table } from "./main-checkpoint-v2.mjs";
import { installMainChangeCaptureV2, openMainChangeCaptureV2 } from "./main-checkpoint-v2-change-capture.mjs";
import { installPersistentRowMultisetSchemaV2, openPersistentRowMultisetV2, initializePersistentRowMultisetV2,
  applyPersistentRowChangesV2, applyPersistentRowNetChangesV2, auditPersistentRowMultisetV2, verifyPersistentRowMultisetRowsV2, closePersistentRowMultisetV2 } from "./persistent-row-multiset-v2.mjs";
import { installOrderedIndexSchemaV2, applyOrderedIndexChangesV2, auditOrderedIndexV2, pageOrderedIndexV2, verifyOrderedIndexPageV2, encodeOrderedTextTupleV2, closeOrderedIndexV2 } from "./ordered-index-v2.mjs";
import { inspectScheduleIndexDefinitionsV2, buildScheduleIndexesV2, snapshotScheduleIndexesV2, openScheduleIndexV2, scheduleIndexEntryV2, decodeCanonicalRowV2, strictIndexTextV2, canonicalDueAtV2 } from "./schedule-index-catalogue-v2.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";
import { readSetPrefixV2 } from "./readset-index-catalogue-v2.mjs";
import { readScheduleMaterializationBatchV2, inspectScopedScheduleWriteSetV2, assertCompactScheduleWriteCompletedV2, takeStageBatchTransitionExpectationV2 } from "./schedule-materialization-v2.mjs";
import { resolveOperationalCompactWriteDecision, assertOperationalUnsubscribeReceiptFixtureGateway as assertBoundReceiptFixture } from "./operational-main-coordinator-context-engine.mjs";
import { inspectMainCheckpointV2IndexedHead } from "./freshness-journal-verifier.mjs";
import { randomUUID } from "node:crypto";
import {assertSchedulePublishSchemaV2} from './schedule-publish-schema-v2.mjs';
import {classifyRevisionIdentityBusinessCatalogueV2} from './stage-revision-identity-schema-v2.mjs';
import { assertStageBatchWriteSchemaV2 } from './stage-batch-write-schema-v2.mjs';
import { assertStageInitialSchemaV2 } from './stage-initial-schema-v2.mjs';
import { assertCompactWriteSchemaV2 } from "./compact-write-schema-v2.mjs";
import { assertCompactCapturedChangesV2 } from "./compact-revision-validation.mjs";
import { types } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import { proveOperationalQueueResultInBatch } from "./operational-queue-result-readset.mjs";
import { proveOperationalUnsubscribeInspectInBatch } from "./operational-unsubscribe-readset.mjs";

const states = new WeakMap(), hashPattern = /^[0-9a-f]{64}$/;
const readRootReceipts = new WeakMap();
const readBatches = new WeakMap();
const compactProofs=new WeakMap(),compactConclusions=new WeakMap();
const readRootTables = Object.freeze(["contacts", "suppressions", "intake_subscription_epochs", "intake_revision_purpose", "campaign_revisions", "campaign_approvals", "campaign_revision_members", "entities", "users", "tenants", "meta", "campaign_queue_quota", "campaign_queue_campaign_counts", "campaign_queue_intent_counts"]);
const fail = () => { throw new Error("Gateway do checkpoint V2 indisponível."); };
function fence(options, transaction = true) {
  requireSynchronousGuard(options.assertFence(), "Gateway do checkpoint V2 indisponível.");
  if (transaction && options.db.isTransaction !== true) fail();
}
function tableNamespace(options, name) {
  const key = deriveMainCheckpointV2Key(options.integrityKey, options);
  try { return macV2(key, "posta/main-v2/table-context", mainCheckpointV2Identity(options), name); }
  finally { key.fill(0); }
}
function openTree(options, name) {
  const key = deriveMainCheckpointV2Key(options.integrityKey, options);
  try { return openPersistentRowMultisetV2({ ...options, integrityKey: key, tree: name, namespace: tableNamespace(options, name), maxRowBytes: options.maxBytes }); }
  finally { key.fill(0); }
}
function snapshot(options) {
  fence(options);
  const catalogue = inspectMainCheckpointV2Catalogue(options);
  const rows = options.db.prepare("SELECT tree,namespace,hash,row_count,distinct_count FROM posta_main_v2_tree_roots ORDER BY CAST(tree AS BLOB)").all();
  if (rows.length !== catalogue.tables.length) fail();
  const tables = rows.map((row, index) => {
    if (row.tree !== catalogue.tables[index].name || row.namespace !== tableNamespace(options, row.tree) || !hashPattern.test(row.hash) ||
      ![row.row_count, row.distinct_count].every(value => Number.isSafeInteger(value) && value >= 0) || row.distinct_count > row.row_count) fail();
    return { name: row.tree, root: row.hash, count: row.row_count, distinct: row.distinct_count };
  });
  const rowCount = tables.reduce((sum, table) => sum + table.count, 0);
  if (!Number.isSafeInteger(rowCount) || rowCount > options.maxRows) fail();
  fence(options);
  const key = deriveMainCheckpointV2Key(options.integrityKey, options);
  try {
    const indexState = snapshotScheduleIndexesV2({ db: options.db, key, scope: mainCheckpointV2Identity(options), assertFence: options.assertFence, maxRows: options.maxRows, maxBytes: options.maxBytes });
    return { root: mainCheckpointV2RootHash(key, mainCheckpointV2Identity(options), catalogue.schema, tables, indexState), schema: catalogue.schema, tables, rowCount, indexState };
  }
  finally { key.fill(0); }
}
function stateFor(capability, transaction = true) {
  const state = states.get(capability); if (!state || state.closed || state.poisoned) fail();
  fence(state.options, transaction); return state;
}
function changeCounter(state) {
  const count = state.options.db.prepare("SELECT total_changes() AS count").get().count;
  if (!Number.isSafeInteger(count) || count < 0) fail(); return count;
}
function dataVersion(state) {
  const version = state.options.db.prepare("PRAGMA data_version").get().data_version;
  if (!Number.isSafeInteger(version) || version < 0) fail(); return version;
}
function checkReadBatch(state) {
  const batch = state.readBatch;
  fence(state.options);
  if (!batch?.active || changeCounter(state) !== batch.changes || dataVersion(state) !== batch.dataVersion) fail();
  batch.checks++; return batch;
}
function snapshotForRead(state) {
  return state.readBatch ? checkReadBatch(state).snapshot : snapshot(state.options);
}
export function assertMainCheckpointV2ReadBatch(capability, token) {
  const state = stateFor(capability), batch = readBatches.get(token);
  if (!batch || batch !== state.readBatch || !batch.active) fail();
  checkReadBatch(state); return true;
}
function scheduleRevisionIdentityProfile(state, capability) {
  const profile = classifyRevisionIdentityBusinessCatalogueV2(state.options.db);
  if (profile === '0019') assertBoundReceiptFixture(capability);
  else if (state.options.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='campaign_revision_receipts'").get()) fail();
  return profile;
}

export function readMainScheduleRevisionIdentityProfile(capability, token) {
  assertMainCheckpointV2ReadBatch(capability, token);
  const batch = readBatches.get(token);
  if (batch.kind !== 'schedule-materialization') fail();
  return batch.revisionIdentityProfile;
}
// Fixed synchronous dispatch, not a user-supplied callback or arbitrary SQL.
// The domain gets a revocable read token; the DB is never returned or exposed
// through this entrypoint. A batch can run inside an otherwise writable scope
// only before that scope has made any domain writes.
export function withMainReadBatch(capability, receipt, input) {
  const state = stateFor(capability), evidence = readRootReceipts.get(receipt);
  const request = capturePlainData(input, ["kind", "args", "assertFence", "decision"]);
  if (state.readBatch || !evidence || evidence.capability !== capability || request?.kind !== "schedule-materialization" || (state.scope && changeCounter(state)!==state.scopeReadChanges)) fail();
  const current = snapshot(state.options);
  if (current.root !== evidence.root || current.schema !== state.schema) fail();
  const token = Object.freeze({ protocol: "POSTA_MAIN_READ_BATCH_V2" });
  const revisionIdentityProfile = scheduleRevisionIdentityProfile(state, capability);
  const batch = {kind: "schedule-materialization", revisionIdentityProfile, active: true, snapshot: current,
    changes: changeCounter(state), dataVersion: dataVersion(state), checks: 0};
  readBatches.set(token, batch); state.readBatch = batch;
  try {
    const result = readScheduleMaterializationBatchV2(state.options.db, request.args, { gateway: capability, receipt, batchToken: token, assertFence: request.assertFence, decision: request.decision });
    if (types.isPromise(result)) { try { Promise.prototype.then.call(result, undefined, () => {}); } catch {} fail(); }
    if (!result || typeof result !== "object" || "then" in result) fail();
    checkReadBatch(state);
    const after = snapshot(state.options);
    if (after.root !== current.root || after.schema !== current.schema || changeCounter(state) !== batch.changes || dataVersion(state) !== batch.dataVersion) fail();
    stateFor(capability); return result;
  } finally { batch.active = false; state.readBatch = null; }
}
// Queue chunks have a separate fixed synchronous dispatch. Its snapshot lives
// only inside this call: no batch or reusable reader crosses an await.
// Each row/index proof and fence remains active; both boundaries rebuild roots.
export function withMainQueueResultReadBatch(capability, input) {
  const state = stateFor(capability);
  const request = capturePlainData(input, ["expectedRoot", "anchor", "request", "now", "assertFence"]);
  if (state.readBatch || state.scope || state.compact) fail();
  const current = snapshot(state.options);
  if (current.root !== request.expectedRoot || current.schema !== state.schema) fail();
  const token = Object.freeze({ protocol: "POSTA_QUEUE_RESULT_READ_BATCH_V1" });
  const batch = { kind: "queue-result", active: true, snapshot: current, changes: changeCounter(state), dataVersion: dataVersion(state), checks: 0 };
  readBatches.set(token, batch); state.readBatch = batch;
  try {
    const result = proveOperationalQueueResultInBatch(state.options.db, capability, request.expectedRoot, request.anchor, request.request, request.now, request.assertFence, token);
    if (types.isPromise(result)) { try { Promise.prototype.then.call(result, undefined, () => {}); } catch {} fail(); }
    // undefined is exclusively the fixed handler's known historical catalogue
    // fallback. Failed/missing proofs throw; they never select that fallback.
    if (result !== undefined && (!result || typeof result !== "object" || "then" in result)) fail();
    checkReadBatch(state);
    const after = snapshot(state.options);
    if (after.root !== current.root || after.schema !== current.schema || changeCounter(state) !== batch.changes || dataVersion(state) !== batch.dataVersion) fail();
    stateFor(capability); return result;
  } finally { batch.active = false; state.readBatch = null; }
}
export function assertMainQueueResultReadBatch(capability, token) {
  const state = stateFor(capability), batch = readBatches.get(token);
  if (!batch || batch !== state.readBatch || batch.kind !== "queue-result" || !batch.active) fail();
  checkReadBatch(state); return true;
}
// The only 0019 brand is attached by the private fixture loader in D1.
export function assertMainQueueReceiptFixtureGateway(capability) {
  stateFor(capability);
  assertBoundReceiptFixture(capability);
}
export function assertMainQueueResultReceiptFixtureBatch(capability, token) {
  assertMainQueueResultReadBatch(capability, token);
  assertMainQueueReceiptFixtureGateway(capability);
}
// A public token is only a lookup key. This dispatcher supplies the original
// gateway and keeps one authenticated snapshot for the fixed synchronous read.
export function withMainUnsubscribeInspectReadBatch(capability, input) {
  const state = stateFor(capability);
  const request = capturePlainData(input, ["expectedRoot", "anchor", "request", "assertFence"]);
  if (state.readBatch || state.scope || state.compact) fail();
  const current = snapshot(state.options);
  if (current.root !== request.expectedRoot || current.schema !== state.schema) fail();
  const token = Object.freeze({ protocol: "POSTA_UNSUBSCRIBE_INSPECT_READ_BATCH_V1" });
  const batch = { kind: "unsubscribe-inspect", active: true, snapshot: current, changes: changeCounter(state), dataVersion: dataVersion(state), checks: 0 };
  readBatches.set(token, batch); state.readBatch = batch;
  try {
    const result = proveOperationalUnsubscribeInspectInBatch(state.options.db, capability, request.expectedRoot,
      request.anchor, request.request, request.assertFence, token);
    if (types.isPromise(result)) { try { Promise.prototype.then.call(result, undefined, () => {}); } catch {} fail(); }
    if (result !== undefined && (!result || typeof result !== "object" || "then" in result)) fail();
    checkReadBatch(state);
    const after = snapshot(state.options);
    if (after.root !== current.root || after.schema !== current.schema || changeCounter(state) !== batch.changes || dataVersion(state) !== batch.dataVersion) fail();
    stateFor(capability); return result;
  } finally { batch.active = false; state.readBatch = null; }
}
export function assertMainUnsubscribeInspectReadBatch(capability, token) {
  const state = stateFor(capability), batch = readBatches.get(token);
  if (!batch || batch !== state.readBatch || batch.kind !== "unsubscribe-inspect" || !batch.active) fail();
  checkReadBatch(state); return true;
}
export function assertMainCheckpointV2GatewayDatabase(capability, db) {
  const state = stateFor(capability); if (state.options.db !== db) fail(); return true;
}
function compactRecord(capability,proof,phase){
 const state=stateFor(capability),record=compactProofs.get(proof);
 if(!record || state.compact!==record || record.phase!==phase)fail();
 const selected=resolveOperationalCompactWriteDecision(record.context,record.decision,record.supervisorScope);
 if(!selected || selected.gateway!==capability || selected.decision!==record.domainDecision || selected.root!==record.head.snapshot || selected.operationId!==record.operationId || selected.step!==record.step)fail();
 return {state,record};
}
// Only an original context decision and live supervisor scope can request this
// fixed readset. No external callback, SQL or supplied proof body is accepted.
export function proveMainCompactWriteReadSet(capability,context,decision,supervisorScope,verifier){
 const state=stateFor(capability);
 if(state.compact || state.scope || state.readBatch)fail();
 const selected=resolveOperationalCompactWriteDecision(context,decision,supervisorScope);
 if(!selected || selected.gateway!==capability)fail();
 const head=inspectMainCheckpointV2IndexedHead(verifier,capability);
 if(head.snapshot!==selected.root)fail();
 const receiptFixture = scheduleRevisionIdentityProfile(state, capability) === '0019';
 if(!state.compactSchemaProven){assertCompactWriteSchemaV2(state.options.db);state.compactSchemaProven=true;}
 // For this marked fixture the exact 0019 business pin covers the same
 // DDL as 0018 plus the additive receipt table. Old DB-only pins stay fixed.
 if(!receiptFixture){
  if(selected.step==='batch'&&!state.batchSchemaProven){assertStageBatchWriteSchemaV2(state.options.db);state.batchSchemaProven=true;}
  if(selected.step==='initial'&&!state.initialSchemaProven){assertStageInitialSchemaV2(state.options.db);state.initialSchemaProven=true;}
  if(selected.step==='publish'&&!state.publishSchemaProven){assertSchedulePublishSchemaV2(state.options.db);state.publishSchemaProven=true;}
 }
 const marker=`posta_compact_${randomUUID().replaceAll('-','')}`;
 state.options.db.exec(`SAVEPOINT ${marker}`);
 const proof=Object.freeze({}),record={context,decision,supervisorScope,domainDecision:selected.decision,operationId:selected.operationId,step:selected.step,head,marker,phase:'reading'};
 state.compact=record;compactProofs.set(proof,record);
 try {
  const receipt=captureMainCheckpointV2ReadRoots(capability,{expectedGlobalRoot:head.snapshot});
  const readset=inspectScopedScheduleWriteSetV2(state.options.db,selected.decision,{gateway:capability,receipt,assertFence:()=>{compactRecord(capability,proof,'reading');return true;}});
  if(readset.step!==record.step)fail();record.expected=readset.changes;record.changes=changeCounter(state);record.phase='proved';
  return Object.freeze({proof,head});
 }catch(error){record.phase='revoked';state.compact=null;throw error;}
}
function checkCompactRead(capability,proof){
 const {state,record}=compactRecord(capability,proof,'proved');
 if(changeCounter(state)!==record.changes || computeMainCheckpointV2Gateway(capability).commitment!==record.head.snapshot)fail();
 return {state,record};
}
export function consumeMainCompactReadProof(capability,proof){
 const {state,record}=checkCompactRead(capability,proof);
 state.options.db.exec(`RELEASE SAVEPOINT ${record.marker}`);
 record.phase='consumed';state.compact=null;
}
export function beginMainCompactMutation(capability,proof){
 const {record}=checkCompactRead(capability,proof);
 beginMutation(capability,record.head.snapshot);record.phase='writing';
}
export function finishMainCompactMutation(capability,proof){
 const {record}=compactRecord(capability,proof,'writing');
 assertCompactScheduleWriteCompletedV2(record.domainDecision,capability,record.step);
 const result=finishMutation(capability,record),conclusion=Object.freeze({});
 record.phase='finished';record.nextRoot=result.commitment;compactConclusions.set(conclusion,record);
 return conclusion;
}
export function consumeMainCompactConclusion(capability,proof,conclusion){
 const {state,record}=compactRecord(capability,proof,'finished');
 if(compactConclusions.get(conclusion)!==record || computeMainCheckpointV2Gateway(capability).commitment!==record.nextRoot)fail();
 state.options.db.exec(`RELEASE SAVEPOINT ${record.marker}`);
 record.phase='consumed';state.compact=null;compactConclusions.delete(conclusion);
 return record.nextRoot;
}
// Additional transition assertion for both the full and original scoped batch.
// This never issues a read proof or substitutes for the required admission.
export function armMainStageBatchTransition(capability,decision){
 const state=stateFor(capability);
 if(!state.scope||state.readBatch||state.batchExpected)fail();
 if(state.compact&&(state.compact.phase!=='writing'||state.compact.domainDecision!==decision||state.compact.step!=='batch'))fail();
 state.batchExpected=takeStageBatchTransitionExpectationV2(decision,capability);
}
export function prepareMainCheckpointV2Migration({ source, target, expectedSourceCommitment }) {
  if (!hashPattern.test(expectedSourceCommitment) || source.db !== target.db ||
    source.generationId === target.generationId) fail();
  fence(source); fence(target);
  const prior = rebuildMainCheckpointV2(source); let capture;
  const trees = [];
  try {
    if (prior.v1Commitment !== expectedSourceCommitment) fail();
    // The caller owns a contained COPY and its transaction. DDL/data/journal
    // publication remain uncommitted until the externally anchored transition.
    installPersistentRowMultisetSchemaV2(target); installOrderedIndexSchemaV2(target); capture = installMainChangeCaptureV2(target);
    const catalogue = inspectMainCheckpointV2Catalogue(target);
    for (const table of catalogue.tables) {
      const tree = openTree(target, table.name); trees.push(tree);
      let root = initializePersistentRowMultisetV2(tree);
      for (const row of scanMainCheckpointV2Table(target.db, table)) root = applyPersistentRowChangesV2(tree, root, [{ kind: "insert", row }]);
      auditPersistentRowMultisetV2(tree, root);
    }
    const indexKey = deriveMainCheckpointV2Key(target.integrityKey, target);
    try { buildScheduleIndexesV2({ sourceDb: target.db, storeDb: target.db, key: indexKey, scope: mainCheckpointV2Identity(target), assertFence: target.assertFence, maxRows: target.maxRows, maxBytes: target.maxBytes }); }
    finally { indexKey.fill(0); }
    const rebuilt = rebuildInstalledMainCheckpointV2(target);
    try {
      const persisted = snapshot(target);
      if (persisted.root !== rebuilt.root) fail();
      const migrationKey = deriveMainCheckpointV2Key(target.integrityKey, target, "migration");
      let lineage;
      try { lineage = macV2(migrationKey, "posta/main-checkpoint/v2/migration", mainCheckpointV2Identity(source),
        mainCheckpointV2Identity(target), expectedSourceCommitment, rebuilt.root, rebuilt.schema); }
      finally { migrationKey.fill(0); }
      fence(target);
      return Object.freeze({ version: 2, sourceVersion: 1, sourceCommitment: expectedSourceCommitment, root: rebuilt.root, schema: rebuilt.schema, indexCatalogHash: persisted.indexState.catalogHash, lineage,
        migrationLinkComplete: false, activationPermitted: false });
    } finally { closeMainCheckpointV2(rebuilt); }
  } finally {
    capture?.close(); closeMainCheckpointV2(prior); for (const tree of trees) closePersistentRowMultisetV2(tree);
  }
}
export function openMainCheckpointV2Gateway({ expectedRoot, ...options }) {
  if (!hashPattern.test(expectedRoot)) fail();
  fence(options);
  const key = Buffer.from(options.integrityKey), owned = { ...options, integrityKey: key }, trees = new Map(), indexes = new Map();
  let capture, rebuilt;
  try {
    capture = openMainChangeCaptureV2(owned);
    if (owned.db.prepare("SELECT 1 FROM posta_main_v2_changes LIMIT 1").get()) fail();
    rebuilt = rebuildInstalledMainCheckpointV2(owned);
    const persisted = snapshot(owned);
    if (rebuilt.root !== expectedRoot || persisted.root !== expectedRoot) fail();
    for (const table of persisted.tables) {
      const tree = openTree(owned, table.name); trees.set(table.name, tree);
      auditPersistentRowMultisetV2(tree, { hash: table.root, count: table.count, distinct: table.distinct });
    }
    const indexKey = deriveMainCheckpointV2Key(key, owned);
    try {
      for (const definition of inspectScheduleIndexDefinitionsV2(owned.db)) {
        const index = openScheduleIndexV2({ db: owned.db, key: indexKey, scope: mainCheckpointV2Identity(owned), definition, catalogHash: persisted.indexState.catalogHash,
          assertFence: owned.assertFence, maxRows: owned.maxRows, maxBytes: owned.maxBytes });
        indexes.set(definition.id, { index, definition });
        auditOrderedIndexV2(index, persisted.indexState.indexes.find(row => row.id === definition.id));
      }
    } finally { indexKey.fill(0); }
    const capability = Object.freeze({ version: 2, protocol: "POSTA_MAIN_CHECKPOINT_V2_GATEWAY" });
    states.set(capability, { options: owned, trees, indexes, capture, schema: persisted.schema, closed: false, poisoned: false, scope: null });
    return capability;
  } catch (error) { key.fill(0); capture?.close(); for (const tree of trees.values()) closePersistentRowMultisetV2(tree); for (const { index } of indexes.values()) closeOrderedIndexV2(index); throw error; }
  finally { closeMainCheckpointV2(rebuilt); }
}
export function assertMainCheckpointV2Gateway(capability, options) {
  const state = stateFor(capability, false);
  if (state.options.db !== options.db || !mainCheckpointV2Identity(state.options).equals(mainCheckpointV2Identity(options)) ||
    !Buffer.from(state.options.integrityKey).equals(Buffer.from(options.integrityKey))) fail();
  return true;
}
export function computeMainCheckpointV2Gateway(capability) {
  const state = stateFor(capability), result = snapshot(state.options);
  if (result.schema !== state.schema) fail();
  return Object.freeze({ version: 2, protocol: "POSTA_MAIN_CHECKPOINT_V2", commitment: result.root, clean: false });
}
export function describeMainCheckpointV2Gateway(capability) {
  const state = stateFor(capability), current = snapshot(state.options);
  if (current.schema !== state.schema) fail();
  return Object.freeze({ schemaHash: current.schema, indexCatalogHash: current.indexState.catalogHash });
}
// Only an original receipt can bridge an authenticated head to domain roots.
// Serializable values are baseline data, never a replacement for this receipt.
export function captureMainCheckpointV2ReadRoots(capability, { expectedGlobalRoot }) {
  const state = stateFor(capability), current = snapshotForRead(state);
  if (current.root !== expectedGlobalRoot || current.schema !== state.schema) fail();
  const receipt = Object.freeze({ protocol: "POSTA_MAIN_READ_ROOTS_V2" });
  readRootReceipts.set(receipt, { capability, root: current.root, tables: Object.freeze(current.tables.filter(table => readRootTables.includes(table.name)).map(table => Object.freeze({ ...table }))),
    indexes: Object.freeze(current.indexState.indexes.map(index => Object.freeze({ ...index }))) });
  return receipt;
}
export function describeMainCheckpointV2ReadRoots(capability, receipt) {
  const state = stateFor(capability), data = readRootReceipts.get(receipt), current = snapshotForRead(state);
  if (!data || data.capability !== capability || data.root !== current.root || current.schema !== state.schema) fail();
  return Object.freeze({ globalRoot: data.root, tables: data.tables, indexes: data.indexes });
}
// Existing business readers have not yet been ported to authenticated indexes.
// Until their complete read-set proofs exist, preserve full physical validation
// under exclusion rather than treating a persisted root as a read proof (AC9
// remains pending). Writers still use incremental persisted path updates.
export function verifyMainCheckpointV2GatewayReadSet(capability) {
  const state = stateFor(capability), current = computeMainCheckpointV2Gateway(capability);
  const rebuilt = rebuildInstalledMainCheckpointV2(state.options);
  try {
    if (rebuilt.root !== current.commitment) fail();
    stateFor(capability); return current;
  } finally { closeMainCheckpointV2(rebuilt); }
}
export function beginMainCheckpointV2Mutation(capability, expectedRoot) {
 if(stateFor(capability).compact)fail();
 return beginMutation(capability,expectedRoot);
}
function beginMutation(capability,expectedRoot){
  const state = stateFor(capability);
  if (state.readBatch || state.scope || computeMainCheckpointV2Gateway(capability).commitment !== expectedRoot) fail();
  state.scope = state.capture.begin(); state.scopeRoot = expectedRoot; state.scopeReadChanges = changeCounter(state);
}
export function finishMainCheckpointV2Mutation(capability) {
 if(stateFor(capability).compact)fail();
 return finishMutation(capability);
}
function finishMutation(capability,compact) {
  const state = stateFor(capability); if (state.readBatch || !state.scope) fail();
  try {
    const before = snapshot(state.options);
    if (before.root !== state.scopeRoot) fail();
    const changes = state.capture.consume(state.scope); state.scope = null;
    if(compact)assertCompactCapturedChangesV2(changes,compact.expected);
    if(state.batchExpected){assertCompactCapturedChangesV2(changes,state.batchExpected);state.batchExpected=null;}
    const grouped = new Map();
    for (const change of changes) {
      if (!state.trees.has(change.table)) fail();
      if (!grouped.has(change.table)) grouped.set(change.table, []);
      grouped.get(change.table).push(change);
    }
    const updated = new Map();
    for (const [table, delta] of grouped) {
      const prior = before.tables.find(row => row.name === table);
      updated.set(table, applyPersistentRowNetChangesV2(state.trees.get(table), { hash: prior.root, count: prior.count, distinct: prior.distinct }, delta));
    }
    const indexKey = deriveMainCheckpointV2Key(state.options.integrityKey, state.options);
    try {
      for (const [id, { index, definition }] of state.indexes) {
        const delta = grouped.get(definition.table); if (!delta) continue;
        let indexDelta = delta;
        if (definition.distinctRows) {
          const groupedRows = new Map();
          for (const change of delta) { const id = Buffer.from(change.row).toString("hex"), item = groupedRows.get(id) || { row: change.row, net: 0 }; item.net += change.kind === "insert" ? 1 : -1; groupedRows.set(id, item); }
          // The primary kernel already authenticated and validated every
          // intermediate image in sequence. Equal initial/final multiplicity
          // cannot change a distinct-row index, including zero crossings.
          const rows = [...groupedRows.values()].filter(item => item.net !== 0); indexDelta = [];
          for (let offset = 0; offset < rows.length; offset += 256) {
            const batch = rows.slice(offset, offset + 256), proofs = verifyPersistentRowMultisetRowsV2(state.trees.get(definition.table), updated.get(definition.table), batch.map(item => item.row));
            for (let i = 0; i < batch.length; i++) {
              const current = proofs[i].count, prior = current - batch[i].net;
              if (!Number.isSafeInteger(prior) || prior < 0) fail();
              if (prior === 0 && current > 0) indexDelta.push({ kind: "insert", row: batch[i].row });
              else if (prior > 0 && current === 0) indexDelta.push({ kind: "delete", row: batch[i].row });
            }
          }
        }
        if (indexDelta.length) applyOrderedIndexChangesV2(index, before.indexState.indexes.find(row => row.id === id), indexDelta.map(change => scheduleIndexEntryV2({ key: indexKey, scope: mainCheckpointV2Identity(state.options), definition, row: change.row, kind: change.kind })));
      }
    } finally { indexKey.fill(0); }
    return computeMainCheckpointV2Gateway(capability);
  } catch (error) { state.poisoned = true; throw error; }
}
export function abortMainCheckpointV2Mutation(capability) {
  const state = states.get(capability); if (!state || state.closed) return;
  if(state.compact){state.compact.phase='revoked';state.compact=null;}
  state.batchExpected=null;
  if (state.readBatch) fail();
  if (state.scope) { state.capture.abort(state.scope); state.scope = null; }
  state.poisoned = true;
}
function pageScheduleIndex(capability, indexId, expectedGlobalRoot, query) {
  const state = stateFor(capability), current = snapshotForRead(state), selected = state.indexes.get(indexId);
  if (!selected || typeof expectedGlobalRoot !== "string" || current.root !== expectedGlobalRoot || current.schema !== state.schema) fail();
  const expected = current.indexState.indexes.find(row => row.id === indexId), key = deriveMainCheckpointV2Key(state.options.integrityKey, state.options);
  try {
    const { index, definition } = selected, page = pageOrderedIndexV2(index, expected, query);
    const namespace = macV2(key, "posta/main-v2/schedule-index-context", mainCheckpointV2Identity(state.options), current.indexState.catalogHash, indexId);
    if (!verifyOrderedIndexPageV2({ integrityKey: key, namespace, indexId, expected, query, page, maxEntries: Math.max(1, state.options.maxRows), maxRowBytes: state.options.maxBytes })) fail();
    const columns = definition.columns, projection = columns.flatMap((column, i) => [`typeof("${column.name}") t${i}`, `CAST("${column.name}" AS BLOB) v${i}`]).join(",");
    const lookup = state.options.db.prepare(`SELECT ${projection} FROM main."${definition.table}" WHERE ${definition.fields.map(name => `"${name}"=? COLLATE BINARY`).join(" AND ")}`);
    const primary = current.tables.find(table => table.name === definition.table), rows = [];
    const primaryProofs = verifyPersistentRowMultisetRowsV2(state.trees.get(definition.table), { hash: primary.root, count: primary.count, distinct: primary.distinct }, page.entries.map(item => Buffer.from(item.row, "hex")));
    for (const [position, item] of page.entries.entries()) {
      fence(state.options);
      const row = Buffer.from(item.row, "hex"), cells = decodeCanonicalRowV2(row), entry = scheduleIndexEntryV2({ key, scope: mainCheckpointV2Identity(state.options), definition, row });
      if (entry.key !== item.key || entry.primaryKey !== item.primaryKey || primaryProofs[position].count !== 1) fail();
      const physical = lookup.all(...definition.positions.map(position => strictIndexTextV2(cells[position])));
      if (physical.length !== 1 || !canonicalRowV2(columns.map((_, i) => ({ type: physical[0][`t${i}`], value: physical[0][`v${i}`] }))).equals(row)) fail();
      // Both indexed application tables use TEXT fields. Do not let SQLite's
      // JS text conversion truncate embedded NUL or replace invalid UTF-8.
      rows.push(Object.freeze(Object.fromEntries(columns.map((column, i) => [column.name, strictIndexTextV2(cells[i])]))));
    }
    fence(state.options);
    return Object.freeze({ rows: Object.freeze(rows), nextCursor: page.next, indexRoot: expected.root, globalRoot: current.root, complete: page.next === null });
  } finally { key.fill(0); }
}
export function pageMainCheckpointV2RevisionMembers(capability, { expectedGlobalRoot, tenant, revision, cursor, limit = 128 }) {
  if (typeof tenant !== "string" || typeof revision !== "string" || !tenant.isWellFormed() || !revision.isWellFormed()) fail();
  return pageScheduleIndex(capability, "revision_members_v1", expectedGlobalRoot, { prefix: encodeOrderedTextTupleV2([revision]), queryContext: JSON.stringify([tenant, revision]), cursor, limit });
}
// Fixed terminal-member proof: exact final row plus the complete empty suffix.
export function proveMainCheckpointV2RevisionTail(capability,{expectedGlobalRoot,tenant,revision,contact}){
 if([tenant,revision,contact].some(value=>typeof value!=='string'||!value.isWellFormed()))fail();
 const key=encodeOrderedTextTupleV2([revision,contact]),queryContext=JSON.stringify(['tail',tenant,revision,contact]);
 const exact=pageScheduleIndex(capability,'revision_members_v1',expectedGlobalRoot,{prefix:key,queryContext,limit:1});
 if(exact.rows.length!==1||!exact.complete||exact.rows[0].revision!==revision||exact.rows[0].contact!==contact)fail();
 const suffix=pageScheduleIndex(capability,'revision_members_v1',expectedGlobalRoot,{prefix:encodeOrderedTextTupleV2([revision]),afterExclusive:key,queryContext,limit:1});
 if(suffix.rows.length||!suffix.complete)fail();return true;
}
export function pageMainCheckpointV2DueIntents(capability, { expectedGlobalRoot, tenant, cutoff, cursor, limit = 128 }) {
  if (typeof tenant !== "string" || !tenant.isWellFormed()) fail(); canonicalDueAtV2(cutoff);
  const upper = Buffer.from(encodeOrderedTextTupleV2([tenant, cutoff]), "hex"); upper[upper.length - 1]++;
  return pageScheduleIndex(capability, "schedule_intents_v1", expectedGlobalRoot,
    { prefix: encodeOrderedTextTupleV2([tenant]), upperExclusive: upper.toString("hex"), queryContext: JSON.stringify([tenant, cutoff]), cursor, limit });
}
// Internal fixed-catalogue reader. Prefix cells are SQLite storage values, not
// caller SQL. Count/cardinality includes physically duplicated identical rows.
// Consumers must require complete=true for absence or uniqueness decisions.
export function pageMainCheckpointV2ReadSet(capability, { expectedGlobalRoot, indexId, cells, cursor, limit = 128 }) {
  const state = stateFor(capability), current = snapshotForRead(state), selected = state.indexes.get(indexId);
  if (!selected?.definition.distinctRows || current.root !== expectedGlobalRoot || current.schema !== state.schema) fail();
  const key = deriveMainCheckpointV2Key(state.options.integrityKey, state.options), scope = mainCheckpointV2Identity(state.options);
  try {
    const { definition, index } = selected, prefix = readSetPrefixV2({ key, scope, definition, cells, equality: true });
    const primary = current.tables.find(item => item.name === definition.table);
    const query = { prefix, queryContext: macV2(key, "posta/main-v2/read-query", scope, indexId, prefix, primary.root), cursor, limit };
    const expected = current.indexState.indexes.find(item => item.id === indexId), page = pageOrderedIndexV2(index, expected, query);
    const namespace = macV2(key, "posta/main-v2/schedule-index-context", scope, current.indexState.catalogHash, indexId);
    if (!verifyOrderedIndexPageV2({ integrityKey: key, namespace, indexId, expected, query, page, maxEntries: Math.max(1, state.options.maxRows), maxRowBytes: state.options.maxBytes })) fail();
    const proofs = verifyPersistentRowMultisetRowsV2(state.trees.get(definition.table), { hash: primary.root, count: primary.count, distinct: primary.distinct }, page.entries.map(item => Buffer.from(item.row, "hex")));
    const items = []; let cardinality = 0;
    for (let i = 0; i < page.entries.length; i++) {
      const item = page.entries[i], row = Buffer.from(item.row, "hex"), rowCells = decodeCanonicalRowV2(row);
      const entry = scheduleIndexEntryV2({ key, scope, definition, row });
      if (item.key !== entry.key || item.primaryKey !== entry.primaryKey || proofs[i].count < 1) fail();
      const params = [], clauses = definition.positions.map(position => {
        const cell = rowCells[position], column = `"${definition.columns[position].name}"`;
        if (cell.type === "null") return `${column} IS NULL`;
        params.push(cell.type === "integer" ? BigInt(Buffer.from(cell.value).toString("ascii")) : Buffer.from(cell.value));
        return `${column} IS ${cell.type === "text" ? "CAST(? AS TEXT)" : "?"} COLLATE BINARY`;
      });
      const projection = definition.columns.flatMap((column, n) => [`typeof("${column.name}") t${n}`, `CAST("${column.name}" AS BLOB) v${n}`]).join(",");
      let matches = 0;
      for (const physical of state.options.db.prepare(`SELECT ${projection} FROM main."${definition.table}" WHERE ${clauses.join(" AND ")}`).iterate(...params)) {
        const bytes = canonicalRowV2(definition.columns.map((_, n) => ({ type: physical[`t${n}`], value: physical[`v${n}`] })));
        if (bytes.equals(row)) matches++;
      }
      if (matches !== proofs[i].count) fail();
      cardinality += matches; if (!Number.isSafeInteger(cardinality)) fail();
      items.push(Object.freeze({ cells: Object.freeze(rowCells.map((cell, n) => Object.freeze({ name: definition.columns[n].name, type: cell.type, value: cell.value === null ? null : Buffer.from(cell.value) }))), count: matches }));
    }
    fence(state.options);
    return Object.freeze({ items: Object.freeze(items), cardinality, complete: !cursor && page.next === null, rangeExhausted: page.next === null, nextCursor: page.next, indexRoot: expected.root, primaryRoot: primary.root, globalRoot: current.root });
  } finally { key.fill(0); }
}
export function closeMainCheckpointV2Gateway(capability) {
  const state = states.get(capability); if (!state || state.closed) return;
  if(state.compact){state.compact.phase='revoked';state.compact=null;}
  state.batchExpected=null;
  state.closed = true; state.capture.close(); for (const tree of state.trees.values()) closePersistentRowMultisetV2(tree); for (const { index } of state.indexes.values()) closeOrderedIndexV2(index); state.options.integrityKey.fill(0);
}
