import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMainV3Fixture, createMainV3Supervisor, createMainV3Diagnostics } from './helpers/operational-main-v3-fixture.mjs';
import { executeOperationalScheduleTick } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';
import { closeProviderDiagnosticsChannel } from '../server/intake/operational-provider-diagnostics-channel.mjs';
import { runOperationalDomainRequests } from '../server/intake/operational-domain-coordinator.mjs';
import { requestOperationalDomainOperation } from '../server/intake/operational-domain-channel.mjs';
import { domainChannelPair } from './helpers/domain-channel-pair.mjs';
import { checkpointBusinessCatalogueHashV2 } from '../server/intake/stage-revision-identity-schema-v2.mjs';
import { REVISION_IDENTITY_SCHEMA_PINS } from '../server/campaign-revision-identity-schema-compiled.mjs';
import { rebuildInstalledMainCheckpointV2, closeMainCheckpointV2 } from '../server/intake/main-checkpoint-v2.mjs';
import { openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway, computeMainCheckpointV2Gateway, beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation, pageMainCheckpointV2ReadSet } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { createMainCheckpointV2JournalHeadVerifier, authenticateMainCheckpointV2JournalHead, deriveFreshnessJournalEntryCommitment, closeFreshnessJournalVerifier } from '../server/intake/freshness-journal-verifier.mjs';

const options = { staging: true, compact: true, runtimeStatus: true, reviewedBatchSchema: true, queueControls: true, revisionIdentity: true, contacts: 1 };
const request = token => ({ operation: 'intake.unsubscribe.inspect', operationId: randomUUID(), session: '', payload: { token } });

