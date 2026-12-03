import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {parseMainCheckpointSourceManifest,parseMainCheckpointMigrationPlan,parseMainCheckpointRebuildEvidence,parseMainCheckpointFinalizationEvidence,mainCheckpointSourceSchemaSha256} from '../server/intake/main-checkpoint-migration-provenance.mjs';
import {describeMainCheckpointV2MigrationPlan} from '../server/intake/main-checkpoint-v2-migration-plan.mjs';
import {createHash} from 'node:crypto';
const h='a'.repeat(64),head={position:'0',version:'0',commitment:h,snapshot:h},encode=value=>Buffer.from(JSON.stringify(value)+'\n');
const source={protocol:'POSTA_MAIN_CHECKPOINT_SOURCE_MANIFEST_V1',installationId:'i',tenantId:'t',storeId:'main',generationId:'old',epochId:'e',policyVersion:'p',sourceArtifactSha256:h,sourceArtifactSize:'4096',sourceArtifactDev:'1',sourceArtifactIno:'2',sourceKeySha256:h,sourceHead:head,sourceSchemaSha256:h};
const rebuilt={protocol:'POSTA_MAIN_CHECKPOINT_REBUILD_EVIDENCE_V1',installationId:'i',tenantId:'t',storeId:'main',sourceManifestSha256:h,sourceHead:head,targetGenerationId:'new',targetEpochId:'ne',targetPolicyVersion:'np',targetMainDev:'1',targetMainIno:'3',targetGenesisRoot:h,targetSchemaHash:h,targetIndexCatalogHash:h,sourceRebuildRoot:h,targetRebuildRoot:h};
test('provenance formats preserve exact source identity and reject ambiguous or divergent roots',()=>{
 assert.deepEqual(parseMainCheckpointSourceManifest(encode(source)),source);assert.deepEqual(parseMainCheckpointRebuildEvidence(encode(rebuilt)),rebuilt);
 for(const value of [{...source,sourceArtifactSize:4096},{...source,sourceArtifactIno:'02'},{...source,sourceArtifactSize:'0'},{...source,extra:true}])assert.throws(()=>parseMainCheckpointSourceManifest(encode(value)));
 for(const value of [{...rebuilt,sourceRebuildRoot:'b'.repeat(64)},{...rebuilt,targetRebuildRoot:'b'.repeat(64)},{...rebuilt,sourceHead:{...head,extra:true}},{...rebuilt,verified:true}])assert.throws(()=>parseMainCheckpointRebuildEvidence(encode(value)));
});
test('historical finalization only accepts bounded canonical observation envelopes, never SDK extras',()=>{
 const evidence={protocol:'POSTA_MAIN_CHECKPOINT_FINALIZATION_EVIDENCE_V1',handoverSha256:h,response:{$metadata:{httpStatusCode:200},Responses:Array.from({length:9},()=>({}))}};
 assert.deepEqual(parseMainCheckpointFinalizationEvidence(encode(evidence)),evidence);
 for(const value of [{...evidence,authorityCurrent:true},{...evidence,response:{...evidence.response,$metadata:{httpStatusCode:200,requestId:'extra'}}},{...evidence,response:{...evidence.response,Responses:[]}},{...evidence,response:{...evidence.response,Responses:Array(11).fill({})}}])assert.throws(()=>parseMainCheckpointFinalizationEvidence(encode(value)));
});
test('source schema digest requires a consistent transaction and changes with schema bytes',()=>{
 const db=new DatabaseSync(':memory:');try{
  assert.throws(()=>mainCheckpointSourceSchemaSha256(db));db.exec('BEGIN;CREATE TABLE sample(id TEXT)');const before=mainCheckpointSourceSchemaSha256(db);assert.match(before,/^[a-f0-9]{64}$/);
  db.exec('CREATE INDEX sample_id ON sample(id)');assert.notEqual(mainCheckpointSourceSchemaSha256(db),before);db.exec('ROLLBACK');
 }finally{db.close();}
});

test('V2 evidence pins exact compiled migration plan bytes while V1 rejects plan fields',()=>{
 const plan=describeMainCheckpointV2MigrationPlan({sourceSchemaVersion:'0010',now:1700000000000}),bytes=encode(plan);
 assert.deepEqual(parseMainCheckpointMigrationPlan(bytes),plan);
 const migrationPlanSha256=createHash('sha256').update(bytes).digest('hex');
 assert.notEqual(migrationPlanSha256,plan.planSha256);
 const evidence={...rebuilt,protocol:'POSTA_MAIN_CHECKPOINT_REBUILD_EVIDENCE_V2',migrationPlanSha256};
 assert.deepEqual(parseMainCheckpointRebuildEvidence(encode(evidence)),evidence);
 for(const bad of [{...rebuilt,migrationPlanSha256},{...evidence,migrationPlanSha256:'x'},{...evidence,extra:true}])assert.throws(()=>parseMainCheckpointRebuildEvidence(encode(bad)));
 for(const bad of [{...plan,now:plan.now+1},{...plan,targetSchemaVersion:'0014'},{...plan,sources:{}},{...plan,migrations:[]},{...plan,authorityVerified:true}])assert.throws(()=>parseMainCheckpointMigrationPlan(encode(bad)));
 assert.throws(()=>parseMainCheckpointMigrationPlan(Buffer.from(JSON.stringify(plan))));
 assert.throws(()=>parseMainCheckpointMigrationPlan(encode(Object.fromEntries(Object.entries(plan).reverse()))));
});
