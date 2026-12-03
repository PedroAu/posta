import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {computeMainCommitment} from '../server/intake/main-checkpoint.mjs';
import {prepareMainCheckpointV2Migration,openMainCheckpointV2Gateway,closeMainCheckpointV2Gateway,computeMainCheckpointV2Gateway,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {inspectOperationalSessionReadSet} from '../server/intake/operational-session-readset.mjs';
import {inspectOperationalAuthRequest} from '../server/intake/operational-auth-domain.mjs';
const anchor={tenantId:'tenant',ownerEmail:'owner@example.invalid'};
function fixture(extra=''){
 const db=new DatabaseSync(':memory:');db.exec(`BEGIN;CREATE TABLE users(id TEXT,tenant TEXT,email TEXT,name TEXT,password TEXT);CREATE TABLE tenants(id TEXT,name TEXT,demo INTEGER,settings TEXT);CREATE TABLE sessions(token TEXT,user TEXT,expires INTEGER);CREATE TABLE contacts(id TEXT);CREATE TABLE suppressions(id TEXT);CREATE TABLE jobs(id TEXT);CREATE TABLE intake_replay_applied(id TEXT);INSERT INTO tenants VALUES('tenant','Workspace',0,'{}');INSERT INTO users VALUES('actor','tenant','owner@example.invalid','Owner','private-credential');INSERT INTO sessions VALUES('legacy-token','actor',9999999999999);${extra}`);
 const target={db,installationId:'session-test',storeId:'main',generationId:'new',epochId:'epoch',policyVersion:'policy',integrityKey:Buffer.alloc(32,57),assertFence:()=>true,maxRows:1000,maxBytes:1000000,maxNodes:100000},source={...target,generationId:'old'};
 const migrated=prepareMainCheckpointV2Migration({source,target,expectedSourceCommitment:computeMainCommitment(source).commitment}),gateway=openMainCheckpointV2Gateway({...target,expectedRoot:migrated.root});
 return {db,gateway,root:()=>computeMainCheckpointV2Gateway(gateway).commitment,close(){closeMainCheckpointV2Gateway(gateway);db.close();}};
}
function read(f,token='legacy-token',root=f.root()){return inspectOperationalSessionReadSet(f.gateway,root,anchor,token,Date.now());}
function mutate(f,sql){beginMainCheckpointV2Mutation(f.gateway,f.root());f.db.exec(sql);finishMainCheckpointV2Mutation(f.gateway);}
test('indexed session projection matches legacy semantics and proves token absence without revealing credential fields',()=>{
 const f=fixture("UPDATE users SET password=X'00ff';INSERT INTO sessions VALUES('expired','actor',1),('orphan','missing',9999999999999);");
 try{for(const token of ['legacy-token','absent','expired','orphan','','with space','control\u0001']){
  const result=read(f,token),legacy=inspectOperationalAuthRequest(f.db,anchor,{operation:'auth.inspect',session:token});assert.deepEqual(result,legacy);assert.equal(JSON.stringify(result).includes('private-credential'),false);assert.equal(JSON.stringify(result).includes(token)&&token==='legacy-token',false);
 }}finally{f.close();}
});
test('indexed session rejects multiplicity in session/user/tenant including identical rows',()=>{
 for(const sql of ["INSERT INTO sessions SELECT * FROM sessions","INSERT INTO sessions VALUES('legacy-token','different',9999999999999)","INSERT INTO users SELECT * FROM users","INSERT INTO tenants SELECT * FROM tenants"]){const f=fixture(sql);try{assert.throws(()=>read(f));}finally{f.close();}}
});
test('revocation, owner/demo changes and rolled-back changes cannot reuse a stale root',()=>{
 const f=fixture();try{
  const first=f.root();assert.equal(read(f).user.id,'actor');f.db.exec('SAVEPOINT retry');mutate(f,"DELETE FROM sessions WHERE token='legacy-token'");assert.throws(()=>read(f,'legacy-token',first));assert.equal(read(f).user,null);f.db.exec('ROLLBACK TO retry; RELEASE retry');assert.equal(f.root(),first);assert.equal(read(f).user.id,'actor');
  mutate(f,"UPDATE tenants SET demo=1");assert.throws(()=>read(f),error=>error.status===403);
 }finally{f.close();}
 for(const sql of ["UPDATE users SET email='other@example.invalid'","INSERT INTO tenants VALUES('other','Other',0,'{}');UPDATE users SET tenant='other'"]){const f=fixture(sql);try{assert.throws(()=>read(f),error=>error.status===403);}finally{f.close();}}
});
test('missing catalogue indexes trigger full-audit fallback, not a false absence conclusion',()=>{
 const f=fixture('DROP TABLE tenants;');try{assert.equal(read(f),undefined);}finally{f.close();}
});
