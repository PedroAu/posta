import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createStore} from '../server/db.mjs';
import {applyUp,loadMigrations} from '../server/migrations/runner.mjs';
import {grantExplicitConsent,insertBoundCampaignJob} from '../server/consent-ledger.mjs';
import {buildMemoryTokenIndex,captureTokenReference} from '../server/intake/token-reference-snapshot.mjs';

test('offline token capture accepts exact 0018 and rejects altered schema without changing consent',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'posta-token-0018-'));
 const path=join(directory,'main.sqlite'),store=createStore(path),db=store.db;
 t.after(()=>{db.close();rmSync(directory,{recursive:true,force:true});});
 applyUp({db,databasePath:path,migrations:(await loadMigrations()).filter(m=>m.id<='0018'),backupDirectory:join(directory,'backups'),env:{SEND_ENABLED:'false',TEST_SEND_ENABLED:'false'}});
 const stamp='2026-12-03T12:00:00.000Z',token='a'.repeat(64);
 db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('t','Fixture',0,'{}');
 db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('owner','t','owner@example.invalid','Owner','!');
 db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('c','t','person@example.invalid','Pessoa','tag','subscribed',1,'fixture',stamp);
 const epoch=grantExplicitConsent(db,{tenant:'t',contact:'c',purpose:'marketing',actor:'owner',evidence:'synthetic',now:new Date(stamp)});
 db.exec('BEGIN');
 insertBoundCampaignJob(db,{job:{id:'j',tenant:'t',campaign:'campaign',contact:'c',email:'person@example.invalid',status:'queued',mode:'ses',html:'',subject:'',sender:'',reply_to:'',token,created:stamp},tenant:'t',contact:'c',purpose:'marketing',now:new Date(stamp)});
 db.exec('COMMIT');
 const options={db,installationId:'installation',tenantId:'t',token,deliveryKey:Buffer.alloc(32,7)};
 db.exec('BEGIN');
 let index;
 try{
  const reference=captureTokenReference(options);
  index=buildMemoryTokenIndex({db,installationId:'installation',tenantId:'t',deliveryKey:options.deliveryKey,lookupKey:Buffer.alloc(32,8),maxRecords:10,assertFence:()=>true});
  assert.equal(index.resolve(token).deliveryId,reference.deliveryId);
  assert.equal(index.status().httpAcknowledgementPermitted,false);
  assert.equal(db.prepare('SELECT current FROM intake_subscription_epochs WHERE epoch_id=?').get(epoch).current,1);
 }finally{index?.close();db.exec('ROLLBACK');}
 for(const sql of ['CREATE TABLE unrecognized(value TEXT)','DROP VIEW posta_visible_jobs']){
  db.exec('BEGIN');
  try{
   db.exec(sql);
   assert.throws(()=>captureTokenReference(options),/token reference unavailable/);
   assert.throws(()=>buildMemoryTokenIndex({db,installationId:'installation',tenantId:'t',deliveryKey:options.deliveryKey,lookupKey:Buffer.alloc(32,8),maxRecords:10,assertFence:()=>true}),/token index unavailable/);
   assert.equal(db.isTransaction,true);
  }finally{db.exec('ROLLBACK');}
 }
});
