// Story 1.1. Read-only comparison of two contained MAIN snapshots, strictly
// at the 0018 -> receipt-only 0019 cut. Never used to select a runtime.
import { createHash } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';
import { REVISION_IDENTITY_SCHEMA_PINS } from '../campaign-revision-identity-schema-compiled.mjs';
import {assertOwnerSessionSelection,bindOwnerSessionSnapshot,requireEmptyOwnerSessionGenesis} from './owner-session-snapshot.mjs';
import { verifyOwnerRevisionHistory, verifyOwnerSessionHistory } from './owner-revision-history.mjs';
import { captureOwnerRevisionSelection } from './owner-revision-selection.mjs';
import { assertClosedOwnerRevisionSelection } from './operational-owner-revision-scope.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from './journal-schema.mjs';
import { authenticateMainCheckpointV2JournalHead, closeFreshnessJournalVerifier,
  createMainCheckpointV2JournalHeadVerifier, createMainCheckpointV2JournalVerifier, inspectOwnerRevisionJournal, authenticateOwnerRevisionJournalHead } from './freshness-journal-verifier.mjs';
import { assertMainCheckpointV2AnchorBinding, canonicalMainCheckpointV2AnchorBytes,
  parseMainCheckpointAnchor } from './main-checkpoint-v2-anchor.mjs';
import { inspectMainCheckpointV2Catalogue, scanMainCheckpointV2Table } from './main-checkpoint-v2.mjs';
import { closeMainCheckpointV2Gateway, describeMainCheckpointV2Gateway,
  openMainCheckpointV2Gateway } from './main-checkpoint-v2-gateway.mjs';
import { checkpointBusinessCatalogueHashV2 } from './stage-revision-identity-schema-v2.mjs';
import { assertOperationalAuthorityHandoverClosed } from './operational-authority-handover-closed-contract.mjs';
import { verifyOperationalAuthorityGenerationGenesisV2 } from './operational-authority-generation-genesis-v2.mjs';
import { parseMainCheckpointFinalizationEvidence } from './main-checkpoint-migration-provenance.mjs';
import { inspectOperationalAuthorityHandoverFinalizationV2Observation } from './operational-authority-handover-finalization-v2.mjs';

export { captureOwnerRevisionSelection };

const message = 'Catálogo de revisão do titular indisponível.';
const fail = () => { throw new Error(message); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hash = value => sha(JSON.stringify(value));
const equal = (a, b, fields) => fields.every(field => a[field] === b[field]);
const headFields = ['position', 'version', 'commitment', 'snapshot'];
const identity = ['installationId', 'storeId', 'generationId', 'epochId', 'policyVersion'];
const fileFields = ['mainDev', 'mainIno'];
const ledgerSha256 = '0667553dc30f9e692633cbf99c1e5e41472f0ab71cadcda10c8b149a94437e4f';

function exact(input, fields) {
  const value = capturePlainData(input, fields);
  if (Object.keys(value).length !== fields.length) fail();
  return value;
}

// Reconstruct the offline plan from its compiled pins, never from a candidate
// report. The 0019 DDL itself is checked through the entire business hash.
function checkPlan(selection) {
  const plan = {
    protocol: 'POSTA_MAIN_RECEIPT_MIGRATION_PLAN_V1', version: 1,
    sourceSchemaVersion: '0018', targetSchemaVersion: selection.schemaVersion,
    sourceCheckpointVersion: 2, targetCheckpointVersion: selection.checkpointVersion,
    sourceBusinessCatalogue: REVISION_IDENTITY_SCHEMA_PINS.target,
    sourceLedgerSha256: ledgerSha256, targetBusinessCatalogue: selection.catalogueSha256,
    receiptSqlSha256: '38944383c4c34be48b0c619e4db8b1662d55ae22b4d115c72775c38d2079ab8c',
    journalLayoutSha256: hash(FRESHNESS_JOURNAL_SCHEMA),
  };
  if (hash(plan) !== selection.planSha256) fail();
}

// The business pin excludes the runner ledger. Pin its original SQL, autoindex
// and immutable metadata independently. The gateway checks the three V2
// capture triggers, which the ordinary migration runner must never accept.
function checkLedger(db) {
  const objects = db.prepare(`SELECT type,name,sql FROM main.sqlite_schema
    WHERE tbl_name='schema_migrations' OR name='schema_migrations' ORDER BY name`).all();
  const captures = ['insert', 'update', 'delete'].map(op => `posta_v2_capture_${op}_schema_migrations`);
  const ddl = objects.filter(row => row.type !== 'trigger' || !captures.includes(row.name));
  if (objects.length !== 5 || hash(ddl) !== '6803e4846009a027fdb514e8868067b224e6027f5ccbf76d3dbb5f4130e79586') fail();
  const fields = ['id', 'name', 'checksum', 'applied_at', 'description'];
  const projection = fields.map(key => `typeof(${key}) AS ${key}_type,CAST(${key} AS BLOB) AS ${key}`);
  const rows = db.prepare(`SELECT ${projection.join(',')},typeof(reversible) AS kind,reversible
    FROM main.schema_migrations NOT INDEXED ORDER BY CAST(id AS BLOB) LIMIT 19`).all();
  if (rows.length !== 18) fail();
  const decoder = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});
  const metadata = rows.map(row => {
    const [id, name, checksum, applied, description] = fields.map(key => {
      if (row[`${key}_type`] !== 'text' || row[key].includes(0)) fail();
      return decoder.decode(row[key]);
    });
    if (row.kind !== 'integer' || !Number.isFinite(Date.parse(applied))) fail();
    return [id, name, checksum, row.reversible, description];
  });
  if (hash(metadata.map(([id, , checksum]) => [id, checksum])) !== ledgerSha256 ||
      hash(metadata) !== 'e15df36bcd08b7bcc33dfb8759533cac39bac3b0b55756f5db18a0a642d62dfc') fail();
}

