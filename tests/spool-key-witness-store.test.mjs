import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpoolKeyReservationFixture as fixture } from './helpers/spool-key-reservation-fixture.mjs';
import { buildOperationalSpoolKeyReservation as build } from '../server/intake/operational-spool-key-reservation.mjs';
import { provisionSpoolKeyWitnessStore as provision, openSpoolKeyWitnessStore as open } from '../server/intake/spool-key-witness-store.mjs';
import { beginOperationalSpoolKeyWitnessObservation as begin, finishOperationalSpoolKeyWitnessObservation as finish, operationalSpoolKeyWitnessPinsBytes } from '../server/intake/operational-spool-key-witness.mjs';

function scenario() {
  const signer=generateKeyPairSync('ed25519');
  const pins={authorityDomainId:'fixture-domain',objectId:'global-registry',witnessId:'independent',observerKeyId:'issuer',signingKeySha256:createHash('sha256').update(signer.publicKey.export({type:'spki',format:'der'})).digest('hex')};
  const witnessPinsSha256=createHash('sha256').update(operationalSpoolKeyWitnessPinsBytes(pins)).digest('hex');
  const first=fixture({witnessPinsSha256}), a=build(first.input);
  const second=fixture({pair:first.pair,installationId:'second',operationId:'00000000-0000-4000-8000-000000000002',globalHead:a.nextGlobalHead,witnessPinsSha256}), b=build(second.input);
  const rows=new Map(); for(const row of [...a.expectedItems,...b.expectedItems]) rows.set(row.pk.S+'\0'+row.sk.S,row);
  const config={protocol:'POSTA_SPOOL_KEY_WITNESS_STATE_V1',...pins,root:first.input.root,table:first.input.table,initialGlobalHead:first.input.globalHead};
  return {first,a,b,signer,pins,config,snapshot:{currentGlobalHead:b.nextGlobalHead,items:[...rows.values()]},begin(head=b.nextGlobalHead){return begin({pins,publicKey:signer.publicKey,expectedHead:head,timeoutMs:5000});}};
}
function verify(f,handle,bytes) {
  const now=Date.now(); const result=finish(handle,bytes,{lowerMs:now,upperMs:now+1});
  assert.equal(result.signatureVerified,true);assert.equal(result.authorityCurrent,false);return result;
}

test('explicit provisioning and full index audit precede durable monotonic signed observation',()=>{
  const f=scenario(),db=new DatabaseSync(':memory:');
  try{
    assert.throws(()=>open(db,f.config,f.first.pair.publicKey,f.signer.privateKey));
    provision(db,f.config,f.first.pair.publicKey,f.signer.privateKey);
    assert.throws(()=>provision(db,f.config,f.first.pair.publicKey,f.signer.privateKey));
    const witness=open(db,f.config,f.first.pair.publicKey,f.signer.privateKey), handle=f.begin();
    verify(f,handle,witness.observe(handle.request,f.snapshot));
    assert.equal(db.prepare('SELECT version FROM spool_key_witness_head').get().version,'2');
    assert.equal(db.prepare('SELECT count(*) AS n FROM spool_key_witness_history').get().n,2);
    const retry=f.begin();verify(f,retry,witness.observe(retry.request,f.snapshot));
    assert.equal(db.prepare('SELECT count(*) AS n FROM spool_key_witness_history').get().n,2);
    witness.close();assert.throws(()=>witness.observe(f.begin().request,f.snapshot));
  }finally{db.close();}
});

test('partial restore, rollback, alternate same-version branch and spoofed observer cannot be signed',()=>{
  const f=scenario(),db=new DatabaseSync(':memory:');
  try{
    provision(db,f.config,f.first.pair.publicKey,f.signer.privateKey);
    const witness=open(db,f.config,f.first.pair.publicKey,f.signer.privateKey);
    const missing={...f.snapshot,items:f.snapshot.items.filter(row=>!row.sk.S.startsWith('MATERIAL#'))};
    assert.throws(()=>witness.observe(f.begin().request,missing));
    assert.equal(db.prepare('SELECT version FROM spool_key_witness_head').get().version,'0');
    witness.observe(f.begin().request,f.snapshot);
    assert.throws(()=>witness.observe(f.begin(f.a.nextGlobalHead).request,{currentGlobalHead:f.a.nextGlobalHead,items:f.a.expectedItems}));
    assert.throws(()=>witness.observe({...f.begin().request,observerKeyId:'other'},f.snapshot));
    assert.throws(()=>witness.observe(f.begin().request,{...f.snapshot,currentGlobalHead:{version:'2',digest:'f'.repeat(64)}}));
    db.prepare("UPDATE spool_key_witness_history SET previous_digest=? WHERE version='2'").run('0'.repeat(64));
    assert.throws(()=>open(db,f.config,f.first.pair.publicKey,f.signer.privateKey));
  }finally{db.close();}
});

