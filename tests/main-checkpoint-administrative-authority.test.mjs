import assert from 'node:assert/strict';
import test from 'node:test';
import {observeMainCheckpointAdministrativeAuthorityFixture as observe} from '../scripts/main-checkpoint-administrative-authority.mjs';
import {mainCheckpointMigrationHandoverFixture,mainCheckpointHistoricalFinalizationRowsFixture} from './helpers/main-checkpoint-migration-fixture.mjs';
const env={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
test.before(()=>{process.env.NODE_ENV='test';process.env.POSTA_TEST_SLICE='1';delete process.env.AWS_LAMBDA_FUNCTION_NAME;});
test.after(()=>{for(const[key,value]of Object.entries(env))if(value===undefined)delete process.env[key];else process.env[key]=value;});
function fixture(change=()=>{}){
 const {verifiedHandover:verified}=mainCheckpointMigrationHandoverFixture({oldHead:{position:'0',version:'41',commitment:'a'.repeat(64),snapshot:'b'.repeat(64)},newRoot:'c'.repeat(64),targetKey:Buffer.alloc(32,3)});
 const p=verified.payload,table=p.table,calls=[],destroyed=[];
 const principalArn=`arn:aws:sts::${table.account}:assumed-role/posta-admin/selection`;
 const config={version:1,protocol:'POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_AUTHORITY_V1',account:table.account,region:table.region,principalArn,handoverSha256:verified.digest,authorityKeySha256:'a'.repeat(64),timeoutMs:1000};
 const anchor={installationId:p.installationId,storeId:p.storeId,generationId:p.newGenerationId,epochId:p.newEpochId,genesis:{...p.newGenesis}};
 const rows=mainCheckpointHistoricalFinalizationRowsFixture(verified);
 const tableResponse={$metadata:{httpStatusCode:200},Table:{TableName:table.tableName,TableId:table.tableId,TableArn:`arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`,TableStatus:'ACTIVE',DeletionProtectionEnabled:true,KeySchema:[{AttributeName:'pk',KeyType:'HASH'},{AttributeName:'sk',KeyType:'RANGE'}],AttributeDefinitions:[{AttributeName:'pk',AttributeType:'S'},{AttributeName:'sk',AttributeType:'S'}]}};
 const state={valid:true,calls,destroyed,config,anchor,verified};
 const sts={destroy(){destroyed.push('sts');},async send(command){calls.push(command.constructor.name);const value={$metadata:{httpStatusCode:200},Account:table.account,Arn:principalArn};change('sts',value,state);return value;}};
 const dynamo={destroy(){destroyed.push('dynamo');},async send(command){calls.push(command.constructor.name);let value;
  if(command.constructor.name==='DescribeTableCommand')value=structuredClone(tableResponse);
  else {assert.equal(command.constructor.name,'TransactGetItemsCommand');assert.equal(command.input.TransactItems.length,6);value={$metadata:{httpStatusCode:200},Responses:[4,1,3,5,0,2].map(index=>({Item:structuredClone(rows[index])}))};}
  return change(command.constructor.name,value,state)??value;
 }};
 return {...state,options:{config,anchor,verified,dynamo,sts,assertPins(){if(!state.valid)throw Error('fixture secret must not escape');return true;}}};
}
test('administrative selection observes STS and exact table/current lineage in one bounded read, no mutation',async()=>{
 const f=fixture(),result=await observe(f.options);
 assert.equal(result.remoteState,'CONFIRMED');assert.equal(result.admission,false);assert.equal(result.send,false);
 assert.deepEqual(f.calls,['GetCallerIdentityCommand','DescribeTableCommand','TransactGetItemsCommand','DescribeTableCommand']);assert.deepEqual(f.destroyed,['dynamo','sts']);
});
test('wrong principal or pin drift refuses before any authority read and sanitizes errors',async()=>{
 for(const change of [(kind,value)=>{if(kind==='sts')value.Arn+='-other';},(kind,_value,state)=>{if(kind==='sts')state.valid=false;}]){
  const f=fixture(change);await assert.rejects(observe(f.options),error=>error.message==='Checkpoint administrative authority unavailable.');assert.deepEqual(f.calls,['GetCallerIdentityCommand']);assert.deepEqual(f.destroyed,['dynamo','sts']);
 }
});
test('changed physical table after transaction, missing lineage and advanced head refuse selection',async()=>{
 const changes=[(kind,value,state)=>{if(kind==='DescribeTableCommand'&&state.calls.length===4)value.Table.TableId='changed';},(kind,value)=>{if(kind==='TransactGetItemsCommand')value.Responses[2]={};},(kind,value)=>{if(kind==='TransactGetItemsCommand')value.Responses[0].Item.position.N='1';}];
 for(const change of changes){const f=fixture(change);await assert.rejects(observe(f.options));assert.equal(f.calls.filter(name=>name==='TransactGetItemsCommand').length,1);assert.deepEqual(f.destroyed,['dynamo','sts']);}
});
test('timeout destroys both clients and never writes or repeats the uncertain read',async()=>{
 const f=fixture(kind=>kind==='TransactGetItemsCommand'?new Promise(()=>{}):undefined);f.config.timeoutMs=20;
 await assert.rejects(observe(f.options));assert.equal(f.calls.filter(name=>name==='TransactGetItemsCommand').length,1);assert.deepEqual(f.destroyed,['dynamo','sts']);
});
test('fixture injection cannot be used by a production caller',async()=>{
 const f=fixture();process.env.NODE_ENV='production';try{await assert.rejects(observe(f.options));assert.deepEqual(f.calls,[]);}finally{process.env.NODE_ENV='test';}
});