function captureSnapshot(input, assertFence, profile) {
  const data = exact(input, ['db', 'anchorBytes', 'integrityKey', ...fileFields]);
  const {db, anchorBytes, integrityKey} = data;
  if (!Buffer.isBuffer(anchorBytes) || db.isTransaction !== false ||
      db.prepare('PRAGMA query_only').get().query_only !== 1) fail();
  const anchor = profile ? bindOwnerSessionSnapshot(profile,anchorBytes,data) : parseMainCheckpointAnchor(anchorBytes);
  if (!equal(anchor, data, fileFields) || anchor.mainIno === '0') fail();
  if (!profile) {
    if (!canonicalMainCheckpointV2AnchorBytes(anchor).equals(anchorBytes)) fail();
    assertMainCheckpointV2AnchorBinding(anchor, data);
  }
  const config = Object.fromEntries([...identity, 'genesis', 'maxRows', 'maxBytes', 'maxJournalEntries']
    .map(key => [key, anchor[key]]));
  return {anchor, digest:sha(anchorBytes), config:{...config, db, integrityKey, assertFence,
    resourceKind:'main', orderedSpool:false}};
}

function bindOrigin(selection, source, target, verifiedHandover, finalizationBytes, profile) {
  const old = source.anchor, next = target.anchor;
  const handover = assertOperationalAuthorityHandoverClosed(verifiedHandover);
  const p = handover.payload;
  if (profile && [old.integrityKeySha256,old.authFingerprintKeySha256].some(
    digest => digest === next.issueKeySha256 || digest === next.lookupKeySha256)) fail();
  if (next.protocol !== (profile ? 'POSTA_INTAKE_MAIN_ANCHOR_V5' : 'POSTA_INTAKE_MAIN_ANCHOR_V4') || selection.anchorSha256 !== target.digest ||
      !equal(selection, next, [...identity, 'tenantId', ...fileFields]) ||
      !equal(old, next, ['installationId', 'tenantId', 'storeId', 'ownerEmail']) ||
      equal(old, next, fileFields) || old.integrityKeySha256 === next.integrityKeySha256 ||
      old.generationId === next.generationId || old.epochId === next.epochId ||
      handover.digest !== selection.originSha256 || !equal(p, next, ['installationId', 'storeId']) ||
      p.oldGenerationId !== old.generationId || p.oldEpochId !== old.epochId ||
      p.newGenerationId !== next.generationId || p.newEpochId !== next.epochId ||
      !equal(p.newGenesis, next.genesis, headFields)) fail();
  verifyOperationalAuthorityGenerationGenesisV2(p, target.config.integrityKey);
  const observation = parseMainCheckpointFinalizationEvidence(finalizationBytes);
  if (observation.handoverSha256 !== handover.digest ||
      inspectOperationalAuthorityHandoverFinalizationV2Observation(handover, observation.response).finalized !== true) fail();
  return p;
}

