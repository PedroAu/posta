import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_SCHEMA_SQL } from '../server/migrations/0001-current-schema.mjs';
import { APPROVAL_SCHEMA_SQL } from '../server/migrations/0002-campaign-approval.mjs';
import { SNS_IDENTITY_SCHEMA_SQL } from '../server/migrations/0003-sns-event-identity.mjs';
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from '../server/migrations/0004-maintenance-attribution.mjs';
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from '../server/migrations/0005-campaign-schedule-intents.mjs';
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from '../server/migrations/0006-schedule-operation-reconciliation.mjs';
import { QUEUE_RECONCILIATION_SCHEMA_SQL } from '../server/migrations/0007-queue-reconciliation.mjs';
import { CONSENT_LEDGER_SCHEMA_SQL } from '../server/consent-ledger.mjs';
import { SUPPRESSION_LOOKUP_SQL } from '../server/migrations/0009-suppression-lookup.mjs';
import { CONSENT_SUPPRESSION_GUARD_SQL } from '../server/migrations/0010-consent-suppression-guard.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { createAsyncCommitExecutor, FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';

test('synthetic accepted-provider completion respects the full 0010 schema and journal', async () => {
  const db=new DatabaseSync(':memory:');
  const oldSend=process.env.SEND_ENABLED,oldTest=process.env.TEST_SEND_ENABLED;
  let executor;
  try {
    process.env.SEND_ENABLED='false'; process.env.TEST_SEND_ENABLED='false';
    db.exec('PRAGMA foreign_keys=ON');
    db.exec(CURRENT_SCHEMA_SQL+APPROVAL_SCHEMA_SQL+SNS_IDENTITY_SCHEMA_SQL+MAINTENANCE_ATTRIBUTION_SCHEMA_SQL+CAMPAIGN_SCHEDULE_SCHEMA_SQL+SCHEDULE_OPERATIONS_SCHEMA_SQL+QUEUE_RECONCILIATION_SCHEMA_SQL+CONSENT_LEDGER_SCHEMA_SQL+SUPPRESSION_LOOKUP_SQL+CONSENT_SUPPRESSION_GUARD_SQL);
    const op='00000000-0000-4000-8000-000000000001', attempt='10000000-0000-4000-8000-000000000001';
    const started=new Date(Date.now()-60000).toISOString();
    db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('t','fixture',0,'{}');
    db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,error,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('j','t','campaign','contact','person@example.invalid','processing','ses','','','','','token','old-error',started);
    db.prepare('INSERT INTO maintenance_operations VALUES(?,?,?,?,?,?,?,?,?,?)').run(op,`posta_maintenance_lease:${op}`,'worker','install','instance','host','boot',started,null,'open');
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(`posta_maintenance_lease:${op}`,'worker');
    db.prepare('INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)').run(attempt,op,'t','j','worker',started,null,'prepared',null);
    db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log}; BEGIN`);
    const identity={installationId:'install',storeId:'main',generationId:'g',epochId:'e',policyVersion:'p'};
    const options={db,...identity,integrityKey:Buffer.alloc(32,7),assertFence:()=>true,maxRows:10000,maxBytes:5000000};
    const snapshot=computeMainCommitment(options).commitment; db.exec('ROLLBACK');
    const genesis={position:'0',version:'0',commitment:'a'.repeat(64),snapshot};
    db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position,genesis.version,genesis.commitment,genesis.snapshot);
    const state={...genesis,state:'CONFIRMED'};
    const authority={
      async reserve(r) { if(state.state!=='CONFIRMED'||state.version!==r.expectedVersion||state.position!==r.previousPosition||state.commitment!==r.previousCommitment) return {transport:'UNKNOWN'}; state.state='PREPARED'; state.operationId=r.operationId; return {transport:'RESPONSE_RECEIVED'}; },
      async confirm(r) { if(state.state!=='PREPARED'||state.operationId!==r.operationId) return {transport:'UNKNOWN'}; Object.assign(state,{state:'CONFIRMED',position:r.position,version:(BigInt(r.expectedVersion)+2n).toString(),commitment:r.nextCommitment}); return {transport:'RESPONSE_RECEIVED'}; },
      async observe(r) { return {transport:'RESPONSE_RECEIVED',remoteState:state.state==='PREPARED'&&state.operationId===r.operationId?'PREPARED':state.state==='CONFIRMED'&&state.commitment===r.nextCommitment?'CONFIRMED':'UNCERTAIN'}; },
    };
    executor=createAsyncCommitExecutor({...options,authority,genesis,maxJournalEntries:20,resourceKind:'main'});
    const result=await executor.rehearseAcceptedProvider({tenantId:'t',jobId:'j',attemptId:attempt,providerId:'provider-id'});
    assert.deepEqual(result.value,{recorded:true}); assert.equal(result.httpAcknowledgementPermitted,false);
    const job=db.prepare('SELECT status,provider_id,error FROM jobs WHERE id=?').get('j');
    assert.deepEqual({...job},{status:'accepted',provider_id:'provider-id',error:null});
    const row=db.prepare('SELECT state,provider_id,finished_at FROM maintenance_send_attempts WHERE attempt_id=?').get(attempt);
    assert.equal(row.state,'accepted'); assert.equal(row.provider_id,'provider-id'); assert.ok(row.finished_at>=started);
    assert.equal(db.prepare("SELECT count(*) n FROM posta_freshness_log WHERE operation_type='provider-completion'").get().n,1);
  } finally {
    executor?.close(); db.close();
    if(oldSend===undefined) delete process.env.SEND_ENABLED; else process.env.SEND_ENABLED=oldSend;
    if(oldTest===undefined) delete process.env.TEST_SEND_ENABLED; else process.env.TEST_SEND_ENABLED=oldTest;
  }
});
