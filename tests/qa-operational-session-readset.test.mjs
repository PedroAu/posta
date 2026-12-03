import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {computeMainCommitment} from '../server/intake/main-checkpoint.mjs';
import {
  closeMainCheckpointV2Gateway,
  computeMainCheckpointV2Gateway,
  openMainCheckpointV2Gateway,
  prepareMainCheckpointV2Migration,
} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {inspectOperationalSessionReadSet} from '../server/intake/operational-session-readset.mjs';
import {inspectOperationalAuthRequest} from '../server/intake/operational-auth-domain.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec("BEGIN; CREATE TABLE tenants(id TEXT,name TEXT,demo INTEGER,settings TEXT); CREATE TABLE users(id TEXT,tenant TEXT,email TEXT,name TEXT,password TEXT); CREATE TABLE sessions(token TEXT,user TEXT,expires INTEGER); CREATE TABLE contacts(id TEXT); CREATE TABLE suppressions(id TEXT); CREATE TABLE jobs(id TEXT); CREATE TABLE intake_replay_applied(id TEXT); INSERT INTO tenants VALUES('tenant','Workspace',0,'{}'); INSERT INTO users VALUES('actor','tenant','owner@example.invalid','Owner','synthetic-password'); INSERT INTO sessions VALUES('legacy-fixture','actor',2000000001000);");
  const target = {db,installationId:'fixture',storeId:'main',generationId:'new',epochId:'epoch',policyVersion:'policy',integrityKey:Buffer.alloc(32,25),assertFence:()=>true,maxRows:1000,maxBytes:1000000,maxNodes:100000};
  const source = {...target,generationId:'old'};
  const migration = prepareMainCheckpointV2Migration({source,target,expectedSourceCommitment:computeMainCommitment(source).commitment});
  const gateway = openMainCheckpointV2Gateway({...target,expectedRoot:migration.root});
  return {db,gateway,root:computeMainCheckpointV2Gateway(gateway).commitment,close(){closeMainCheckpointV2Gateway(gateway);db.close();}};
}

test('uma sessão que expira durante a leitura não retorna usuário', () => {
  const f = fixture();
  const originalNow = Date.now;
  const initialNow = 2000000000000;
  const anchor = {tenantId:'tenant',ownerEmail:'owner@example.invalid'};
  try {
    Date.now = () => initialNow;
    const request = {operation:'auth.inspect',session:'legacy-fixture'};
    assert.deepEqual(inspectOperationalSessionReadSet(f.gateway,f.root,anchor,request.session,initialNow),inspectOperationalAuthRequest(f.db,anchor,request,null,null,initialNow));
    Date.now = () => initialNow + 1000;
    assert.equal(inspectOperationalSessionReadSet(f.gateway,f.root,anchor,request.session,initialNow).user,null);
  } finally {
    Date.now = originalNow;
    f.close();
  }
});

test('raízes e owner divergentes recusam uma consulta sem alterar sessão existente', () => {
  const f = fixture();
  const anchor = {tenantId:'tenant',ownerEmail:'owner@example.invalid'};
  try {
    assert.throws(() => inspectOperationalSessionReadSet(f.gateway,'0'.repeat(64),anchor,'legacy-fixture',Date.now()));
    assert.throws(() => inspectOperationalSessionReadSet(f.gateway,f.root,{...anchor,ownerEmail:'other@example.invalid'},'legacy-fixture',Date.now()),error=>error.status===403);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM sessions').get().n,1);
    assert.equal(inspectOperationalSessionReadSet(f.gateway,f.root,anchor,'legacy-fixture',Date.now()).user.id,'actor');
  } finally {
    f.close();
  }
});