test('effective FD7 consumes authenticated 128+1 cancel interval in exact target0018', { skip: process.platform !== 'linux' }, async () => {
  const f = await createMainV3Fixture(options);
  let context, session, diagnostics, db, rebuilt, gateway, verifier, pair, loop;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    diagnostics = createMainV3Diagnostics(context);
    for (const step of ['compact-start', 'compact-page', 'compact-activate', 'initial', 'publish'])
      assert.equal((await executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config)).value.step, step);
    closeProviderDiagnosticsChannel(diagnostics.channel); diagnostics = undefined;
    closeOperationalSupervisorSession(session); session = undefined; context.close(); context = undefined;

    db = new DatabaseSync(f.mainPath);
    const anchor = JSON.parse(readFileSync(join(f.credentialDirectory, 'posta-intake-main-anchor')));
    const key = Buffer.alloc(32, 19);
    const config = { db, ...Object.fromEntries(['installationId', 'storeId', 'generationId', 'epochId', 'policyVersion', 'maxRows', 'maxBytes'].map(name => [name, anchor[name]])), integrityKey: key, maxNodes: 100000, assertFence: () => true };
    verifier = createMainCheckpointV2JournalHeadVerifier({ db,
      ...Object.fromEntries(['installationId', 'storeId', 'generationId', 'epochId', 'policyVersion', 'maxRows', 'maxBytes', 'maxJournalEntries', 'genesis'].map(name => [name, anchor[name]])),
      integrityKey: key, resourceKind: 'main', orderedSpool: false, assertFence: () => true });
    db.exec('PRAGMA recursive_triggers=ON; BEGIN IMMEDIATE');
    const old = authenticateMainCheckpointV2JournalHead(verifier);
    rebuilt = rebuildInstalledMainCheckpointV2(config);
    gateway = openMainCheckpointV2Gateway({ ...config, expectedRoot: rebuilt.root });
    assert.equal(computeMainCheckpointV2Gateway(gateway).commitment, old.snapshot);
    assert.equal(checkpointBusinessCatalogueHashV2(db), REVISION_IDENTITY_SCHEMA_PINS.target);
    const token = db.prepare('SELECT token FROM jobs').get().token;
    const intent = db.prepare('SELECT id,tenant,campaign,actor,created_at FROM campaign_schedule_intents').get();
    const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE name='campaign_schedule_audit_no_replace'").get().sql;
    beginMainCheckpointV2Mutation(gateway, old.snapshot);
    // This fixture-only adversarial history bypasses the no-repeat trigger, then
    // restores its exact SQL before checkpoint, journal and context validation.
    db.exec('DROP TRIGGER campaign_schedule_audit_no_replace');
    const insert = db.prepare('INSERT INTO campaign_schedule_audit VALUES(?,?,?,?,?,?,?)');
    for (let i = 0; i < 129; i++) insert.run(`fd7-cancel-${String(i).padStart(3, '0')}`, intent.id, intent.tenant, intent.campaign, intent.actor, 'cancel', intent.created_at);
    db.exec(trigger);
    const snapshot = finishMainCheckpointV2Mutation(gateway).commitment;
    assert.equal(checkpointBusinessCatalogueHashV2(db), REVISION_IDENTITY_SCHEMA_PINS.target);
    const entry = { previousCommitment: old.commitment, operationId: 'fd7-adversarial-checkpoint', operationType: 'checkpoint',
      position: String(BigInt(old.position) + 1n), version: String(BigInt(old.version) + 2n), snapshot };
    const commitment = deriveFreshnessJournalEntryCommitment(verifier, entry);
    db.prepare('INSERT INTO posta_freshness_log VALUES(?,?,?,?,?,?,?)').run(entry.position, entry.version, entry.operationId, entry.operationType, entry.previousCommitment, entry.snapshot, commitment);
    db.prepare('UPDATE posta_freshness_head SET position=?,version=?,commitment=?,snapshot=?').run(entry.position, entry.version, commitment, snapshot);
    const next = authenticateMainCheckpointV2JournalHead(verifier);
    assert.deepEqual([next.position, next.version, next.commitment, next.snapshot], [entry.position, entry.version, commitment, snapshot]);
    db.exec('COMMIT; BEGIN');
    const query = { expectedGlobalRoot: snapshot, indexId: 'read_schedule_audit_v1', cells: [intent.id, 'cancel'].map(value => ({ type: 'text', value: Buffer.from(value) })), limit: 128 };
    const first = pageMainCheckpointV2ReadSet(gateway, query);
    const last = pageMainCheckpointV2ReadSet(gateway, { ...query, cursor: first.nextCursor });
    assert.equal(first.items.length, 128); assert.equal(first.rangeExhausted, false);
    assert.equal(last.items.length, 1); assert.equal(last.rangeExhausted, true); assert.equal(last.nextCursor, null);
    assert.equal(first.cardinality + last.cardinality, 129);
    assert.equal(db.prepare("SELECT count(*) n FROM posta_visible_jobs WHERE token=? AND mode IN ('smtp','ses','ses-test')").get(token).n, 0);
    db.exec('ROLLBACK'); closeMainCheckpointV2Gateway(gateway); gateway = undefined;
    closeMainCheckpointV2(rebuilt); rebuilt = undefined; closeFreshnessJournalVerifier(verifier); verifier = undefined; db.close(); db = undefined;

    f.confirmSyntheticFixtureHead(next);
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    pair = domainChannelPair(); loop = runOperationalDomainRequests(pair.coordinator, context, session).catch(() => {});
    const reserves = f.calls.filter(method => method === 'reserve').length;
    const observations = f.calls.filter(method => method === 'observeHead').length;
    const callsBefore = f.calls.length;
    const originalPrepare = DatabaseSync.prototype.prepare;
    let verifiedAuditRows = 0, result;
    DatabaseSync.prototype.prepare = function(sql, ...args) {
      if (typeof sql === 'string' && sql.includes('FROM main."campaign_schedule_audit"')) verifiedAuditRows++;
      return originalPrepare.call(this, sql, ...args);
    };
    try { result = await requestOperationalDomainOperation(pair.application, request(token)); }
    finally { DatabaseSync.prototype.prepare = originalPrepare; }
    assert.deepEqual(result, { status: 200, result: { found: false } });
    assert.equal(verifiedAuditRows, 258, '129 physical audit rows are reverified in each of two phases');
    assert.equal(f.calls.filter(method => method === 'reserve').length, reserves);
    assert.equal(f.calls.filter(method => method === 'observeHead').length, observations + 1);
    assert.deepEqual(f.calls.slice(callsBefore), ['observeHead']);
    assert.equal(JSON.stringify(result).includes(token), false);
    const unchanged = new DatabaseSync(f.mainPath, { readOnly: true });
    try {
      assert.deepEqual({ ...unchanged.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head').get() },
        { position: next.position, version: next.version, commitment: next.commitment, snapshot });
      assert.equal(unchanged.prepare("SELECT count(*) n FROM campaign_schedule_audit WHERE intent_id=? AND action='cancel'").get(intent.id).n, 129);
    } finally { unchanged.close(); }

    let secondPageRead = 0, refused;
    DatabaseSync.prototype.prepare = function(sql, ...args) {
      if (typeof sql === 'string' && sql.includes('FROM main."campaign_schedule_audit"') && ++secondPageRead === 129)
        throw new Error('synthetic second-page physical read failure');
      return originalPrepare.call(this, sql, ...args);
    };
    const observationsBeforeRefusal = f.calls.filter(method => method === 'observeHead').length;
    try { refused = await requestOperationalDomainOperation(pair.application, request(token)); }
    finally { DatabaseSync.prototype.prepare = originalPrepare; }
    assert.equal(secondPageRead, 129);
    assert.equal(refused.status, 503);
    assert.deepEqual(Object.keys(refused.result), ['error']);
    assert.equal(f.calls.filter(method => method === 'observeHead').length, observationsBeforeRefusal);
    assert.equal(f.calls.filter(method => method === 'reserve').length, reserves);
  } finally {
    pair?.close(); if (loop) await loop;
    if (gateway) closeMainCheckpointV2Gateway(gateway);
    if (rebuilt) closeMainCheckpointV2(rebuilt);
    if (verifier) closeFreshnessJournalVerifier(verifier);
    if (db) { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
    if (diagnostics) closeProviderDiagnosticsChannel(diagnostics.channel);
    if (session) closeOperationalSupervisorSession(session);
    context?.close(); await f.close();
  }
});
