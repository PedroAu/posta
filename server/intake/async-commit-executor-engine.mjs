import {ownerTestKinds,ownerTestStatements} from './operational-owner-test.mjs';
import {campaignRevisionFixtureStatements} from './operational-campaign-revision-domain.mjs';
import {campaignRevisionFixtureKind, campaignRevisionFixtureEnabled} from './operational-campaign-revision-fixture.mjs';
import {operationalQueueStatements} from './operational-queue-controls.mjs';
import {operationalAuthStatements} from './operational-auth-domain.mjs';
import { scheduleStagingStatements } from "./operational-schedule-staging-statements.mjs";
import { scheduleOperationStatements } from "./operational-schedule-statements.mjs";
import { createMainCheckpointV2JournalVerifier } from "./freshness-journal-verifier.mjs";
import { beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation, abortMainCheckpointV2Mutation,proveMainCompactWriteReadSet,consumeMainCompactReadProof,beginMainCompactMutation,finishMainCompactMutation,consumeMainCompactConclusion } from "./main-checkpoint-v2-gateway.mjs";
import {SCHEDULE_PUBLISH_WRITE_SQL} from './schedule-publish-write-v2.mjs';
import {STAGE_BATCH_WRITE_SQL} from './stage-batch-write-v2.mjs';
import {STAGE_INITIAL_WRITE_SQL} from './stage-initial-write-v2.mjs';
import {COMPACT_REVISION_WRITE_SQL} from './compact-revision-validation.mjs';
import {SCHEDULE_CERTIFICATE_SQL} from './schedule-certificate-delta-v2.mjs';
// Candidate internal executor for ADR-018. This module does not establish an
// authority or an irrevocable host fence and must not be used to grant ACK,
// clean, cutover or permission to send. The caller must own a private SQLite
// connection, trusted authority and continuous exclusion across every await.
import { assertOperationalMainExecutorMaterial, applyOperationalConsentDecision, resolveOperationalCompactWriteDecision, assertOperationalCampaignRevisionFixtureHead, assertOperationalCampaignRevisionFixtureRecovery } from "./operational-main-coordinator-context-engine.mjs";
import { assertOperationalSupervisorScope } from "./operational-supervisor-scope.mjs";
import { SESSION_USER_SQL } from "../session-identity.mjs";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { requireSynchronousGuard } from "./guard-result.mjs";
import { SUPPRESSION_LOOKUP_SQL } from "../migrations/0009-suppression-lookup.mjs";
import { CONSENT_SUPPRESSION_GUARD_SQL } from "../migrations/0010-consent-suppression-guard.mjs";
import { generationHandoverGenesisCommitment, matchesGenerationHandoverNewHead, matchesGenerationHandoverOldHead, verifyGenerationHandoverSnapshots } from './generation-handover.mjs';
import { closeFreshnessJournalVerifier, createFreshnessJournalVerifier, deriveFreshnessJournalEntryCommitment, deriveFreshnessJournalSnapshot, inspectFreshnessJournal } from './freshness-journal-verifier.mjs';

// Explicit administrative provisioning is separate; this module never runs
// these statements. Unknown/old schema or missing genesis must fail closed.
export { FRESHNESS_JOURNAL_SCHEMA } from './journal-schema.mjs';

const MAX = (1n << 64n) - 1n;
const ID = /^[A-Za-z0-9._-]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;
const types = new Set([...ownerTestKinds,"schema", "open", "nonce", "binding", "intent", "conflict", "quarantine", "replay-main", "replay-spool", "checkpoint", "provider-completion", "consent-grant", "auth-session", "schedule-operation", "schedule-stage", "schedule-publish", "queue-operation", "queue-resume"]);
const supportedOperationType = value => types.has(value) ||
  (campaignRevisionFixtureEnabled() && value === campaignRevisionFixtureKind);
function number(s) {
  if (typeof s !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(s) || BigInt(s) > MAX) throw new Error("external journal unavailable");
  return BigInt(s);
}
// The callback sees a revocable transaction view, never a connection handle.
// Both preparing a new statement and using a previously prepared statement
// check the same lifetime. This is not a sandbox against a caller that already
// holds `db`; the operational composition must own that handle exclusively.
// Exact private statement registry: neither SQL variants nor additional methods are accepted.
const SPOOL_STATEMENTS = new Map([
  ["SELECT DISTINCT i.key_id,i.epoch_id,g.verifier FROM intake_spool_intents AS i LEFT JOIN intake_material_guards AS g ON g.installation=i.installation AND g.purpose='payload' AND g.key_id=i.key_id AND g.epoch_id=i.epoch_id WHERE i.installation=?", ["all", ["binding", "binding-check", "intent"]]],
  ["SELECT epoch_id,verifier FROM intake_material_guards WHERE installation=? AND purpose=? AND key_id=?", ["get", ["binding-check", "intent"]]],
  ["SELECT purpose,key_id,epoch_id,verifier FROM intake_material_guards WHERE installation=? AND purpose=? AND key_id=?", ["get", ["binding"]]],
  ["SELECT purpose,key_id,epoch_id FROM intake_material_guards WHERE installation=? AND verifier=?", ["get", ["binding"]]],
  ["INSERT INTO intake_material_guards(installation,purpose,key_id,epoch_id,verifier) VALUES(?,?,?,?,?)", ["run", ["binding"]]],
  ["SELECT key_id,epoch_id,verifier,identity_version FROM intake_dedup_key_guards WHERE installation=?", ["get", ["binding", "binding-check", "intent"]]],
  ["SELECT 1 FROM intake_spool_intents WHERE installation=? LIMIT 1", ["get", ["binding", "binding-check", "intent"]]],
  ["SELECT 1 FROM intake_spool_conflicts LIMIT 1", ["get", ["binding", "binding-check", "intent"]]],
  ["INSERT INTO intake_dedup_key_guards VALUES(?,?,?,?,2)", ["run", ["binding"]]],
  ["SELECT prefix,counter,exhausted FROM intake_nonce_epochs WHERE installation=? AND purpose=? AND epoch=?", ["get", ["nonce"]]],
  ["UPDATE intake_nonce_epochs SET counter=?,exhausted=? WHERE installation=? AND purpose=? AND epoch=? AND counter=? AND exhausted=0", ["run", ["nonce"]]],
  ["INSERT OR IGNORE INTO intake_spool_conflicts(delivery,detected_at) VALUES (?,?)", ["run", ["conflict", "quarantine"]]],
  ["DELETE FROM intake_spool_conflicts WHERE delivery=? AND detected_at='POSTA_INTERNAL_REPLAY_BARRIER_V1'", ["run", ["conflict"]]],
  ["UPDATE intake_spool_intents SET state='quarantine' WHERE delivery=?", ["run", ["conflict", "quarantine"]]],
  ["SELECT COUNT(*) AS count FROM intake_spool_intents", ["get", ["intent"]]],
  ["INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", ["run", ["intent"]]],
  ["SELECT COALESCE(MAX(sequence),0) AS last FROM intake_candidate_receipt_order", ["get", ["intent"]]],
  ["INSERT INTO intake_candidate_receipt_order(sequence,intent_id) VALUES(?,?)", ["run", ["intent"]]],
  ["UPDATE intake_spool_intents SET state='quarantine' WHERE id=? AND installation=? AND tenant=? AND state IN ('pending','applied')", ["run", ["replay-quarantine"]]],
  ["UPDATE intake_spool_intents SET state='applied' WHERE id=? AND installation=? AND tenant=? AND state IN ('pending','applied')", ["run", ["replay-spool"]]],
]);