function auditGateway(config, anchor, head) {
  const {db} = config;
  const gateway = openMainCheckpointV2Gateway({...config, expectedRoot:head.snapshot});
  try {
    if (!equal(describeMainCheckpointV2Gateway(gateway), anchor.checkpoint, ['schemaHash', 'indexCatalogHash']) ||
        db.prepare('PRAGMA main.foreign_key_check').get()) fail();
    checkLedger(db);
    return gateway;
  } catch (error) {
    closeMainCheckpointV2Gateway(gateway);
    throw error;
  }
}

function withSnapshot({anchor, config}, expectedHead, businessHash, inspect) {
  const {db, assertFence} = config;
  const verifier = createMainCheckpointV2JournalHeadVerifier(config);
  let gateway, started = false;
  try {
    db.exec('BEGIN');
    started = true;
    const head = authenticateMainCheckpointV2JournalHead(verifier);
    if (!equal(head, expectedHead, headFields) || head.journalVerified !== true ||
        checkpointBusinessCatalogueHashV2(db) !== businessHash) fail();
    gateway = auditGateway(config, anchor, head);
    inspect(inspectMainCheckpointV2Catalogue(config).tables, head);
    assertFence();
    if (!equal(authenticateMainCheckpointV2JournalHead(verifier), expectedHead, headFields)) fail();
  } finally {
    try {
      if (gateway) closeMainCheckpointV2Gateway(gateway);
      closeFreshnessJournalVerifier(verifier);
    } finally {
      if (started && db.isTransaction) db.exec('ROLLBACK');
    }
  }
}

function checkRows(source, before, target, tables) {
  // Compare typed rows, preserving duplicates without assuming rowid order.
  const rows = (config, table) => Array.from(scanMainCheckpointV2Table(config.db, table), row => {
    config.assertFence();
    return sha(row);
  }).sort();
  for (const table of before) {
    const copy = tables.get(table.name);
    if (!copy || JSON.stringify(copy.columns) !== JSON.stringify(table.columns)) fail();
    const left = rows(source, table), right = rows(target, copy);
    if (left.length !== right.length || left.some((value, i) => value !== right[i])) fail();
  }
}

function checkPreservation(source, before, target, after, selection) {
  const tables = new Map(after.map(table => [table.name, table]));
  if (tables.size !== before.length + 1 || !tables.has('campaign_revision_receipts') ||
      target.db.prepare('SELECT 1 FROM main.campaign_revision_receipts LIMIT 1').get() ||
      target.db.prepare('SELECT 1 FROM main.campaign_schedule_stage_scope UNION ALL SELECT 1 FROM main.campaign_schedule_publish_scope LIMIT 1').get()) fail();
  checkRows(source, before, target, tables);
  const bound = target.db.prepare(`SELECT 1 FROM main.users u JOIN main.tenants t ON t.id=u.tenant
    JOIN main.entities e ON e.tenant=t.id WHERE t.demo=0 AND t.id=? AND u.id=?
    AND typeof(u.email)='text' AND CAST(lower(u.email) AS BLOB)=CAST(? AS BLOB) AND e.kind='campaigns' AND e.id=?`);
  if (!bound.get(selection.tenantId, selection.actor, selection.ownerEmail, selection.campaign)) fail();
}

// Caller owns both idle query-only connections, independently pinned anchor
// bytes, device/inode observations, keys, signer trust and continuous exclusion.
// originSha256 is the signed handover digest. This verifies historical evidence
// and the two actual checkpoints only. It does not authenticate FD6, validate
// host paths, qualify the source lineage, verify live authority, reopen a used
// generation, authorize a session or grant a capability.
export function verifyOwnerRevisionCatalogue(input) {
  return verifyCatalogue(input);
}

// Recovery has a dedicated FD6 scope. Ordinary live observations would
// require a confirmed head and would invalidate the recovery grant.
export function verifyOwnerSessionRecoveryCatalogue(input,profile) {
  if (!profile) fail();
  return verifyCatalogue(input,profile);
}

function verifyCatalogue(input,profile) {
  try {
    const data = exact(input, ['selection', 'source', 'target', 'verifiedHandover', 'finalizationBytes', 'assertFence']);
    const selection = captureOwnerRevisionSelection(data.selection);
    checkPlan(selection);
    const fence = () => { requireSynchronousGuard(data.assertFence(), message, false); return true; };
    fence();
    const source = captureSnapshot(data.source, fence), target = captureSnapshot(data.target, fence, profile);
    if (source.config.db === target.config.db) fail();
    const p = bindOrigin(selection, source, target, data.verifiedHandover, data.finalizationBytes, profile);
    withSnapshot(source, p.oldHead, REVISION_IDENTITY_SCHEMA_PINS.target, before => {
      withSnapshot(target, p.newGenesis, selection.catalogueSha256, (after, head) => {
        if (head.count !== 0) fail();
        if (profile) {
          requireEmptyOwnerSessionGenesis(source.config.db,profile);
          requireEmptyOwnerSessionGenesis(target.config.db,profile);
        }
        checkPreservation(source.config, before, target.config, after, {...selection, ownerEmail:target.anchor.ownerEmail});
      });
    });
    fence();
    return Object.freeze({catalogueVerified:true, genesisOnly:true, authorityCurrent:false,
      grant:false, admission:false, ack:false, send:false});
  } catch { fail(); }
}

