// Versioned offline transformation. Source V1 is authenticated without changing
// its schema or interpreting its commitment as a V2 root. No admission issuer.
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {COMPILED_MAIN_MIGRATIONS_V2,COMPILED_MAIN_MIGRATIONS_V2_SHA256} from './main-checkpoint-migration-compiled.mjs';
import {mainCheckpointMigrationCatalogue} from './main-checkpoint-migration-catalogue.mjs';
import {backfillCampaignRevisionCompactOffline} from '../campaign-revision-compact-offline.mjs';
import {auditCampaignQueueCounters} from '../campaign-queue-counters.mjs';
import {computeMainCommitment} from './main-checkpoint.mjs';
import {inspectMainCheckpointV2Catalogue,scanMainCheckpointV2Table,rebuildInstalledMainCheckpointV2,closeMainCheckpointV2} from './main-checkpoint-v2.mjs';
import {prepareMainCheckpointV2Migration,openMainCheckpointV2Gateway,closeMainCheckpointV2Gateway} from './main-checkpoint-v2-gateway.mjs';
import {canonicalRowV2} from './authenticated-row-multiset-v2.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {requireSynchronousGuard} from './guard-result.mjs';
import {CAMPAIGN_SCHEDULE_STAGING_SQL} from '../campaign-schedule-staging-schema.mjs';
import {CAMPAIGN_QUEUE_COUNTERS_SQL} from '../campaign-queue-counters.mjs';
import {CAMPAIGN_SCHEDULE_VALIDATION_SQL} from '../campaign-schedule-validation-schema.mjs';
import {CAMPAIGN_SCHEDULE_PUBLICATION_SQL} from '../campaign-schedule-publication-schema.mjs';
import {CAMPAIGN_REVISION_COMPACT_SQL,CAMPAIGN_REVISION_VALIDATION_SQL} from '../campaign-revision-compact-schema.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const hash=/^[a-f0-9]{64}$/;
const migrations=COMPILED_MAIN_MIGRATIONS_V2.steps, versions={'0010':true,'0011':true,'0012':true};
function validateSchema(db,version){if(JSON.stringify(mainCheckpointMigrationCatalogue(db).filter(row=>!journalNames.has(row.table)))!==JSON.stringify(COMPILED_MAIN_MIGRATIONS_V2.schemas[version]))fail();}
// Digests of exact source bytes, verified against the shipped files by tests.
// A change to migration/schema/auditor requires a new sealed plan digest.
export const MAIN_MIGRATION_PLAN_V2_SOURCES=Object.freeze({
 'server/migrations/0011-schedule-staging.mjs':'388e38bd0952bc2e6118654f6906f8bf36559de6915c41e9d21cc41420d46aa3',
 'server/migrations/0012-schedule-authenticated-publication.mjs':'917353abadadde92b58c912635445cdb0a707e7ef8e278f10f66680aea0fb560',
 'server/migrations/0013-compact-approval-validation.mjs':'ca46652873cea5e3a8f55bd44a6ed88879a80c933327a136dad05289e3963346',
 'server/campaign-revision-compact.mjs':'ad60ebea5f7c67b2e68a5fa59eb73e6fb5e0293549a28194f0f94e3db78dc98a',
 'server/campaign-revision-compact-offline.mjs':'1e602d38bef9506a6639665c9ad94dbdc3eb9931cd5a3eb6e3ac11559ce93a4e',
 'server/campaign-revision-compact-schema.mjs':'25d600c3ebf0a3d85e782a5d8c4511180818b3be2166743cdbf01f5908f7d2bc',
});
const journalNames=new Set(['posta_freshness_head','posta_freshness_log']);
const fail=()=>{throw new Error('Plano de migração V2 indisponível.');};
const quote=name=>{if(typeof name!=='string'||!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name))fail();return `"${name}"`;};
function guard(db,assertFence){if(db?.isTransaction!==true)fail();requireSynchronousGuard(assertFence(),'Plano de migração V2 indisponível.');}
export function describeMainCheckpointV2MigrationPlan(input){
 const {sourceSchemaVersion,now}=capturePlainData(input,['sourceSchemaVersion','now']);
 if(!Object.hasOwn(versions,sourceSchemaVersion)||!Number.isSafeInteger(now)||!Number.isFinite(new Date(now).getTime()))fail();
 const body={version:2,protocol:'POSTA_MAIN_MIGRATION_PLAN_V2',sourceSchemaVersion,targetSchemaVersion:'0013',now,appliedAt:new Date(now).toISOString(),
  migrations:migrations.filter(m=>m.id>sourceSchemaVersion).map(m=>({id:m.id,sha256:MAIN_MIGRATION_PLAN_V2_SOURCES[`server/migrations/${m.id}-${m.name}.mjs`]})),sources:MAIN_MIGRATION_PLAN_V2_SOURCES};
 body.schemaSqlSha256=sha(JSON.stringify([CAMPAIGN_SCHEDULE_STAGING_SQL,CAMPAIGN_QUEUE_COUNTERS_SQL,CAMPAIGN_SCHEDULE_VALIDATION_SQL,CAMPAIGN_SCHEDULE_PUBLICATION_SQL,CAMPAIGN_REVISION_COMPACT_SQL,CAMPAIGN_REVISION_VALIDATION_SQL]));
 body.compiledPlanSha256=COMPILED_MAIN_MIGRATIONS_V2_SHA256;
 return Object.freeze({...body,planSha256:sha(JSON.stringify(body))});
}
function planFor(input){
 const value=capturePlainData(input,['version','protocol','sourceSchemaVersion','targetSchemaVersion','now','appliedAt','migrations','sources','schemaSqlSha256','compiledPlanSha256','planSha256']);
 const expected=describeMainCheckpointV2MigrationPlan({sourceSchemaVersion:value.sourceSchemaVersion,now:value.now});
 if(Object.keys(value).length!==Object.keys(expected).length)fail();
 for(const key of Object.keys(expected).filter(k=>!['migrations','sources'].includes(k)))if(value[key]!==expected[key])fail();
 const sources=capturePlainData(value.sources,Object.keys(expected.sources));
 if(Object.keys(sources).length!==Object.keys(expected.sources).length||Object.keys(sources).some(key=>sources[key]!==expected.sources[key]))fail();
 if(!Array.isArray(value.migrations)||value.migrations.length!==expected.migrations.length)fail();
 for(let i=0;i<expected.migrations.length;i++){
  const descriptor=Object.getOwnPropertyDescriptor(value.migrations,String(i));if(!descriptor||!('value' in descriptor))fail();
  const step=capturePlainData(descriptor.value,['id','sha256']);
  if(Object.keys(step).length!==2||step.id!==expected.migrations[i].id||step.sha256!==expected.migrations[i].sha256)fail();
 }
 return expected;
}
function schema(db,journals=true){
 return db.prepare('SELECT type,name,tbl_name,sql,CAST(sql AS BLOB) raw FROM main.sqlite_schema ORDER BY CAST(type AS BLOB),CAST(name AS BLOB),CAST(tbl_name AS BLOB),CAST(sql AS BLOB)').all()
  .filter(row=>journals||!journalNames.has(row.tbl_name));
}
function rowBag(db,name){
 const columns=db.prepare(`PRAGMA main.table_xinfo(${quote(name)})`).all();
 return [...scanMainCheckpointV2Table(db,{name,columns})].map(row=>row.toString('hex')).sort();
}
function equalRows(a,b,name){if(JSON.stringify(rowBag(a,name))!==JSON.stringify(rowBag(b,name)))fail();}
function copyTable(source,copy,name){
 const columns=source.prepare(`PRAGMA main.table_xinfo(${quote(name)})`).all().filter(c=>c.hidden===0);
 const fields=columns.map(c=>quote(c.name));
 const sql=`SELECT ${fields.flatMap((c,i)=>[`typeof(${c}) t${i}`,`CAST(${c} AS BLOB) v${i}`]).join(',')} FROM ${quote(name)} NOT INDEXED`;
 for(const row of source.prepare(sql).iterate()){
  const values=[],expressions=[];
  columns.forEach((_,i)=>{
   const type=row[`t${i}`],bytes=row[`v${i}`];
   if(type==='null'){expressions.push('NULL');return;}
   if(!(bytes instanceof Uint8Array))fail();
   if(type==='integer'){expressions.push('?');values.push(BigInt(Buffer.from(bytes).toString('ascii')));}
   else if(type==='text'||type==='blob'){expressions.push(type==='text'?'CAST(? AS TEXT)':'?');values.push(Buffer.from(bytes));}
   else fail();
  });
  copy.prepare(`INSERT INTO ${quote(name)}(${fields.join(',')}) VALUES(${expressions.join(',')})`).run(...values);
 }
 equalRows(source,copy,name);
}
function cloneBusiness(source,assertFence){
 const copy=new DatabaseSync(':memory:');
 try{
  copy.exec('PRAGMA foreign_keys=OFF; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN');
  const entries=schema(source,false);
  for(const row of entries.filter(r=>r.type==='table')){guard(source,assertFence);quote(row.name);if(typeof row.sql!=='string'||!Buffer.from(row.sql).equals(row.raw))fail();copy.exec(row.sql);}
  for(const row of entries.filter(r=>r.type==='table')){guard(source,assertFence);copyTable(source,copy,row.name);}
  for(const row of entries.filter(r=>r.type!=='table'&&r.sql!==null)){guard(source,assertFence);if(!Buffer.from(row.sql).equals(row.raw))fail();copy.exec(row.sql);}
  if(JSON.stringify(schema(copy,false))!==JSON.stringify(entries))fail();
  return copy;
 }catch(error){copy.close();throw error;}
}
function assertLedgerVersion(db,version){
 const rows=db.prepare('SELECT id FROM schema_migrations ORDER BY CAST(id AS BLOB)').all();
 if(!rows.length||rows.at(-1).id!==version||rows.some(r=>typeof r.id!=='string'||!/^00(?:0[1-9]|1[0-2])$/.test(r.id)))fail();
}
function applySteps(db,plan,assertFence){
 assertLedgerVersion(db,plan.sourceSchemaVersion);
 for(const migration of migrations.filter(m=>m.id>plan.sourceSchemaVersion)){
  guard(db,assertFence);for(const sql of migration.statements)db.exec(sql);validateSchema(db,migration.id);
  db.prepare('INSERT INTO schema_migrations VALUES(?,?,?,?,?,?)').run(migration.id,migration.name,
   MAIN_MIGRATION_PLAN_V2_SOURCES[`server/migrations/${migration.id}-${migration.name}.mjs`],plan.appliedAt,migration.reversible?1:0,migration.description);
 }
 guard(db,assertFence);auditCampaignQueueCounters(db);
 const result=backfillCampaignRevisionCompactOffline(db,{now:plan.now});guard(db,assertFence);return result;
}
export function applyMainCheckpointV2MigrationPlan(db,input,{assertFence}={}){
 const plan=planFor(input);guard(db,assertFence);
 const reference=cloneBusiness(db,assertFence);
 try{
  validateSchema(reference,plan.sourceSchemaVersion);assertLedgerVersion(reference,plan.sourceSchemaVersion);
  if(plan.sourceSchemaVersion==='0010'&&reference.prepare("SELECT 1 FROM jobs WHERE status='staged' LIMIT 1").get())fail();
  // Exact replay pins trigger replacements, additions and derived rows. It is
  // not a caller-supplied schema allowlist or a prefix-based exclusion.
  const expected=applySteps(reference,plan,()=>{guard(db,assertFence);return true;});validateSchema(reference,'0013');
  db.exec('SAVEPOINT posta_migration_plan_v2');
  try{
   const actual=applySteps(db,plan,assertFence);
   if(JSON.stringify(schema(db,false))!==JSON.stringify(schema(reference,false))||JSON.stringify(actual)!==JSON.stringify(expected))fail();
   for(const table of schema(reference,false).filter(r=>r.type==='table')){guard(db,assertFence);equalRows(db,reference,table.name);}
   db.exec('RELEASE posta_migration_plan_v2');
   return Object.freeze({version:2,protocol:'POSTA_MAIN_MIGRATION_APPLIED_V2',planSha256:plan.planSha256,backfill:actual,authorityVerified:false,activationPermitted:false});
  }catch(error){db.exec('ROLLBACK TO posta_migration_plan_v2; RELEASE posta_migration_plan_v2');throw error;}
 }finally{reference.close();}
}
function preserveOldRows(source,reference,plan){
 for(const table of schema(source,false).filter(r=>r.type==='table')){
  if(table.name!=='schema_migrations'){equalRows(source,reference,table.name);continue;}
  const old=rowBag(source,table.name),all=rowBag(reference,table.name);
  const extra=migrations.filter(m=>m.id>plan.sourceSchemaVersion).map(m=>canonicalRowV2([
   ...[m.id,m.name,MAIN_MIGRATION_PLAN_V2_SOURCES[`server/migrations/${m.id}-${m.name}.mjs`],plan.appliedAt].map(value=>({type:'text',value:Buffer.from(value)})),
   {type:'integer',value:Buffer.from(m.reversible?'1':'0')},{type:'text',value:Buffer.from(m.description)}]).toString('hex'));
  if(JSON.stringify([...old,...extra].sort())!==JSON.stringify(all))fail();
 }
}
export function rebuildMainCheckpointV2PlannedSourceProjection({source,target,expectedSourceCommitment,expectedGenesisRoot,plan:input}){
 const plan=planFor(input);guard(source.db,source.assertFence);guard(target.db,target.assertFence);
 if(source.db===target.db||source.installationId!==target.installationId||source.storeId!==target.storeId||source.generationId===target.generationId||
  typeof expectedSourceCommitment!=='string'||!hash.test(expectedSourceCommitment)||typeof expectedGenesisRoot!=='string'||!hash.test(expectedGenesisRoot))fail();
 if(computeMainCommitment(source).commitment!==expectedSourceCommitment)fail();
 const fence=()=>{guard(source.db,source.assertFence);guard(target.db,target.assertFence);return true;};
 const reference=cloneBusiness(source.db,fence);
 try{
  applyMainCheckpointV2MigrationPlan(reference,plan,{assertFence:fence});preserveOldRows(source.db,reference,plan);
  // Journal layout/history is copied exactly after business-schema validation;
  // journal authentication and new-generation initialization remain separate.
  const journals=schema(source.db).filter(r=>journalNames.has(r.tbl_name));
  for(const row of journals.filter(r=>r.type==='table')){reference.exec(row.sql);copyTable(source.db,reference,row.name);}
  for(const row of journals.filter(r=>r.type!=='table'&&r.sql!==null))reference.exec(row.sql);
  const projectedSource={...source,db:reference,assertFence:fence},projectedTarget={...target,db:reference,assertFence:fence};
  const built=prepareMainCheckpointV2Migration({source:projectedSource,target:projectedTarget,expectedSourceCommitment:computeMainCommitment(projectedSource).commitment});
  const targetCatalogue=inspectMainCheckpointV2Catalogue(target,true);
  if(built.root!==expectedGenesisRoot||built.schema!==targetCatalogue.schema)fail();
  fence();if(computeMainCommitment(source).commitment!==expectedSourceCommitment)fail();
  return Object.freeze({version:2,protocol:'POSTA_MAIN_MIGRATION_REBUILD_EVIDENCE_V2',planSha256:plan.planSha256,
   sourceCommitment:expectedSourceCommitment,sourceRebuildRoot:built.root,schemaHash:built.schema,indexCatalogHash:built.indexCatalogHash,
   authorityVerified:false,activationPermitted:false});
 }finally{reference.close();}
}
export function verifyMainCheckpointV2PlannedMigrationCopy(options){
 const evidence=rebuildMainCheckpointV2PlannedSourceProjection(options),rebuilt=rebuildInstalledMainCheckpointV2(options.target);let gateway;
 try{
  if(rebuilt.root!==options.expectedGenesisRoot||rebuilt.schema!==evidence.schemaHash||rebuilt.indexState.catalogHash!==evidence.indexCatalogHash)fail();
  gateway=openMainCheckpointV2Gateway({...options.target,expectedRoot:rebuilt.root});
  guard(options.source.db,options.source.assertFence);guard(options.target.db,options.target.assertFence);
  return Object.freeze({...evidence,targetRebuildRoot:rebuilt.root});
 }finally{closeMainCheckpointV2Gateway(gateway);closeMainCheckpointV2(rebuilt);}
}