// Main-database replay has its own fixed, journalled mutation scope. The
// statements are deliberately exact; transaction and schema SQL are excluded.
const MAIN_STATEMENTS = new Map([
  [SESSION_USER_SQL, ["get", ["consent-grant", "auth-session", "schedule-operation"]]],
  ["SELECT 1 FROM users u JOIN contacts c ON c.tenant=u.tenant WHERE u.id=? AND u.tenant=? AND c.id=?", ["get", ["consent-grant"]]],
  ["SELECT * FROM intake_consent_operations WHERE operation_id=?", ["get", ["consent-grant"]]],
  ["INSERT INTO intake_consent_operations VALUES(?,?,?,?,NULL,'closed',NULL,?)", ["run", ["consent-grant"]]],
  ["INSERT INTO intake_consent_operations VALUES(?,?,?,?,?,'request',NULL,?)", ["run", ["consent-grant"]]],
  ["UPDATE intake_consent_operations SET state=?,epoch_id=? WHERE operation_id=?", ["run", ["consent-grant"]]],
  ["SELECT 1 FROM users WHERE id=? AND tenant=?", ["get", ["consent-grant"]]],
  ["SELECT typeof(email) AS email_type,CAST(email AS BLOB) AS email_bytes,status,consent FROM contacts WHERE tenant=? AND id=?", ["get", ["consent-grant"]]],
  ["SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE", ["get", ["consent-grant"]]],
  ["SELECT email FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE LIMIT 2", ["all", ["replay-main"]]],
  ["SELECT 1 FROM intake_suppression_causes_candidate WHERE tenant=? AND email=? COLLATE NOCASE LIMIT 1", ["get", ["replay-main"]]],
  ["SELECT cause,observed_at FROM intake_suppression_causes_candidate WHERE tenant=? AND email=? COLLATE NOCASE AND source_ref=?", ["get", ["replay-main"]]],
  ["INSERT INTO intake_suppression_causes_candidate VALUES(?,?,?,?,?)", ["run", ["replay-main"]]],
  ["INSERT INTO intake_subscription_epochs VALUES(?,?,?,?,1)", ["run", ["consent-grant"]]],
  [SUPPRESSION_LOOKUP_SQL, ["run", ["schema-0009"]]],
  [CONSENT_SUPPRESSION_GUARD_SQL, ["run", ["schema-0010"]]],
  ["INSERT INTO schema_migrations(id,name,checksum,applied_at,reversible,description) VALUES(?,?,?,?,?,?)", ["run", ["schema-0009", "schema-0010"]]],
  ["SELECT a.state,a.provider_id,a.finished_at,a.channel FROM maintenance_send_attempts a JOIN maintenance_operations o ON o.operation_id=a.operation_id JOIN meta m ON m.key=o.lease_key WHERE a.attempt_id=? AND a.tenant_id=? AND a.job_id=? AND o.installation_id=? AND o.kind='worker' AND o.state='open' AND m.value='worker'", ["get", ["provider-completion"]]],
  ["SELECT status,mode,provider_id FROM jobs WHERE tenant=? AND id=?", ["get", ["provider-completion"]]],
  ["UPDATE maintenance_send_attempts SET state='accepted',finished_at=?,provider_id=? WHERE attempt_id=? AND tenant_id=? AND job_id=? AND state='prepared' AND provider_id IS NULL AND finished_at IS NULL", ["run", ["provider-completion"]]],
  ["UPDATE jobs SET status='accepted',provider_id=?,error=NULL WHERE tenant=? AND id=? AND status='processing' AND mode='ses' AND provider_id IS NULL", ["run", ["provider-completion"]]],
  ["SELECT payload_digest FROM intake_replay_applied WHERE installation=? AND intent_id=?", ["get", ["replay-main"]]],
  ["SELECT j.id AS job_id,typeof(j.contact) AS contact_type,CAST(j.contact AS BLOB) AS contact_bytes,typeof(j.email) AS email_type,CAST(j.email AS BLOB) AS email_bytes,e.epoch_id,e.purpose_id,e.current FROM jobs j JOIN intake_job_consent b ON b.job=j.id AND b.tenant=j.tenant AND b.contact=j.contact JOIN intake_subscription_epochs e ON e.tenant=b.tenant AND e.contact=b.contact AND e.epoch_id=b.epoch_id AND e.purpose_id=b.purpose_id WHERE e.epoch_id=? AND e.purpose_id=? AND j.id=? AND j.tenant=?", ["get", ["replay-main"]]],
  ["SELECT typeof(email) AS email_type,CAST(email AS BLOB) AS email_bytes FROM contacts WHERE tenant=? AND id=?", ["get", ["replay-main"]]],
  ["SELECT id FROM contacts WHERE tenant=? AND email=? COLLATE NOCASE LIMIT 2", ["all", ["replay-main"]]],
  ["SELECT typeof(epoch_id) AS epoch_type,CAST(epoch_id AS BLOB) AS epoch_bytes,typeof(purpose_id) AS purpose_type,CAST(purpose_id AS BLOB) AS purpose_bytes,current FROM intake_subscription_epochs WHERE tenant=? AND contact=? LIMIT 129", ["all", ["replay-main"]]],
  ["UPDATE intake_subscription_epochs SET current=0 WHERE tenant=? AND contact=? AND current=1", ["run", ["replay-main"]]],
  ["INSERT INTO intake_consent_audit VALUES(?,?,?,?,?,?,?,?,?)", ["run", ["replay-main", "consent-grant"]]],
  ["INSERT OR IGNORE INTO intake_replay_effects(installation,tenant,epoch_id,purpose_id) VALUES(?,?,?,?)", ["run", ["replay-main"]]],
  ["INSERT OR IGNORE INTO suppressions(tenant,email,created) VALUES(?,?,?)", ["run", ["replay-main"]]],
  ["UPDATE contacts SET status='unsubscribed' WHERE tenant=? AND id=? AND email=?", ["run", ["replay-main"]]],
  ["UPDATE contacts SET status='unsubscribed' WHERE tenant=? AND email=? COLLATE NOCASE", ["run", ["replay-main"]]],
  ["UPDATE jobs SET status='suppressed' WHERE tenant=? AND email=? COLLATE NOCASE AND status='queued'", ["run", ["replay-main"]]],
  ["UPDATE jobs SET status='suppressed' WHERE tenant=? AND (email=? COLLATE NOCASE OR contact=?) AND status='queued'", ["run", ["replay-main"]]],
  ["INSERT INTO intake_replay_applied(installation,intent_id,payload_digest,applied_at) VALUES(?,?,?,?)", ["run", ["replay-main"]]],
  ["SELECT typeof(id) AS id_type,CAST(id AS BLOB) AS id_bytes,typeof(tenant) AS tenant_type,CAST(tenant AS BLOB) AS tenant_bytes,typeof(email) AS email_type,CAST(email AS BLOB) AS email_bytes FROM jobs WHERE provider_id=? AND mode IN ('ses','ses-test')", ["all", ["replay-main"]]],
  ["SELECT 1 FROM provider_events WHERE id=?", ["get", ["replay-main"]]],
  ["SELECT digest_version,digest,mapping_digest FROM sns_event_identities WHERE topic_arn=? AND message_id=?", ["get", ["replay-main"]]],
  ["INSERT INTO sns_event_identities VALUES(?,?,2,?,?)", ["run", ["replay-main"]]],
  ["SELECT status FROM job_feedback WHERE job=?", ["get", ["replay-main"]]],
  ["INSERT INTO job_feedback(job,status,created) VALUES(?,?,?) ON CONFLICT(job) DO UPDATE SET status=excluded.status,created=excluded.created", ["run", ["replay-main"]]],
]);

for (const [sql, entry] of [...MAIN_STATEMENTS]) {
  if (entry[1].includes("replay-main") && sql.startsWith("UPDATE jobs SET status='suppressed'") && sql.endsWith("status='queued'")) MAIN_STATEMENTS.set(sql.replace("status='queued'", "status IN ('queued','staged')"), entry);
  if (entry[1].includes("replay-main") && /(?:FROM|JOIN) jobs\b/.test(sql)) {
    MAIN_STATEMENTS.set(sql.replace(/\b(FROM|JOIN) jobs\b/g, "$1 posta_visible_jobs"), entry);
  }
}
for (const sql of ["SELECT 1 FROM sqlite_schema WHERE type='table' AND name='campaign_schedule_staging'", "SELECT 1 FROM sqlite_schema WHERE type='view' AND name='posta_visible_jobs'"]) MAIN_STATEMENTS.set(sql, ["get", ["replay-main"]]);
for(const [sql,method] of operationalQueueStatements){
 const previous=MAIN_STATEMENTS.get(sql);if(previous&&previous[0]!==method)throw new Error('conflicting statement capability');
 MAIN_STATEMENTS.set(sql,[method,[...(previous?.[1]??[]),'queue-operation','queue-resume']]);
}
for (const [sql,method] of operationalAuthStatements) {
 const previous=MAIN_STATEMENTS.get(sql);if(previous&&previous[0]!==method)throw new Error('conflicting statement capability');
 MAIN_STATEMENTS.set(sql,[method,[...(previous?.[1]??[]),'auth-session']]);
}
for (const [sql, method] of scheduleOperationStatements) {
  const previous = MAIN_STATEMENTS.get(sql);
  if (previous && previous[0] !== method) throw new Error("conflicting statement capability");
  MAIN_STATEMENTS.set(sql, [method, [...(previous?.[1] ?? []), "schedule-operation"]]);
}

