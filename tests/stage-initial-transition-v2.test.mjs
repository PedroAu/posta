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
import { canonicalRowV2 } from '../server/intake/authenticated-row-multiset-v2.mjs';
import { auditCampaignQueueCounters } from '../server/campaign-queue-counters.mjs';
async function createFixture({version='0017',existingPurpose=false,zeroCounter=false}={}) {
  const db = new DatabaseSync(':memory:'); let gateway;
  try {
    db.exec('PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN');
    for (const migration of (await loadMigrations()).filter(value => value.id <= version)) migration.up(db);
    db.exec('COMMIT');
    const now = Date.now(), seed = populateOperationalScheduleFixture(db, { now, contacts: 3 });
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

// Compare only normal application rows, never capture/ledger internals.
const encode = (db, table, row) => canonicalRowV2(db.prepare(`PRAGMA table_info("${table}")`).all().map(({ name }) => {
  const value = row[name]; return value === null ? { type: 'null', value: null } : typeof value === 'string' ? { type: 'text', value: Buffer.from(value) } : { type: 'integer', value: Buffer.from(String(value)) };
})).toString('hex');
const snapshot = (db, tables) => new Map(tables.map(table => [table, db.prepare(`SELECT * FROM "${table}"`).all().map(row => encode(db, table, row)).sort()]));

for(const existingPurpose of [false,true])for(const zeroCounter of [false,true])test(`initial oracle, rollback and rebuild; mapped=${existingPurpose}, existing zero counter=${zeroCounter}`,async()=>{
 const f=await createFixture({existingPurpose,zeroCounter});
 try{
  for(const step of ['compact-start','compact-page','compact-activate'])assert.equal(f.step().step,step);
  f.db.exec('BEGIN');const root=computeMainCheckpointV2Gateway(f.gateway).commitment,plan=prepareScheduleMaterializationV2(f.db,f.args,f.proof());
  assert.equal(plan.step,'initial');assert.equal(resolveScopedScheduleWriteStepV2(plan.decision,f.gateway),'initial');
  const oracle=inspectScopedScheduleWriteSetV2(f.db,plan.decision,f.proof());
  assert.equal(oracle.changes.filter(x=>x.table==='intake_revision_purpose').length,existingPurpose?0:1);
  assert.equal(oracle.changes.filter(x=>x.table==='campaign_queue_campaign_counts').length,zeroCounter?6:7);
  const tables=[...new Set(oracle.changes.map(change=>change.table))],before=snapshot(f.db,tables);
  const model=new Map([...before].map(([table,rows])=>[table,[...rows]]));
  for(const change of oracle.changes){const rows=model.get(change.table),row=change.row.toString('hex');if(change.kind==='insert')rows.push(row);else{const index=rows.indexOf(row);assert.notEqual(index,-1);rows.splice(index,1);}}
  for(const rows of model.values())rows.sort();
  beginMainCheckpointV2Mutation(f.gateway,root);assert.equal(applyScheduleMaterializationV2(f.db,plan.decision,f.proof()).count,3);
  assert.deepEqual(snapshot(f.db,tables),model);
  const next=finishMainCheckpointV2Mutation(f.gateway).commitment;
  assert.equal(verifyMainCheckpointV2GatewayReadSet(f.gateway).commitment,next);assert.equal(auditCampaignQueueCounters(f.db),true);
  assert.equal(f.db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
  f.db.exec('ROLLBACK');assert.deepEqual(snapshot(f.db,tables),before);
  f.db.exec('BEGIN');assert.equal(computeMainCheckpointV2Gateway(f.gateway).commitment,root);
  assert.throws(()=>inspectScopedScheduleWriteSetV2(f.db,plan.decision,f.proof()));f.db.exec('ROLLBACK');
  assert.equal(f.step().step,'initial');assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n,3);
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_auto_attempts').get().n,1);
 }finally{f.close();}
});

test('a prior legitimate automatic attempt blocks a new initial decision without changing jobs',async()=>{
 const f=await createFixture();try{
  for(let index=0;index<3;index++)f.step();
  f.db.exec('BEGIN');beginMainCheckpointV2Mutation(f.gateway,computeMainCheckpointV2Gateway(f.gateway).commitment);
  const intent=f.db.prepare('SELECT * FROM campaign_schedule_intents WHERE id=?').get(f.args.intentId);
  f.db.prepare('INSERT INTO campaign_schedule_auto_attempts VALUES(?,?,?,?)').run(intent.id,intent.tenant,intent.campaign,new Date(f.args.now).toISOString());
  finishMainCheckpointV2Mutation(f.gateway);f.db.exec('COMMIT; BEGIN');
  assert.throws(()=>prepareScheduleMaterializationV2(f.db,f.args,f.proof()),{reason:'initial_conflict'});
  assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n,0);assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_auto_attempts').get().n,1);f.db.exec('ROLLBACK');
 }finally{f.close();}
});

