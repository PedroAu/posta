import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {loadMigrations} from '../server/migrations/runner.mjs';
import {populateOperationalScheduleFixture} from './helpers/operational-schedule-seed.mjs';
import {backfillCampaignRevisionCompactOffline} from '../server/campaign-revision-compact-offline.mjs';
import {operationalScheduleOperations,operationalScheduleStore} from '../server/intake/operational-schedule-domain.mjs';
import {computeMainCommitment} from '../server/intake/main-checkpoint.mjs';
import {prepareMainCheckpointV2Migration,openMainCheckpointV2Gateway,closeMainCheckpointV2Gateway,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation,computeMainCheckpointV2Gateway,verifyMainCheckpointV2GatewayReadSet,captureMainCheckpointV2ReadRoots,pageMainCheckpointV2ReadSet} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {prepareScheduleMaterializationV2,applyScheduleMaterializationV2,inspectScopedScheduleWriteSetV2,resolveScopedScheduleWriteStepV2} from '../server/intake/schedule-materialization-v2.mjs';
import {canonicalRowV2} from '../server/intake/authenticated-row-multiset-v2.mjs';
import {auditCampaignRevisionIdentities} from '../server/campaign-revision-identity-audit.mjs';
const text=value=>({type:'text',value:Buffer.from(value)});
async function database(){const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN');for(const m of(await loadMigrations()).filter(row=>row.id<='0018'))m.up(db);db.exec('COMMIT');return db;}
function gatewayFor(db){
 const source={db,installationId:'installation',storeId:'main',generationId:'old',epochId:'epoch',policyVersion:'policy',integrityKey:Buffer.alloc(32,8),maxRows:100000,maxBytes:100000000,assertFence:()=>true},target={...source,generationId:'generation'};
 db.exec('BEGIN');const built=prepareMainCheckpointV2Migration({source,target,expectedSourceCommitment:computeMainCommitment(source).commitment}),gateway=openMainCheckpointV2Gateway({...target,expectedRoot:built.root});db.exec('COMMIT');return {gateway,target,root:built.root};
}
const encode=(db,table,row)=>canonicalRowV2(db.prepare(`PRAGMA table_info("${table}")`).all().map(({name})=>row[name]===null?{type:'null',value:null}:typeof row[name]==='string'?text(row[name]):{type:'integer',value:Buffer.from(String(row[name]))})).toString('hex');
const snapshot=(db,tables)=>new Map(tables.map(table=>[table,db.prepare(`SELECT * FROM "${table}"`).all().map(row=>encode(db,table,row)).sort()]));

test('A index authenticates typed bytes and absence; nullable duplicate history stays counted without becoming a NULL equality result',async()=>{
 const db=await database();let gateway;try{
  const insert=id=>db.prepare('INSERT INTO campaign_revisions(id,tenant,campaign,created_by,created_at,version_hash,audience_hash,payload,window_start,window_end) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,'tenant','campaign','actor','old','v','a','{"audience":{"eligible":[]}}','old','old');
  insert(null);insert(null);insert('42');insert(Buffer.from([0xff,0,0xc3]));
  const built=gatewayFor(db);gateway=built.gateway;db.exec('BEGIN');
  const query=cells=>pageMainCheckpointV2ReadSet(gateway,{expectedGlobalRoot:built.root,indexId:'read_revision_identity_id_v1',cells,limit:2});
  const row=query([text('42')]);assert.equal(row.complete,true);assert.equal(row.cardinality,1);assert.equal(row.items[0].count,1);assert.equal(row.items[0].cells[0].type,'text');
  const blob=query([{type:'blob',value:Buffer.from([0xff,0,0xc3])}]);assert.equal(blob.cardinality,1);assert.deepEqual(Buffer.from(blob.items[0].cells[0].value),Buffer.from([0xff,0,0xc3]));
  const missing=query([text('absent')]);assert.equal(missing.complete,true);assert.equal(missing.cardinality,0);
  assert.throws(()=>query([{type:'null',value:null}]));assert.throws(()=>query([{type:'integer',value:Buffer.from('42')}]));
  assert.throws(()=>pageMainCheckpointV2ReadSet(gateway,{expectedGlobalRoot:'0'.repeat(64),indexId:'read_revision_identity_id_v1',cells:[text('42')]}));
  assert.equal(auditCampaignRevisionIdentities(db).rows,4);assert.equal(verifyMainCheckpointV2GatewayReadSet(gateway).commitment,built.root);db.exec('ROLLBACK');
 }finally{if(db.isTransaction)db.exec('ROLLBACK');if(gateway)closeMainCheckpointV2Gateway(gateway);db.close();}
});

for(const audienceSize of [3,129])test(`0018 audience${audienceSize} matches the full-row delta oracle without querying history`,async(t)=>{
 const db=await database();let gateway;const prepare=DatabaseSync.prototype.prepare;try{
  const now=Date.now(),seed=populateOperationalScheduleFixture(db,{now,contacts:audienceSize});db.exec('BEGIN');backfillCampaignRevisionCompactOffline(db,{now});db.exec('COMMIT');
  const intent=operationalScheduleOperations.createRealScheduleIntent(operationalScheduleStore(db),{tenant:'tenant',actor:'actor',campaign:seed.campaign,...seed.request,now}),built=gatewayFor(db);gateway=built.gateway;
  const args={tenant:'tenant',intentId:intent.id,installationId:'installation',generationId:'generation',ownerEmail:'owner@example.invalid',now:Date.parse(seed.request.dueAt)+1,ready:true,sendEnabled:true,providerMode:'ses',appUrl:'https://posta.example.invalid',sender:'owner@example.invalid',remaining:10000};
  const proof=()=>({gateway,receipt:captureMainCheckpointV2ReadRoots(gateway,{expectedGlobalRoot:computeMainCheckpointV2Gateway(gateway).commitment})});
  function step(expected,rollback=false){
   db.exec('BEGIN');const root=computeMainCheckpointV2Gateway(gateway).commitment,p=proof(),plan=prepareScheduleMaterializationV2(db,args,p);assert.equal(plan.step,expected);
   let before,model;
   if(['initial','batch'].includes(expected)){
    assert.equal(resolveScopedScheduleWriteStepV2(plan.decision,gateway),expected);const oracle=inspectScopedScheduleWriteSetV2(db,plan.decision,p);
    assert.equal(oracle.changes.some(row=>['campaign_revision_identity','campaign_revisions'].includes(row.table)),false);
    before=snapshot(db,[...new Set(oracle.changes.map(row=>row.table))]);model=new Map([...before].map(([table,rows])=>[table,[...rows]]));
    for(const change of oracle.changes){const rows=model.get(change.table),value=change.row.toString('hex');if(change.kind==='insert')rows.push(value);else{const index=rows.indexOf(value);assert.notEqual(index,-1);rows.splice(index,1);}}
    for(const rows of model.values())rows.sort();
   }
   beginMainCheckpointV2Mutation(gateway,root);const value=applyScheduleMaterializationV2(db,plan.decision,p);assert.equal(value.step,expected);const next=finishMainCheckpointV2Mutation(gateway).commitment;
   if(model)assert.deepEqual(snapshot(db,[...model.keys()]),model);
   if(rollback){db.exec('ROLLBACK; BEGIN');assert.equal(computeMainCheckpointV2Gateway(gateway).commitment,root);assert.deepEqual(snapshot(db,[...before.keys()]),before);assert.throws(()=>applyScheduleMaterializationV2(db,plan.decision,proof()));db.exec('ROLLBACK');}
   else db.exec('COMMIT');return next;
  }
  for(const expected of audienceSize>128?['compact-start','compact-page','compact-page','compact-activate']:['compact-start','compact-page','compact-activate'])step(expected);
  const historicalPayloadBytes=db.prepare('SELECT length(CAST(payload AS BLOB)) n FROM campaign_revisions WHERE id=?').get(seed.request.revision).n;
  const identityBefore=db.prepare('SELECT * FROM campaign_revision_identity').all(),metrics={queries:0,maximumRowBytes:0};
  DatabaseSync.prototype.prepare=function(sql){
   assert.ok(!/\b(?:FROM|JOIN)\s+(?:main\.)?"?campaign_revisions"?\b/i.test(sql),'scoped writes must not query historical rows');
   const statement=prepare.call(this,sql);if(!sql.includes('FROM main."campaign_revision_identity" WHERE'))return statement;
   metrics.queries++;return new Proxy(statement,{get(target,key){if(key==='iterate')return function*(...params){for(const row of target.iterate(...params)){metrics.maximumRowBytes=Math.max(metrics.maximumRowBytes,Object.values(row).reduce((sum,value)=>sum+(value instanceof Uint8Array?value.byteLength:0),0));yield row;}};const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;}});
  };
  step('initial');if(audienceSize>128){step('batch',true);step('batch');}DatabaseSync.prototype.prepare=prepare;
  assert.ok(metrics.queries>=(audienceSize>128?6:3));assert.ok(metrics.maximumRowBytes>0&&metrics.maximumRowBytes<256);
  t.diagnostic(JSON.stringify({audienceSize,historicalPayloadBytes,identityQueries:metrics.queries,maximumIdentityRowBytes:metrics.maximumRowBytes}));
  assert.deepEqual(db.prepare('SELECT * FROM campaign_revision_identity').all(),identityBefore);
  db.exec('BEGIN');assert.equal(verifyMainCheckpointV2GatewayReadSet(gateway).commitment,computeMainCheckpointV2Gateway(gateway).commitment);assert.equal(auditCampaignRevisionIdentities(db).rows,1);db.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,audienceSize);assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_auto_attempts').get().n,1);
 }finally{DatabaseSync.prototype.prepare=prepare;if(db.isTransaction)db.exec('ROLLBACK');if(gateway)closeMainCheckpointV2Gateway(gateway);db.close();}
});