for (const [sql,method] of [...scheduleStagingStatements,...scheduleOperationStatements.filter(([,method])=>method!=="run")]) {
  const prior=MAIN_STATEMENTS.get(sql);
  if(prior && prior[0]!==method)throw new Error("conflicting statement capability");
  MAIN_STATEMENTS.set(sql,[method,[...(prior?.[1]??[]),"schedule-stage","schedule-publish"]]);
}

for (const [sql, method, phase] of ownerTestStatements) {
  const prior = MAIN_STATEMENTS.get(sql);
  if (prior && prior[0] !== method) throw new Error("conflicting statement capability");
  MAIN_STATEMENTS.set(sql, [method,[...(prior?.[1] ?? []),phase]]);
}

const campaignRevisionFixtureAcl = new Map(campaignRevisionFixtureStatements.map(([sql, method]) => [sql, [method, [campaignRevisionFixtureKind]]]));
const campaignRevisionFixtureSavepoint = new Set([
  'SAVEPOINT campaign_revision_effect', 'ROLLBACK TO campaign_revision_effect',
  'RELEASE campaign_revision_effect', 'ROLLBACK TO campaign_revision_effect; RELEASE campaign_revision_effect',
]);

function transactionScope(db, fence, phase, statements) {
  let active = true;
  function check() {
    if (!active || db.isTransaction !== true) throw new Error("transaction capability unavailable");
    fence();
    if (!active || db.isTransaction !== true) throw new Error("transaction capability unavailable");
  }
  const view = Object.freeze({
    get isTransaction() { check(); return true; },
    exec(sql) {
      check();
      if (!(phase === "consent-grant" && ["SAVEPOINT posta_grant_operation", "RELEASE posta_grant_operation", "ROLLBACK TO posta_grant_operation; RELEASE posta_grant_operation"].includes(sql)) && !(phase === "schedule-operation" && ["SAVEPOINT schedule_work", "RELEASE schedule_work", "ROLLBACK TO schedule_work; RELEASE schedule_work"].includes(sql)) && !(phase === campaignRevisionFixtureKind && campaignRevisionFixtureSavepoint.has(sql))) throw new Error("transaction capability unavailable");
      db.exec(sql);
      check();
    },
    prepare(sql) {
      check();
      if (typeof sql !== "string" || (!statements.has(sql) || !statements.get(sql)[1].includes(phase))) throw new Error("transaction capability unavailable");
      const statement = db.prepare(sql);
      check();
      return Object.freeze(Object.fromEntries([statements.get(sql)[0]].map((method) => [method, (...args) => { check(); const result = statement[method](...args); check(); return result; }])));
    },
  });
  return { view, revoke() { active = false; } };
}

/** `authority` is a trusted private capability implementing reserve, confirm,
 * observe. It must validate its own external identity and CAS; a mock or HTTP
 * caller is not authority. Each result only confirms protocol sequencing.
 *
 * The supplied genesis is an independently provisioned anchor, never inferred
 * from a missing DB/row. Any uncertainty poisons this instance until an
 * independently reviewed recovery procedure reopens it. No secrets or payload
 * bytes are stored in the journal; its HMAC commits to the protected snapshot.
 */
const mainRunners = new WeakMap();
const mainExecutors = new WeakMap();
const confirmedCompactResults=new WeakMap();
function scopedScheduleStatements(step){
 const c=COMPACT_REVISION_WRITE_SQL;
 const statements={
  'compact-start':[c.header,c.page,c.tipInsert,c.tipReset],
  'compact-page':[c.page,c.tipAdvance],
  'compact-activate':[c.activeInsert,c.activeSwap],
  initial:Object.values(STAGE_INITIAL_WRITE_SQL),batch:Object.values(STAGE_BATCH_WRITE_SQL),publish:Object.values(SCHEDULE_PUBLISH_WRITE_SQL),
  certify:[SCHEDULE_CERTIFICATE_SQL.insert],recertify:[SCHEDULE_CERTIFICATE_SQL.recertify],revalidate:[SCHEDULE_CERTIFICATE_SQL.progress],
 }[step];
 if(!statements)throw new Error('scoped schedule unavailable');return new Map(statements.map(sql=>[sql,['run',[step==='publish'?'schedule-publish':'schedule-stage']]]));
}
export function inspectConfirmedCompactResult(result,context,decision,scope){
 const value=confirmedCompactResults.get(result);if(!value)return null;
 if(value.context!==context || value.decision!==decision || value.scope!==scope || value.used)throw new Error('compact result unavailable');
 assertOperationalSupervisorScope(scope,context,value.phase);value.used=true;
 return value.head;
}

// Internal experimental composition. Only an original main executor runner
// can be bound; a caller-provided wrapper cannot pretend to enforce a guard.
export function runMainExecutorWithGuard(runner, guard, ...args) {
  const entry = typeof runner === 'function' ? mainRunners.get(runner) : undefined;
  if (!entry || typeof guard !== 'function' || process.env.NODE_ENV === 'production') throw new Error('external executor unavailable');
  return entry.invoke(guard, args);
}

export function assertBoundMainRunner(runner, db, installation, policy, generation, epoch, spoolStore) {
  const entry = typeof runner === 'function' ? mainRunners.get(runner) : undefined;
  if (!entry || entry.db !== db || entry.installationId !== installation || entry.policyVersion !== policy || entry.generationId !== generation || entry.epochId !== epoch || typeof spoolStore !== 'string' || !spoolStore || entry.storeId === spoolStore || !entry.available() || process.env.NODE_ENV === 'production') throw new Error('external executor unavailable');
  return true;
}

export function runMainExecutorOperationWithGuard(executor, guard, operation, ...args) {
  const invoke = executor && mainExecutors.get(executor);
  if (!invoke || typeof guard !== 'function' || !['reconcileCommitted', 'reconcileUncommitted', 'installRecoveryBarrier', 'rehearseAcceptedProvider', 'rehearseConsentGrant'].includes(operation) || process.env.NODE_ENV === 'production') throw new Error('external executor unavailable');
  return invoke(guard, operation, args);
}

export function createAsyncCommitExecutorWithMigrations(options, migrations) {
  return createCommitExecutor(options, undefined, migrations);
}

export function createOperationalMainCommitExecutor(context, scope, material) {
  assertOperationalMainExecutorMaterial(context, material);
  const grant = assertOperationalSupervisorScope(scope, context);
  const operational = Object.freeze({ context, scope, domainDecision: material.domainDecision, ...grant });
  const executor = createCommitExecutor({
    ...material,
    resourceKind: "main",
    orderedSpool: false,
    requireScopedGuard: false,
    assertFence: () => {
      assertOperationalMainExecutorMaterial(context, material);
      assertOperationalSupervisorScope(scope, context, grant.operationKind);
      return true;
    },
  }, operational);
  const actions = {
    "consent-grant": executor.commitConsentGrant,
    "auth-session": executor.commitAuthOperation,
    "owner-test-prepare": executor.commitOwnerTest,
    "owner-test-finish": executor.commitOwnerTest,
    "queue-operation": executor.commitQueueOperation,
    "queue-resume": executor.commitQueueOperation,
    "schedule-operation": executor.commitScheduleOperation,
    [campaignRevisionFixtureKind]: executor.commitCampaignRevisionFixture,
    "schedule-stage": executor.commitScheduleMaterialization,
    "schedule-publish": executor.commitScheduleMaterialization,
    "reconcile-committed": executor.reconcileCommitted,
    "reconcile-uncommitted": executor.reconcileUncommitted,
    "recovery-barrier": executor.installRecoveryBarrier,
  };
  if (!Object.hasOwn(actions, grant.operationKind)) {
    executor.close();
    throw new Error("operational main executor unavailable");
  }
  let consumed = false;
  return Object.freeze({
    async execute(payload) {
      if (consumed) throw new Error("operational main executor unavailable");
      consumed = true;
      assertOperationalSupervisorScope(scope, context, grant.operationKind);
      return actions[grant.operationKind](payload);
    },
    close: executor.close,
  });
}