test('failed durable update rolls back without a signature, and hostile array hooks are never invoked',()=>{
  const f=scenario(),db=new DatabaseSync(':memory:');
  try{
    provision(db,f.config,f.first.pair.publicKey,f.signer.privateKey);
    const witness=open(db,f.config,f.first.pair.publicKey,f.signer.privateKey);let invoked=0;
    const poisoned=[...f.snapshot.items];Object.defineProperty(poisoned,'0',{get(){invoked++;throw Error('unexpected');}});
    assert.throws(()=>witness.observe(f.begin().request,{...f.snapshot,items:poisoned}));assert.equal(invoked,0);
    db.exec('PRAGMA query_only=ON');assert.throws(()=>witness.observe(f.begin().request,f.snapshot));
    db.exec('PRAGMA query_only=OFF');assert.equal(db.prepare('SELECT version FROM spool_key_witness_head').get().version,'0');
    const handle=f.begin();verify(f,handle,witness.observe(handle.request,f.snapshot));
  }finally{db.close();}
});

test('a fully signed alternative chain cannot cross the persisted floor and extra schema is refused',()=>{
  const f=scenario(),db=new DatabaseSync(':memory:');
  try{
    provision(db,f.config,f.first.pair.publicKey,f.signer.privateKey);
    const witness=open(db,f.config,f.first.pair.publicKey,f.signer.privateKey);
    witness.observe(f.begin().request,f.snapshot);
    const options={pair:f.first.pair,witnessPinsSha256:f.config.root.witnessPinsSha256};
    const fork=fixture({...options,installationId:'fork',operationId:'00000000-0000-4000-8000-000000000003',globalHead:f.a.nextGlobalHead});
    const forkPlan=build(fork.input);
    const later=fixture({...options,installationId:'later',operationId:'00000000-0000-4000-8000-000000000004',globalHead:forkPlan.nextGlobalHead});
    const laterPlan=build(later.input),rows=new Map();
    for(const row of [...f.a.expectedItems,...forkPlan.expectedItems,...laterPlan.expectedItems]) rows.set(row.pk.S+'\0'+row.sk.S,row);
    assert.throws(()=>witness.observe(f.begin(laterPlan.nextGlobalHead).request,{currentGlobalHead:laterPlan.nextGlobalHead,items:[...rows.values()]}));
    assert.equal(db.prepare('SELECT version FROM spool_key_witness_head').get().version,'2');
    db.exec('CREATE TRIGGER unexpected AFTER UPDATE ON spool_key_witness_head BEGIN DELETE FROM spool_key_witness_history; END');
    assert.throws(()=>open(db,f.config,f.first.pair.publicKey,f.signer.privateKey));
    assert.throws(()=>witness.observe(f.begin().request,f.snapshot));
  }finally{db.close();}
});

test('lost response after durable commit survives a fresh process and never signs an older head',()=>{
  const f=scenario(),directory=mkdtempSync(join(tmpdir(),'posta-witness-')),path=join(directory,'witness.sqlite');
  const db=new DatabaseSync(path);
  try{
    provision(db,f.config,f.first.pair.publicKey,f.signer.privateKey);
    open(db,f.config,f.first.pair.publicKey,f.signer.privateKey).observe(f.begin().request,f.snapshot); // Response deliberately lost.
    db.close();const handle=f.begin();
    const script=`import {readFileSync} from 'node:fs';import {DatabaseSync} from 'node:sqlite';import {createPublicKey,createPrivateKey} from 'node:crypto';import {openSpoolKeyWitnessStore} from './server/intake/spool-key-witness-store.mjs';const v=JSON.parse(readFileSync(0,'utf8')),db=new DatabaseSync(v.path);try{const w=openSpoolKeyWitnessStore(db,v.config,createPublicKey(v.admin),createPrivateKey(v.signer));let refused=false;try{w.observe(v.request,v.old)}catch{refused=true}if(!refused)throw Error('rollback');process.stdout.write(w.observe(v.request,v.snapshot));}finally{db.close()}`;
    const bytes=execFileSync(process.execPath,['--input-type=module','-e',script],{input:JSON.stringify({path,config:f.config,admin:f.first.pair.publicKey.export({type:'spki',format:'pem'}),signer:f.signer.privateKey.export({type:'pkcs8',format:'pem'}),request:handle.request,snapshot:f.snapshot,old:{currentGlobalHead:f.a.nextGlobalHead,items:f.a.expectedItems}}),stdio:['pipe','pipe','pipe']});
    verify(f,handle,bytes);
    const reopened=new DatabaseSync(path);assert.equal(reopened.prepare('SELECT count(*) AS n FROM spool_key_witness_history').get().n,2);reopened.close();
  }finally{if(db.isOpen)db.close();rmSync(directory,{recursive:true,force:true});}
});
