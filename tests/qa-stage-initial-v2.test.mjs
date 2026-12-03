import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { loadMigrations } from '../server/migrations/runner.mjs';
import { populateOperationalScheduleFixture } from './helpers/operational-schedule-seed.mjs';
import { backfillCampaignRevisionCompactOffline } from '../server/campaign-revision-compact-offline.mjs';
import { operationalScheduleOperations, operationalScheduleStore } from '../server/intake/operational-schedule-domain.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { prepareMainCheckpointV2Migration, openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway, beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation, captureMainCheckpointV2ReadRoots, computeMainCheckpointV2Gateway, verifyMainCheckpointV2GatewayReadSet } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { prepareScheduleMaterializationV2, inspectScopedScheduleWriteSetV2, resolveScopedScheduleWriteStepV2, applyScheduleMaterializationV2 } from '../server/intake/schedule-materialization-v2.mjs';
import { decodeCanonicalRowV2 } from '../server/intake/schedule-index-catalogue-v2.mjs';
import { auditCampaignQueueCounters } from '../server/campaign-queue-counters.mjs';
async function createFixture({version='0017',existingPurpose=false,zeroCounter=false}={}) {
  const db = new DatabaseSync(':memory:'); let gateway;
  try {
    db.exec('PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN');
    for (const migration of (await loadMigrations()).filter(value => value.id <= version)) migration.up(db);
    db.exec('COMMIT');
    const now = Date.now(), seed = populateOperationalScheduleFixture(db, { now, contacts: 1 });
    db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)').run('legacy-qa','tenant','campaigns',JSON.stringify({name:'Legacy QA',status:'draft',sendMode:'local'}),new Date(now).toISOString());
    db.exec('BEGIN'); backfillCampaignRevisionCompactOffline(db, { now }); db.exec('COMMIT');
    const intent = operationalScheduleOperations.createRealScheduleIntent(operationalScheduleStore(db), { tenant: 'tenant', actor: 'actor', campaign: seed.campaign, ...seed.request, now });
    if(existingPurpose)db.prepare('INSERT INTO intake_revision_purpose VALUES(?,?,?,?)').run(seed.request.revision,'tenant',seed.campaign,'Cursos');
    if(zeroCounter)db.prepare('INSERT INTO campaign_queue_campaign_counts VALUES(?,?,?,0,0,0,0)').run('tenant',seed.campaign,'ses');
    const source = { db, installationId: 'installation', storeId: 'main', generationId: 'old', epochId: 'epoch', policyVersion: 'policy', integrityKey: Buffer.alloc(32, 8), maxRows: 100000, maxBytes: 100000000, assertFence: () => true }, target = { ...source, generationId: 'generation' };
    db.exec('BEGIN'); const built = prepareMainCheckpointV2Migration({ source, target, expectedSourceCommitment: computeMainCommitment(source).commitment });
    gateway = openMainCheckpointV2Gateway({ ...target, expectedRoot: built.root }); db.exec('COMMIT');
    const args = { tenant: 'tenant', intentId: intent.id, installationId: 'installation', generationId: 'generation', ownerEmail: 'owner@example.invalid', now: Date.parse(seed.request.dueAt) + 1, ready: true, sendEnabled: true, providerMode: 'ses', appUrl: 'https://posta.example.invalid', sender: 'owner@example.invalid', remaining: 10000 };
    const proof = () => ({ gateway, receipt: captureMainCheckpointV2ReadRoots(gateway, { expectedGlobalRoot: computeMainCheckpointV2Gateway(gateway).commitment }) });
    const step = () => { db.exec('BEGIN'); try { const p = proof(), plan = prepareScheduleMaterializationV2(db, args, p); beginMainCheckpointV2Mutation(gateway, computeMainCheckpointV2Gateway(gateway).commitment); const value = applyScheduleMaterializationV2(db, plan.decision, p); finishMainCheckpointV2Mutation(gateway); db.exec('COMMIT'); return value; } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; } };
    return { db, gateway, args, proof, step, close() { if (db.isTransaction) db.exec('ROLLBACK'); closeMainCheckpointV2Gateway(gateway); db.close(); } };
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); if (gateway) closeMainCheckpointV2Gateway(gateway); db.close(); throw error; }
}

const jobObject = (db, encoded) => {
  const cells = decodeCanonicalRowV2(encoded);
  return Object.fromEntries(db.prepare('PRAGMA table_info(jobs)').all().map(({ name }, index) => {
    const cell = cells[index];
    return [name, cell.type === 'null' ? null : Buffer.from(cell.value).toString()];
  }));
};

// Only normal business writes through the gateway; no capture/ledger access.
for (const collision of ['id', 'token']) test(`QA initial reproof catches a normal cross-campaign ${collision} collision and a new decision uses fresh identities`, async () => {
  const f = await createFixture();
  try {
    for (const step of ['compact-start', 'compact-page', 'compact-activate']) assert.equal(f.step().step, step);
    f.db.exec('BEGIN');
    const plan = prepareScheduleMaterializationV2(f.db, f.args, f.proof());
    assert.equal(resolveScopedScheduleWriteStepV2(plan.decision, f.gateway), 'initial');
    const oracle = inspectScopedScheduleWriteSetV2(f.db, plan.decision, f.proof());
    const proposed = jobObject(f.db, oracle.changes.find(change => change.table === 'jobs' && change.kind === 'insert').row);
    f.db.exec('ROLLBACK');
    f.db.exec('BEGIN');
    assert.deepEqual(inspectScopedScheduleWriteSetV2(f.db, plan.decision, f.proof()), oracle);
    beginMainCheckpointV2Mutation(f.gateway, computeMainCheckpointV2Gateway(f.gateway).commitment);
    f.db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,'failed','local',?,?,?,?,?,?)").run(
      collision === 'id' ? proposed.id : 'legacy-qa-job', 'tenant', 'legacy-qa', proposed.contact, proposed.email,
      'legacy body', 'legacy subject', '{}', '', collision === 'token' ? proposed.token : 'legacy-qa-token', new Date(f.args.now).toISOString(),
    );
    finishMainCheckpointV2Mutation(f.gateway); f.db.exec('COMMIT');
    f.db.exec('BEGIN');
    assert.throws(() => inspectScopedScheduleWriteSetV2(f.db, plan.decision, f.proof()), error => error.reason === 'job_conflict');
    assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_staging').get().n, 0);
    assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_auto_attempts').get().n, 0);
    const fresh = prepareScheduleMaterializationV2(f.db, f.args, f.proof());
    const newOracle = inspectScopedScheduleWriteSetV2(f.db, fresh.decision, f.proof());
    const nextJob = jobObject(f.db, newOracle.changes.find(change => change.table === 'jobs' && change.kind === 'insert').row);
    assert.notEqual(nextJob.id, proposed.id); assert.notEqual(nextJob.token, proposed.token);
    beginMainCheckpointV2Mutation(f.gateway, computeMainCheckpointV2Gateway(f.gateway).commitment);
    assert.equal(applyScheduleMaterializationV2(f.db, fresh.decision, f.proof()).count, 1);
    const next = finishMainCheckpointV2Mutation(f.gateway).commitment;
    assert.equal(verifyMainCheckpointV2GatewayReadSet(f.gateway).commitment, next);
    assert.equal(auditCampaignQueueCounters(f.db), true); f.db.exec('COMMIT');
    assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n, 2);
    assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n, 1); // Historical failed job only.
    assert.equal(f.db.prepare("SELECT count(*) n FROM posta_visible_jobs WHERE campaign='campaign'").get().n, 0);
    assert.equal(f.db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses, 0);
  } finally { f.close(); }
});