function createCommitExecutor({ db, authority, assertFence, installationId, storeId, generationId, epochId, policyVersion, integrityKey, genesis, maxRows, maxBytes, maxJournalEntries, resourceKind = "spool", orderedSpool = false, requireScopedGuard = false, mainCheckpointV2 }, operational, migrations = {}) {
  const hasMainCheckpointV2 = mainCheckpointV2 !== undefined;
 const { loadMigrations, inspectJournalledMigrationPreflight, inspectJournalledMigrationPostflight, inspectJournalledCandidate0010Preflight, inspectJournalledCandidate0010Postflight } = migrations;
  if (!db || db.isTransaction !== false || !authority || ["reserve", "confirm", "observe"].some((x) => typeof authority[x] !== "function") || typeof assertFence !== "function" || ![installationId, storeId, generationId, epochId, policyVersion].every((v) => typeof v === "string" && ID.test(v)) || !(integrityKey instanceof Uint8Array) || integrityKey.byteLength !== 32 || !genesis || !Number.isSafeInteger(maxJournalEntries) || maxJournalEntries < 1 || !Number.isSafeInteger(maxRows) || maxRows < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("external executor unavailable");
  if (!["spool", "main"].includes(resourceKind)) throw new Error("external executor unavailable");
  if (typeof requireScopedGuard !== 'boolean' || (requireScopedGuard && (resourceKind !== 'main' || process.env.NODE_ENV === 'production'))) throw new Error('external executor unavailable');
  if (typeof orderedSpool !== 'boolean' || (orderedSpool && (resourceKind !== 'spool' || process.env.NODE_ENV === 'production'))) throw new Error("external executor unavailable");
  const initial = Object.freeze({ position: String(genesis.position), version: String(genesis.version), commitment: genesis.commitment, snapshot: genesis.snapshot });
  number(initial.position); number(initial.version);
  if (!HASH.test(initial.commitment) || !HASH.test(initial.snapshot)) throw new Error("external executor unavailable");
  const key = Buffer.from(integrityKey);
  let closed = false;
  let busy = false;
  let uncertain = false;
  let scopedGuard = null;
  const schemaCapability = Symbol("private schema rehearsal");
  const providerCapability = Symbol("private provider rehearsal");
  const consentCapability = Symbol("private consent rehearsal");
  const authCapability=Symbol("private authentication operation");
  const scheduleCapability = Symbol("private schedule operation");
  const ownerTestCapability = Symbol("private owner test operation");
  const revisionCapability = Symbol("private fixture campaign revision operation");

  function fence() {
    if (closed || uncertain) throw new Error("external executor unavailable");
    if (requireScopedGuard && !scopedGuard) throw new Error("external executor unavailable");
    requireSynchronousGuard(assertFence(), "external executor unavailable");
    if (scopedGuard) requireSynchronousGuard(scopedGuard(), "external executor unavailable");
    if (closed || uncertain) throw new Error("external executor unavailable");
  }
  function transactionFence() {
    fence();
    if (db.isTransaction !== true) throw new Error("external transaction unavailable");
  }
  // `isTransaction` alone cannot distinguish our transaction from one that
  // replaced it while an async operation was suspended. A private random
  // savepoint lets cleanup refuse to touch a replacement transaction. This is
  // defense in depth; the caller must still exclusively own the connection.
  function beginOwned(mode) {
    if (db.isTransaction !== false) throw new Error("external transaction unavailable");
    const marker = `posta_owned_${randomUUID().replaceAll('-', '')}`;
    db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try { db.exec(`SAVEPOINT ${marker}`); return marker; }
    catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  }
  function verifyOwned(marker) {
    transactionFence();
    // Release and recreate without an async gap. If the original transaction
    // ended, RELEASE fails before we can commit or roll back the replacement.
    db.exec(`RELEASE SAVEPOINT ${marker}`);
    db.exec(`SAVEPOINT ${marker}`);
    transactionFence();
  }
  function rollbackOwned(marker) {
    if (!marker || db.isTransaction !== true) return;
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${marker}`);
      db.exec(`RELEASE SAVEPOINT ${marker}`);
      db.exec('ROLLBACK');
    } catch { /* Never roll back a transaction whose marker is absent. */ }
  }
  // Detect writes performed on this connection while an asynchronous local
  // inspection is in progress, including writes subsequently rolled back.
  // This complements, but does not replace, exclusive ownership of the DB.
  function inspectionRevision() {
    const changes = db.prepare('SELECT total_changes() AS changes').get()?.changes;
    const schema = db.prepare('PRAGMA main.schema_version').get()?.schema_version;
    if (!Number.isSafeInteger(changes) || !Number.isSafeInteger(schema)) throw new Error('handover inspection unavailable');
    return `${changes}:${schema}`;
  }
  const verifierConfig = { db, installationId, storeId, generationId, epochId, policyVersion, integrityKey: key, genesis: initial, maxRows, maxBytes, maxJournalEntries, resourceKind, orderedSpool, assertFence: fence };
  const journalVerifier = hasMainCheckpointV2 ? createMainCheckpointV2JournalVerifier(verifierConfig, mainCheckpointV2) : createFreshnessJournalVerifier(verifierConfig);
  function chain(previous, operationId, operationType, position, version, state) {
    return deriveFreshnessJournalEntryCommitment(journalVerifier, { previousCommitment: previous, operationId, operationType, position, version, snapshot: state });
  }
  function snapshot() { return deriveFreshnessJournalSnapshot(journalVerifier); }
  function verifyJournal() { return inspectFreshnessJournal(journalVerifier); }

  // The host guard spans both reads. Local journal validation authenticates
  // the snapshot; the mediator checks that its version is still current,
  // including at genesis. This observation cannot fence a competing writer.
  async function verifyOrderedSpoolHead() {
    if (!orderedSpool || closed || uncertain || busy || db.isTransaction !== false || typeof authority.observeHead !== "function") throw new Error("spool authority unavailable");
    busy = true;
    async function readHead() {
      let marker;
      try {
        fence();
        marker = beginOwned("read");
        const head = await verifyJournal();
        verifyOwned(marker);
        db.exec("ROLLBACK");
        marker = undefined;
        return { expectedVersion: head.version, previousPosition: head.position, previousCommitment: head.commitment };
      } finally { rollbackOwned(marker); }
    }
    try {
      const head = await readHead();
      fence();
      const remote = await authority.observeHead(Object.freeze(head));
      fence();
      if (remote?.transport !== "RESPONSE_RECEIVED" || remote.remoteState !== "CONFIRMED" ||
          remote.clean !== false || remote.admission !== false || remote.ack !== false) throw new Error("spool authority unavailable");
      const after = await readHead();
      if (Object.keys(head).some(key => head[key] !== after[key])) throw new Error("spool authority unavailable");
      fence();
    } catch {
      uncertain = true;
      throw new Error("spool authority unavailable");
    } finally { busy = false; }
  }

  // Local-only handover preflight: authenticate the existing chain, bind its
  // head to the signed transition, and compare both spool snapshots under
  // one owned read transaction. It never certifies the remote authority or
  // grants permission to change generation, acknowledge or resume sending.
  async function inspectGenerationHandover(verified, { newIntegrityKey, newPolicyVersion } = {}) {
    if (process.env.NODE_ENV === 'production' || !orderedSpool || closed || uncertain || busy || db.isTransaction !== false) throw new Error('handover inspection unavailable');
    busy = true;
    let marker;
    try {
      fence();
      marker = beginOwned('read');
      const revision = inspectionRevision();
      const head = await verifyJournal();
      verifyOwned(marker);
      if (inspectionRevision() !== revision) throw new Error('handover inspection unavailable');
      if (!matchesGenerationHandoverOldHead(verified, { installationId, storeId, generationId, epochId }, { position: head.position, version: head.version, commitment: head.commitment, snapshot: head.snapshot })) throw new Error('handover inspection unavailable');
      await verifyGenerationHandoverSnapshots(verified, { db, oldIntegrityKey: key, newIntegrityKey, oldPolicyVersion: policyVersion, newPolicyVersion, assertFence: fence, maxRows, maxBytes });
      verifyOwned(marker);
      if (inspectionRevision() !== revision) throw new Error('handover inspection unavailable');
      db.exec('ROLLBACK'); marker = undefined;
      fence();
      return Object.freeze({ localChainAndSnapshotsMatch: true, clean: false, admission: false, ack: false });
    } catch {
      uncertain = true;
      throw new Error('handover inspection unavailable');
    } finally { rollbackOwned(marker); busy = false; }
  }

  // Validate a staged new-generation copy before any new journal entry. This
  // read does not prove remote handover, host exclusion, or disk durability.
  async function inspectNewGenerationHandover(verified) {
    if (process.env.NODE_ENV === 'production' || !orderedSpool || closed || uncertain || busy || db.isTransaction !== false) throw new Error('handover inspection unavailable');
    busy = true;
    let marker;
    try {
      fence();
      marker = beginOwned('read');
      const revision = inspectionRevision();
      const head = await verifyJournal();
      verifyOwned(marker);
      if (inspectionRevision() !== revision) throw new Error('handover inspection unavailable');
      if (head.count !== 0 || !matchesGenerationHandoverNewHead(verified, { installationId, storeId, generationId, epochId }, { position: head.position, version: head.version, commitment: head.commitment, snapshot: head.snapshot })) throw new Error('handover inspection unavailable');
      const expected = generationHandoverGenesisCommitment(verified.handover, key);
      if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(head.commitment, 'hex'))) throw new Error('handover inspection unavailable');
      verifyOwned(marker);
      if (inspectionRevision() !== revision) throw new Error('handover inspection unavailable');
      db.exec('ROLLBACK'); marker = undefined;
      fence();
      return Object.freeze({ stagedGenesisMatches: true, clean: false, admission: false, ack: false });
    } catch {
      uncertain = true;
      throw new Error('handover inspection unavailable');
    } finally { rollbackOwned(marker); busy = false; }
  }

  // The host fence must remain effective across remote calls. SQLite locks
  // are deliberately released before those calls: they are not a host fence.
  // Both the authenticated journal and connection revisions are rechecked so
  // a changed/restored head, rolled-back local write or foreign transaction
  // cannot be mistaken for the state inspected before an await.
  function recoveryRevision() {
    const changes = db.prepare('SELECT total_changes() AS changes').get()?.changes;
    const schema = db.prepare('PRAGMA main.schema_version').get()?.schema_version;
    const data = db.prepare('PRAGMA main.data_version').get()?.data_version;
    if (![changes, schema, data].every(Number.isSafeInteger)) throw new Error('external recovery unavailable');
    return `${changes}:${schema}:${data}`;
  }
  function assertRecoveryGap(revision) {
    fence();
    if (db.isTransaction !== false || recoveryRevision() !== revision) throw new Error('external recovery unavailable');
  }
  function sameRecoveryHead(left, right) {
    return ["position", "version", "commitment", "snapshot", "count"].every(field => left[field] === right[field]);
  }
  async function readRecoveryHead(expected, expectedRevision) {
    fence();
    if (db.isTransaction !== false) throw new Error('external recovery unavailable');
    const revision = recoveryRevision();
    if (expectedRevision !== undefined && revision !== expectedRevision) throw new Error('external recovery unavailable');
    let marker;
    try {
      marker = beginOwned('read');
      const head = resourceKind === "spool" && !orderedSpool ? verifyJournal() : await verifyJournal();
      verifyOwned(marker);
      db.exec('ROLLBACK'); marker = undefined;
      assertRecoveryGap(revision);
      if (expected && !sameRecoveryHead(head, expected)) throw new Error('external recovery unavailable');
      return { head, revision };
    } finally { rollbackOwned(marker); }
  }
  async function callRecoveryAuthority(reference, action) {
    await readRecoveryHead(reference.head, reference.revision);
    assertRecoveryGap(reference.revision);
    try { return await action(); }
    finally {
      // A rejected/lost response may still have changed the authority. Check
      // local state even on rejection before another observation can proceed.
      assertRecoveryGap(reference.revision);
      await readRecoveryHead(reference.head, reference.revision);
    }
  }

  // Recovery is a separate, one-shot instance: an observation never grants
  // a new mutation or HTTP ACK. Only short local inspections hold SQLite.
  async function reconcileCommitted() {
    if (closed || uncertain || busy || db.isTransaction !== false) throw new Error("external recovery unavailable");
    busy = true;
    try {
      const reference = await readRecoveryHead();
      const before = reference.head;
      const row = before.last;
      if (!row || number(row.version) < 2n || number(row.position) < 1n) throw new Error("external recovery unavailable");
      const cancelled = row.operation_type.startsWith("cancel-");
      const request = Object.freeze({ operationId: row.operation_id, operationType: cancelled ? row.operation_type.slice(7) : row.operation_type, expectedVersion: (number(row.version) - 2n).toString(), previousCommitment: row.prior_commitment, previousPosition: (number(row.position) - 1n).toString(), position: row.position, nextCommitment: row.commitment });
      // A nonempty local journal alone cannot select recovery: a later remote
      // reservation may have no local commit. Match the current head or the
      // exact prepared predecessor before observing/reconfirming this entry.
      if (operational) {
        const causalHead = await callRecoveryAuthority(reference, () => authority.observeHead({ expectedVersion: before.version, previousPosition: before.position, previousCommitment: before.commitment }));
        if (causalHead?.transport !== "RESPONSE_RECEIVED") throw new Error("external recovery unavailable");
        if (causalHead.remoteState !== "CONFIRMED") {
          const prepared = await callRecoveryAuthority(reference, () => authority.discoverPrepared());
          if (prepared?.transport !== "RESPONSE_RECEIVED" || prepared.remoteState !== "PREPARED" || !prepared.operation || ["operationId", "operationType", "expectedVersion", "previousPosition", "previousCommitment"].some(name => prepared.operation[name] !== request[name])) throw new Error("external recovery unavailable");
        }
      }
      let result = await callRecoveryAuthority(reference, () => authority.observe(request));
      if (result?.transport !== "RESPONSE_RECEIVED") throw new Error("external recovery unavailable");
      if (!cancelled && result.remoteState === "PREPARED") {
        // Even an unknown response may have committed. Always re-observe;
        // only the coordinated authority snapshot decides the outcome.
        try { await callRecoveryAuthority(reference, () => authority.confirm(request)); } catch {}
        result = await callRecoveryAuthority(reference, () => authority.observe(request));
      }
      if (result?.transport !== "RESPONSE_RECEIVED" || result.remoteState !== (cancelled ? "CANCELLED" : "CONFIRMED")) throw new Error("external recovery unavailable");
      if (operational) {
        const currentHead = await callRecoveryAuthority(reference, () => authority.observeHead({ expectedVersion: before.version, previousPosition: before.position, previousCommitment: before.commitment }));
        if (currentHead?.transport !== "RESPONSE_RECEIVED" || currentHead.remoteState !== "CONFIRMED") throw new Error("external recovery unavailable");
      }
      await readRecoveryHead(before, reference.revision);
      return Object.freeze({ reconciled: true, operationId: row.operation_id, clean: false, httpAcknowledgementPermitted: false });
    } catch {
      throw new Error("external recovery uncertain");
    } finally { uncertain = true; busy = false; }
  }

  // If the prior reservation was dispatched but is not yet visible, a read of
  // absence is not proof it cannot arrive. Compete for the exact journal head
  // with a durable CANCELLING barrier instead. Reconciliation is a separate
  // one-shot operation; a lost response may mean this barrier was installed.
  async function installRecoveryBarrier() {
    if (closed || uncertain || busy || db.isTransaction !== false || typeof authority.installRecoveryBarrier !== "function") throw new Error("external recovery unavailable");
    busy = true;
    try {
      const reference = await readRecoveryHead();
      const head = reference.head;
      if (head.count >= maxJournalEntries || number(head.version) > MAX - 2n || number(head.position) >= MAX) throw new Error("external recovery unavailable");
      const request = Object.freeze({ operationId: operational?.operationId ?? randomUUID(), operationType: "checkpoint", expectedVersion: head.version, previousCommitment: head.commitment, previousPosition: head.position });
      const result = await callRecoveryAuthority(reference, () => authority.installRecoveryBarrier(request));
      if (result?.transport !== "RESPONSE_RECEIVED") throw new Error("external recovery unavailable");
      const observed = await callRecoveryAuthority(reference, () => authority.observe(request));
      if (observed?.transport !== "RESPONSE_RECEIVED" || observed.remoteState !== "CANCELLING") throw new Error("external recovery unavailable");
      await readRecoveryHead(head, reference.revision);
      return Object.freeze({ barrierRecorded: true, clean: false, httpAcknowledgementPermitted: false });
    } catch {
      throw new Error("external recovery uncertain");
    } finally { uncertain = true; busy = false; }
  }

  // The externally enforced fence spans every await. The local cancellation
  // journal is committed only after a confirmed CANCELLING claim; subsequent
  // remote finalization runs with no SQLite transaction. One-shot; no ACK.
  async function reconcileUncommitted() {
    if (closed || uncertain || busy || db.isTransaction !== false || ["discoverPrepared", "claimCancellation", "finalizeCancellation"].some((name) => typeof authority[name] !== "function")) throw new Error("external recovery unavailable");
    busy = true;
    let marker;
    try {
      let reference = await readRecoveryHead();
      let head = reference.head;
      const found = await callRecoveryAuthority(reference, () => authority.discoverPrepared());
      if (found?.transport !== "RESPONSE_RECEIVED" || !["PREPARED", "CANCELLING"].includes(found.remoteState) || !found.operation) throw new Error("external recovery unavailable");
      const op = found.operation;
      if (operational) assertOperationalCampaignRevisionFixtureRecovery(operational.context, op);
      if (!ID.test(op.operationId) || !supportedOperationType(op.operationType) || !HASH.test(op.previousCommitment)) throw new Error("external recovery unavailable");
      const previousVersion = number(op.expectedVersion), previousPosition = number(op.previousPosition);
      if (previousVersion > MAX - 2n || previousPosition >= MAX) throw new Error("external recovery unavailable");
      const already = head.last?.operation_id === op.operationId && head.last.operation_type === `cancel-${op.operationType}` && head.last.prior_commitment === op.previousCommitment && head.version === (previousVersion + 2n).toString() && head.position === (previousPosition + 1n).toString();
      const atPrevious = head.version === op.expectedVersion && head.position === op.previousPosition && head.commitment === op.previousCommitment;
      if (!atPrevious && !already) throw new Error("external recovery unavailable");
      if (found.remoteState === "PREPARED") {
        if (!atPrevious) throw new Error("external recovery unavailable");
        // A persisted discovery is provenance for recovery, not a fresh grant
        // to mutate. Re-observe the exact operation before claiming it.
        const prepared = await callRecoveryAuthority(reference, () => authority.observe(op));
        if (prepared?.transport !== "RESPONSE_RECEIVED" || prepared.remoteState !== "PREPARED") throw new Error("external recovery unavailable");
        const claimed = await callRecoveryAuthority(reference, () => authority.claimCancellation(op));
        if (claimed?.transport !== "RESPONSE_RECEIVED") throw new Error("external recovery unavailable");
      }
      const state = await callRecoveryAuthority(reference, () => authority.observe(op));
      if (state?.transport !== "RESPONSE_RECEIVED" || state.remoteState !== "CANCELLING") throw new Error("external recovery unavailable");
      if (atPrevious) {
        if (head.count >= maxJournalEntries) throw new Error("external recovery unavailable");
        assertRecoveryGap(reference.revision);
        marker = beginOwned('write');
        const current = resourceKind === "spool" && !orderedSpool ? verifyJournal() : await verifyJournal();
        verifyOwned(marker);
        if (recoveryRevision() !== reference.revision || !sameRecoveryHead(current, head)) throw new Error("external recovery unavailable");
        const beforeCount = head.count, beforeSnapshot = head.snapshot;
        const position = (previousPosition + 1n).toString(), version = (previousVersion + 2n).toString();
        const operationType = `cancel-${op.operationType}`;
        const commitment = chain(head.commitment, op.operationId, operationType, position, version, head.snapshot);
        db.prepare("INSERT INTO main.posta_freshness_log VALUES(?,?,?,?,?,?,?)").run(position, version, op.operationId, operationType, head.commitment, head.snapshot, commitment);
        const changed = db.prepare("UPDATE main.posta_freshness_head SET position=?,version=?,commitment=?,snapshot=? WHERE singleton=1 AND position=? AND version=? AND commitment=? AND snapshot=?").run(position, version, commitment, head.snapshot, head.position, head.version, head.commitment, head.snapshot);
        if (changed.changes !== 1) throw new Error("external recovery unavailable");
        verifyOwned(marker); db.exec("COMMIT"); marker = undefined;
        fence();
        reference = await readRecoveryHead({ ...head, count: beforeCount + 1, position, version, commitment });
        head = reference.head;
        if (head.count !== beforeCount + 1 || head.snapshot !== beforeSnapshot || head.position !== position || head.version !== version || head.commitment !== commitment || head.last?.operation_id !== op.operationId || head.last.operation_type !== operationType) throw new Error("external recovery unavailable");
      }
      const request = Object.freeze({ ...op, position: head.position, nextCommitment: head.commitment });
      const finalized = await callRecoveryAuthority(reference, () => authority.finalizeCancellation(request));
      if (finalized?.transport !== "RESPONSE_RECEIVED") throw new Error("external recovery unavailable");
      const observed = await callRecoveryAuthority(reference, () => authority.observe(request));
      if (observed?.transport !== "RESPONSE_RECEIVED" || observed.remoteState !== "CANCELLED") throw new Error("external recovery unavailable");
      await readRecoveryHead(head, reference.revision);
      return Object.freeze({ reconciled: true, operationId: op.operationId, clean: false, httpAcknowledgementPermitted: false });
    } catch {
      rollbackOwned(marker);
      throw new Error("external recovery uncertain");
    } finally { uncertain = true; busy = false; }
  }

  async function run({ db: selected, phase }, action, capability) {
    if (closed || uncertain || busy || selected !== db || db.isTransaction !== false || typeof action !== "function") throw new Error("external executor unavailable");
    const phases = resourceKind === "spool" ? ["binding", "binding-check", "nonce", "intent", "conflict", "quarantine", "replay-spool", "replay-quarantine"] : [...ownerTestKinds, "replay-main", "schema-0009", "schema-0010", "provider-completion", "consent-grant", "auth-session", "schedule-operation", "schedule-stage", "schedule-publish", "queue-operation", "queue-resume"];
    const revisionFixture = resourceKind === "main" && phase === campaignRevisionFixtureKind &&
      campaignRevisionFixtureEnabled() && capability === revisionCapability;
    if (ownerTestKinds.includes(phase) && capability !== ownerTestCapability) throw new Error("external executor unavailable");
    if (!revisionFixture && !phases.includes(phase)) throw new Error("external executor unavailable");
    if (["schema-0009", "schema-0010"].includes(phase) && capability !== schemaCapability) throw new Error("external executor unavailable");
    if (phase === 'provider-completion' && capability !== providerCapability) throw new Error("external executor unavailable");
    if (['schedule-operation','schedule-stage','schedule-publish'].includes(phase) && capability !== scheduleCapability) throw new Error("external executor unavailable");
    if (['auth-session','queue-operation','queue-resume'].includes(phase) && capability !== authCapability) throw new Error('external executor unavailable');
    if (phase === 'consent-grant' && capability !== consentCapability) throw new Error("external executor unavailable");
    const operationType = ["schema-0009", "schema-0010"].includes(phase) ? "schema" : phase === "binding-check" ? "binding" : phase === "replay-quarantine" ? "quarantine" : phase;
    if (!supportedOperationType(operationType)) throw new Error("external executor unavailable");
    busy = true;
    let marker;
    let reserved = false;
    let compactWriteProof;
    const compactSelected=hasMainCheckpointV2 && operational?.domainDecision && ['schedule-stage','schedule-publish'].includes(phase) && resolveOperationalCompactWriteDecision(operational.context,operational.domainDecision,operational.scope);
    const proveCompact=()=>proveMainCompactWriteReadSet(mainCheckpointV2,operational.context,operational.domainDecision,operational.scope,journalVerifier);
    try {
      fence();
      marker = beginOwned('read');
      let previous;
      if(compactSelected){const read=proveCompact();previous=read.head;consumeMainCompactReadProof(mainCheckpointV2,read.proof);}
      else previous=resourceKind === "spool" && !orderedSpool ? verifyJournal() : await verifyJournal();
      verifyOwned(marker);
      if (revisionFixture) assertOperationalCampaignRevisionFixtureHead(operational.context, operational.domainDecision, previous);
      db.exec("ROLLBACK");
      marker = undefined;
      fence();
      if (previous.count >= maxJournalEntries || number(previous.position) >= MAX || number(previous.version) > MAX - 2n) throw new Error("external journal unavailable");
      const operationId = operational?.operationId ?? randomUUID();
      const request = Object.freeze({ operationId, operationType, expectedVersion: previous.version, previousCommitment: previous.commitment, previousPosition: previous.position });
      const reservation = await authority.reserve(request);
      reserved = true; // A lost response might also have reserved remotely.
      fence();
      if (reservation?.transport !== "RESPONSE_RECEIVED") throw new Error("external reservation uncertain");
      // DynamoDB may replay an old success for an idempotency token after the
      // state advanced. Confirm the exact operation is currently PREPARED
      // before starting a local write; this observation is not a host fence.
      const prepared = await authority.observe(request);
      fence();
      if (prepared?.transport !== "RESPONSE_RECEIVED" || prepared.remoteState !== "PREPARED") throw new Error("external reservation uncertain");
      marker = beginOwned('write');
      let current;
      if(compactSelected){const read=proveCompact();current=read.head;compactWriteProof=read.proof;}
      else {current=resourceKind === "spool" && !orderedSpool ? verifyJournal() : await verifyJournal();verifyOwned(marker);}
      if (["position", "version", "commitment", "snapshot"].some((x) => current[x] !== previous[x])) throw new Error("external journal changed");
      fence();
      if(compactWriteProof)beginMainCompactMutation(mainCheckpointV2,compactWriteProof);
      else if (hasMainCheckpointV2) beginMainCheckpointV2Mutation(mainCheckpointV2, current.snapshot);
      // The branded domain callback is synchronous and cannot issue transaction
      // control except its fixed inner grant savepoint. Releasing the outer
      // ownership marker per statement would destroy that inner rollback.
      const statements=compactWriteProof?scopedScheduleStatements(compactSelected.step):revisionFixture ? campaignRevisionFixtureAcl : resourceKind === "spool" ? SPOOL_STATEMENTS : MAIN_STATEMENTS;
      const scope = transactionScope(db, operational?.domainDecision ? transactionFence : () => verifyOwned(marker), phase, statements);
      let value;
      try { value = action(scope.view); }
      finally { scope.revoke(); }
      if(!compactWriteProof)verifyOwned(marker);
      if (value && typeof value.then === "function") {
        // Rejection does not cancel the continuation; the transaction view is
        // already revoked so its late statements cannot access this handle.
        Promise.resolve(value).catch(() => {});
        throw new Error("asynchronous transaction unsupported");
      }
      fence();
      let nextSnapshot;
      if(compactWriteProof){
        const conclusion=finishMainCompactMutation(mainCheckpointV2,compactWriteProof);
        nextSnapshot=consumeMainCompactConclusion(mainCheckpointV2,compactWriteProof,conclusion);
      }else {
        if (hasMainCheckpointV2) finishMainCheckpointV2Mutation(mainCheckpointV2);
        nextSnapshot=resourceKind === "spool" && !orderedSpool ? snapshot() : await snapshot();
      }
      verifyOwned(marker);
      const position = (number(previous.position) + 1n).toString();
      const version = (number(previous.version) + 2n).toString();
      const nextCommitment = chain(previous.commitment, operationId, operationType, position, version, nextSnapshot);
      db.prepare("INSERT INTO main.posta_freshness_log VALUES(?,?,?,?,?,?,?)").run(position, version, operationId, operationType, previous.commitment, nextSnapshot, nextCommitment);
      const changed = db.prepare("UPDATE main.posta_freshness_head SET position=?,version=?,commitment=?,snapshot=? WHERE singleton=1 AND position=? AND version=? AND commitment=? AND snapshot=?").run(position, version, nextCommitment, nextSnapshot, previous.position, previous.version, previous.commitment, previous.snapshot);
      if (changed.changes !== 1) throw new Error("external journal changed");
      verifyOwned(marker);
      db.exec("COMMIT");
      marker = undefined;
      fence();
      const confirmation = Object.freeze({ ...request, position, nextCommitment });
      const confirmed = await authority.confirm(confirmation);
      fence();
      if (confirmed?.transport !== "RESPONSE_RECEIVED") throw new Error("external confirmation uncertain");
      const observed = await authority.observe(confirmation);
      fence();
      if (observed?.transport !== "RESPONSE_RECEIVED" || observed.remoteState !== "CONFIRMED") throw new Error("external confirmation uncertain");
      // Internal sequencing result only; this is not an HTTP receipt.
      const result=Object.freeze({ confirmed: true, value, clean: false, httpAcknowledgementPermitted: false });
      if(compactWriteProof)confirmedCompactResults.set(result,{context:operational.context,decision:operational.domainDecision,scope:operational.scope,phase,head:Object.freeze({position,version,commitment:nextCommitment,snapshot:nextSnapshot}),used:false});
      return result;
    } catch {
      if (hasMainCheckpointV2) abortMainCheckpointV2Mutation(mainCheckpointV2);
      rollbackOwned(marker);
      // Even an exception before a response can mean the remote reservation
      // landed. No later write is permitted in this executor instance.
      uncertain = true;
      throw new Error(reserved ? "external commit uncertain" : "external reservation uncertain");
    } finally { busy = false; }
  }

  // Only a local rehearsal: the caller still needs separately attested backup,
  // source identity and physical fencing before any operational migration.
  async function rehearseSchema0009() {
    if (process.env.NODE_ENV === "production" || resourceKind !== "main" || process.env.SEND_ENABLED !== "false" || process.env.TEST_SEND_ENABLED !== "false") throw new Error("schema rehearsal unavailable");
    const migrations = (await loadMigrations()).filter(item => item.id <= '0009');
    const migration = migrations.at(-1);
    if (!migration || migration.id !== "0009" || migration.name !== "suppression-lookup") throw new Error("schema rehearsal unavailable");
    const env = Object.freeze({ SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" });
    return run({ db, phase: "schema-0009" }, tx => {
      if (tx.isTransaction !== true) throw new Error("schema rehearsal unavailable");
      inspectJournalledMigrationPreflight({ db, migrations, env });
      tx.prepare(SUPPRESSION_LOOKUP_SQL).run();
      tx.prepare("INSERT INTO schema_migrations(id,name,checksum,applied_at,reversible,description) VALUES(?,?,?,?,?,?)")
        .run(migration.id, migration.name, migration.checksum, new Date().toISOString(), migration.reversible ? 1 : 0, migration.description);
      inspectJournalledMigrationPostflight({ db, migrations, env });
      if (tx.isTransaction !== true) throw new Error("schema rehearsal unavailable");
      return Object.freeze({ schemaVersion: "0009", backupVerified: false, migrationAuthorized: false });
    }, schemaCapability);
  }

  async function rehearseCandidate0010() {
    if (process.env.NODE_ENV === "production" || resourceKind !== "main" || process.env.SEND_ENABLED !== "false" || process.env.TEST_SEND_ENABLED !== "false") throw new Error("schema rehearsal unavailable");
    const migrations = (await loadMigrations()).filter(item => item.id <= '0010');
    const migration = migrations.at(-1);
    if (migrations.at(-2)?.id !== '0009' || migration?.id !== '0010' || migration.name !== 'consent-suppression-guard') throw new Error("schema rehearsal unavailable");
    const env = Object.freeze({ SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" });
    return run({ db, phase:"schema-0010" }, tx => {
      inspectJournalledCandidate0010Preflight({ db, migrations, env });
      tx.prepare(CONSENT_SUPPRESSION_GUARD_SQL).run();
      tx.prepare("INSERT INTO schema_migrations(id,name,checksum,applied_at,reversible,description) VALUES(?,?,?,?,?,?)")
        .run(migration.id,migration.name,migration.checksum,new Date().toISOString(),migration.reversible ? 1 : 0,migration.description);
      inspectJournalledCandidate0010Postflight({ db, migrations, env });
      return Object.freeze({ schemaVersion:'0010', backupVerified:false, migrationAuthorized:false });
    }, schemaCapability);
  }

  // Local-only integration rehearsal. The caller supplies a synthetic provider
  // result; this method does not verify an actual provider response or send.
  async function rehearseAcceptedProvider({ tenantId, jobId, attemptId, providerId }) {
    if (process.env.NODE_ENV === 'production' || resourceKind !== 'main' || process.env.SEND_ENABLED !== 'false' || process.env.TEST_SEND_ENABLED !== 'false' || ![tenantId,jobId,attemptId].every(value=>typeof value==='string' && ID.test(value)) || typeof providerId!=='string' || !/^[\x21-\x7e]{1,200}$/.test(providerId)) throw new Error('provider rehearsal unavailable');
    return run({db,phase:'provider-completion'},tx=>{
      const attempt=tx.prepare("SELECT a.state,a.provider_id,a.finished_at,a.channel FROM maintenance_send_attempts a JOIN maintenance_operations o ON o.operation_id=a.operation_id JOIN meta m ON m.key=o.lease_key WHERE a.attempt_id=? AND a.tenant_id=? AND a.job_id=? AND o.installation_id=? AND o.kind='worker' AND o.state='open' AND m.value='worker'").get(attemptId,tenantId,jobId,installationId);
      const job=tx.prepare("SELECT status,mode,provider_id FROM jobs WHERE tenant=? AND id=?").get(tenantId,jobId);
      if (!attempt || attempt.state!=='prepared' || attempt.channel!=='worker' || attempt.provider_id!==null || attempt.finished_at!==null || !job || job.status!=='processing' || job.mode!=='ses' || job.provider_id!==null) throw new Error('provider rehearsal unavailable');
      const stamp=new Date().toISOString();
      if (tx.prepare("UPDATE maintenance_send_attempts SET state='accepted',finished_at=?,provider_id=? WHERE attempt_id=? AND tenant_id=? AND job_id=? AND state='prepared' AND provider_id IS NULL AND finished_at IS NULL").run(stamp,providerId,attemptId,tenantId,jobId).changes!==1) throw new Error('provider rehearsal unavailable');
      if (tx.prepare("UPDATE jobs SET status='accepted',provider_id=?,error=NULL WHERE tenant=? AND id=? AND status='processing' AND mode='ses' AND provider_id IS NULL").run(providerId,tenantId,jobId).changes!==1) throw new Error('provider rehearsal unavailable');
      return Object.freeze({recorded:true});
    },providerCapability);
  }

  // Synthetic-only grant for an already subscribed, unsuppressed contact.
  // It never removes a suppression or establishes consent evidence validity.
  async function rehearseConsentGrant(payload) {
    if (process.env.NODE_ENV === 'production' || process.env.SEND_ENABLED !== 'false' || process.env.TEST_SEND_ENABLED !== 'false') throw new Error('consent rehearsal unavailable');
    return applyConsentGrant(payload);
  }
  async function commitScheduleMaterialization() {
    if(!operational || !["schedule-stage","schedule-publish"].includes(operational.operationKind) || !operational.domainDecision)throw new Error("operational schedule unavailable");
    assertOperationalSupervisorScope(operational.scope,operational.context,operational.operationKind);
    return run({db,phase:operational.operationKind},tx=>applyOperationalConsentDecision(operational.context,operational.domainDecision,tx),scheduleCapability);
  }
  async function commitOwnerTest() {
    const phase = operational?.operationKind;
    if (!ownerTestKinds.includes(phase) || !operational.domainDecision) throw new Error('operational owner test unavailable');
    assertOperationalSupervisorScope(operational.scope,operational.context,phase);
    return run({db,phase}, tx => applyOperationalConsentDecision(operational.context, operational.domainDecision,tx),ownerTestCapability);
  }
  async function commitQueueOperation(){
    const phase=operational?.operationKind;
    if(!['queue-operation','queue-resume'].includes(phase)||!operational.domainDecision)throw new Error('operational queue unavailable');
    assertOperationalSupervisorScope(operational.scope,operational.context,phase);
    return run({db,phase},tx=>applyOperationalConsentDecision(operational.context,operational.domainDecision,tx),authCapability);
  }
  async function commitAuthOperation() {
    if(!operational || operational.operationKind!=='auth-session' || !operational.domainDecision)throw new Error('operational authentication unavailable');
    assertOperationalSupervisorScope(operational.scope,operational.context,'auth-session');
    return run({db,phase:'auth-session'},tx=>applyOperationalConsentDecision(operational.context,operational.domainDecision,tx),authCapability);
  }
  async function commitCampaignRevisionFixture() {
    const phase = campaignRevisionFixtureKind;
    if (!campaignRevisionFixtureEnabled() || operational?.operationKind !== phase || !operational.domainDecision) {
      throw new Error('operational campaign revision unavailable');
    }
    assertOperationalSupervisorScope(operational.scope, operational.context, phase);
    return run({db, phase}, tx => applyOperationalConsentDecision(operational.context, operational.domainDecision, tx), revisionCapability);
  }
  async function commitScheduleOperation() {
    if (!operational || operational.operationKind !== "schedule-operation" || !operational.domainDecision) throw new Error("operational schedule unavailable");
    assertOperationalSupervisorScope(operational.scope, operational.context, "schedule-operation");
    return run({ db, phase: "schedule-operation" }, tx => applyOperationalConsentDecision(operational.context, operational.domainDecision, tx), scheduleCapability);
  }
  async function commitConsentGrant(payload) {
    if (!operational || operational.operationKind !== 'consent-grant') throw new Error('operational consent unavailable');
    assertOperationalSupervisorScope(operational.scope, operational.context, 'consent-grant');
    if (operational.domainDecision) return run({ db, phase: 'consent-grant' }, tx => applyOperationalConsentDecision(operational.context, operational.domainDecision, tx), consentCapability);
    return applyConsentGrant({ ...payload, now: new Date() });
  }
  async function applyConsentGrant({ tenant, contact, purpose, actor, evidence, now }) {
    const ident = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
    if (resourceKind !== 'main' || ![tenant, contact, purpose, actor].every(ident) || typeof evidence !== 'string' || !evidence.trim() || Buffer.byteLength(evidence) > 2048 || !(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('consent rehearsal unavailable');
    const created = now.toISOString(), epoch = randomUUID(), auditId = randomUUID();
    return run({ db, phase: 'consent-grant' }, tx => {
      if (!tx.prepare('SELECT 1 FROM users WHERE id=? AND tenant=?').get(actor, tenant)) throw new Error('consent rehearsal unavailable');
      const person = tx.prepare('SELECT typeof(email) AS email_type,CAST(email AS BLOB) AS email_bytes,status,consent FROM contacts WHERE tenant=? AND id=?').get(tenant, contact);
      if (!person || person.status !== 'subscribed' || person.consent !== 1 || person.email_type !== 'text' || !(person.email_bytes instanceof Uint8Array) || person.email_bytes.length < 1 || person.email_bytes.length > 1024 || person.email_bytes.includes(0)) throw new Error('consent rehearsal unavailable');
      let email;
      try { email = new TextDecoder('utf-8', { fatal: true }).decode(person.email_bytes); } catch { throw new Error('consent rehearsal unavailable'); }
      if (!Buffer.from(email, 'utf8').equals(Buffer.from(person.email_bytes)) || tx.prepare('SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE').get(tenant, email)) throw new Error('consent rehearsal unavailable');
      tx.prepare('INSERT INTO intake_subscription_epochs VALUES(?,?,?,?,1)').run(tenant, contact, epoch, purpose);
      tx.prepare('INSERT INTO intake_consent_audit VALUES(?,?,?,?,?,?,?,?,?)').run(auditId, tenant, contact, epoch, purpose, actor, 'grant', evidence, created);
      return Object.freeze({ epochId: epoch });
    }, consentCapability);
  }

  const result = Object.freeze({ run, verifyOrderedSpoolHead, inspectGenerationHandover, inspectNewGenerationHandover, rehearseSchema0009, rehearseCandidate0010, rehearseAcceptedProvider, rehearseConsentGrant, commitConsentGrant, commitOwnerTest, commitQueueOperation, commitAuthOperation, commitScheduleOperation, commitCampaignRevisionFixture, commitScheduleMaterialization, reconcileCommitted, reconcileUncommitted, installRecoveryBarrier, status: () => Object.freeze({ clean: false, httpAcknowledgementPermitted: false, uncertain }), close() { if (!closed) closeFreshnessJournalVerifier(journalVerifier); closed = true; key.fill(0); } });
  async function withScopedGuard(guard, action, args) {
    if (closed || uncertain || busy || scopedGuard) throw new Error('external executor unavailable');
    scopedGuard = guard;
    try { return await action(...args); } finally { scopedGuard = null; }
  }
  if (resourceKind === 'main' && requireScopedGuard) {
    mainRunners.set(run, Object.freeze({ db, installationId, storeId, generationId, epochId, policyVersion, available: () => !closed && !uncertain && !busy && !scopedGuard, invoke: (guard, args) => withScopedGuard(guard, run, args) }));
    const operations = { reconcileCommitted, reconcileUncommitted, installRecoveryBarrier, rehearseAcceptedProvider, rehearseConsentGrant };
    mainExecutors.set(result, (guard, operation, args) => withScopedGuard(guard, operations[operation], args));
  }
  return result;
}