// Require both the live FD6 negotiation and the caller's independent fence.
// Capture once so the selection audited by SQLite is the one checked on FD6.
export function verifyClosedOwnerRevisionCatalogue(session, input, profile) {
  const data = exact(input, ['selection', 'source', 'target', 'verifiedHandover', 'finalizationBytes', 'assertFence']);
  const selection = captureOwnerRevisionSelection(data.selection);
  const check = () => assertClosedOwnerRevisionSelection(session, selection);
  check();
  return verifyCatalogue({...data, selection, assertFence() {
    const result = data.assertFence();
    requireSynchronousGuard(result, message, false);
    check();
    return true;
  }},profile);
}

// Internal second stage after the sealed pair audit. The V4 anchor belongs to
// the archive. The separate active inode must be bound by the live FD6 pin.
export async function inspectOwnerRevisionHead(target, db, session, liveSelection, authKey, assertFence, replayAll = false, profile) {
  const selection = liveSelection.archive;
  if (profile) assertOwnerSessionSelection(profile,liveSelection);
  const sealed = captureSnapshot(target, assertFence, profile);
  const {anchor} = sealed;
  const config = {...sealed.config, db};
  const bootstrap = createMainCheckpointV2JournalHeadVerifier(config);
  let gateway, verifier;
  try {
    db.exec('BEGIN');
    const head = authenticateOwnerRevisionJournalHead(bootstrap,session,liveSelection);
    if (head.journalVerified !== true || checkpointBusinessCatalogueHashV2(db) !== selection.catalogueSha256 ||
        (profile ? authKey !== undefined : sha(authKey) !== anchor.authFingerprintKeySha256)) fail();
    gateway = auditGateway(config, anchor, head);
    const authTables = new Set(['sessions','login_operations','logout_operations','logout_operation_keys']);
    const tables = inspectMainCheckpointV2Catalogue(config).tables;
    target.db.exec('BEGIN');
    try {
      const before = inspectMainCheckpointV2Catalogue(sealed.config).tables;
      if (tables.length !== before.length) fail();
      if (profile) {
        verifyOwnerSessionHistory(target.db,config,session,liveSelection,profile);
      } else if (replayAll || db.prepare("SELECT 1 FROM main.posta_freshness_log WHERE operation_type NOT IN ('auth-session','cancel-auth-session') LIMIT 1").get()) {
        verifyOwnerRevisionHistory(target.db,config,anchor,session,liveSelection,authKey);
      } else {
        checkRows(sealed.config, before.filter(table => !authTables.has(table.name)), config,
          new Map(tables.map(table => [table.name, table])));
      }
    } finally { target.db.exec('ROLLBACK'); }
    if (db.prepare(`SELECT 1 FROM logout_operations o LEFT JOIN logout_operation_keys k ON k.operation_id=o.operation_id
        WHERE k.key_id IS NULL OR k.key_id!=? OR k.state!='confirmed'
        UNION ALL SELECT 1 FROM logout_operation_keys k LEFT JOIN logout_operations o ON o.operation_id=k.operation_id
        WHERE o.operation_id IS NULL LIMIT 1`).get(profile ? anchor.lookupKeyId : anchor.authFingerprintKeyId)) fail();
    db.exec('ROLLBACK');
    verifier = createMainCheckpointV2JournalVerifier(config, gateway);
    db.exec('BEGIN');
    const full = await inspectOwnerRevisionJournal(verifier,session,liveSelection);
    assertFence();
    if (!equal(head, full, headFields) || full.journalVerified !== true || full.snapshotVerified !== true) fail();
    return full;
  } finally {
    try {
      if (verifier) closeFreshnessJournalVerifier(verifier);
      if (gateway) closeMainCheckpointV2Gateway(gateway);
      closeFreshnessJournalVerifier(bootstrap);
    } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
  }
}
