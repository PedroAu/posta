import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {computeMainCommitment} from '../server/intake/main-checkpoint.mjs';
import {prepareMainCheckpointV2Migration,openMainCheckpointV2Gateway,closeMainCheckpointV2Gateway,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation,captureMainCheckpointV2ReadRoots} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {SCHEDULE_VALIDATION_ROOT_TABLES,captureScheduleValidationRoots,assertScheduleValidationRoots} from '../server/intake/schedule-validation-roots-v2.mjs';
function fixture(){
 const db=new DatabaseSync(':memory:');db.exec('BEGIN');
 for(const table of [...SCHEDULE_VALIDATION_ROOT_TABLES,'jobs','intake_replay_applied'])db.exec(table==='campaign_revision_members'?'CREATE TABLE campaign_revision_members(revision TEXT,contact TEXT,email TEXT,name TEXT,PRIMARY KEY(revision,contact))':`CREATE TABLE ${table}(id TEXT PRIMARY KEY)`);
 db.exec('CREATE TABLE campaign_schedule_intents(id TEXT PRIMARY KEY,tenant TEXT,due_at TEXT)');
 const base={db,installationId:'i',storeId:'main',generationId:'old',epochId:'e',policyVersion:'p',integrityKey:Buffer.alloc(32,9),maxRows:100,maxBytes:1000000,assertFence:()=>true};
 const expectedSourceCommitment=computeMainCommitment(base).commitment,target={...base,generationId:'new'};
 const built=prepareMainCheckpointV2Migration({source:base,target,expectedSourceCommitment}),gateway=openMainCheckpointV2Gateway({...target,expectedRoot:built.root});db.exec('COMMIT');
 return {db,gateway,root:built.root,close(){closeMainCheckpointV2Gateway(gateway);db.close();}};
}
test('current root receipt is required; persisted baseline cannot forge validation authority',()=>{
 const f=fixture();try{f.db.exec('BEGIN');const receipt=captureMainCheckpointV2ReadRoots(f.gateway,{expectedGlobalRoot:f.root}),baseline=captureScheduleValidationRoots(f.gateway,receipt);
 assert.equal(assertScheduleValidationRoots(f.gateway,receipt,baseline),true);
 assert.throws(()=>captureScheduleValidationRoots(f.gateway,{...receipt}));assert.throws(()=>assertScheduleValidationRoots({},receipt,baseline));assert.throws(()=>assertScheduleValidationRoots(f.gateway,receipt,baseline+' '));f.db.exec('ROLLBACK');assert.throws(()=>captureScheduleValidationRoots(f.gateway,receipt));
 }finally{f.close();}
});
test('independent job batches preserve dependency roots; consent dependency change invalidates baseline',()=>{
 const f=fixture();try{
 f.db.exec('BEGIN');let receipt=captureMainCheckpointV2ReadRoots(f.gateway,{expectedGlobalRoot:f.root});const baseline=captureScheduleValidationRoots(f.gateway,receipt);
 beginMainCheckpointV2Mutation(f.gateway,f.root);f.db.exec("INSERT INTO jobs VALUES('j')");let root=finishMainCheckpointV2Mutation(f.gateway).commitment;f.db.exec('COMMIT');
 f.db.exec('BEGIN');receipt=captureMainCheckpointV2ReadRoots(f.gateway,{expectedGlobalRoot:root});assert.equal(assertScheduleValidationRoots(f.gateway,receipt,baseline),true);
 beginMainCheckpointV2Mutation(f.gateway,root);f.db.exec("INSERT INTO contacts VALUES('c')");root=finishMainCheckpointV2Mutation(f.gateway).commitment;f.db.exec('COMMIT');
 f.db.exec('BEGIN');receipt=captureMainCheckpointV2ReadRoots(f.gateway,{expectedGlobalRoot:root});assert.throws(()=>assertScheduleValidationRoots(f.gateway,receipt,baseline),error=>error.reason==='validation_stale');f.db.exec('ROLLBACK');
 }finally{f.close();}
});
