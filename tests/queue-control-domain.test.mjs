import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {loadMigrations} from '../server/migrations/runner.mjs';
import {populateOperationalScheduleFixture} from './helpers/operational-schedule-seed.mjs';
import {inspectQueueControl,applyQueueControl} from '../server/intake/operational-queue-controls.mjs';
import {captureOperationalQueueRequest,authorizeOperationalQueueRequest,inspectOperationalQueueRequest} from '../server/intake/operational-queue-domain.mjs';
import {auditCampaignQueueCounters} from '../server/campaign-queue-counters.mjs';
import {claimPublishedJob} from '../server/published-job-visibility.mjs';
const args={tenant:'tenant',actor:'actor',campaign:'campaign'},anchor={tenantId:'tenant',ownerEmail:'owner@example.invalid'};
const atomic=(db,fn)=>{db.exec('BEGIN');try{const value=fn();db.exec('COMMIT');return value;}catch(e){db.exec('ROLLBACK');throw e;}};
async function fixture(count=0){
 const db=new DatabaseSync(':memory:');db.exec('PRAGMA recursive_triggers=ON; BEGIN');
 for(const m of await loadMigrations()){m.up(db);m.validateSchema(db);}db.exec('COMMIT');populateOperationalScheduleFixture(db,{contacts:Math.max(1,count)});
 const c=JSON.parse(db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data);c.status='queued';c.blocks[0].content='á😀'.repeat(2000);c.pauseReason=null;c.id='campaign';c.created=db.prepare("SELECT created FROM entities WHERE id='campaign'").get().created;c.customLegacy='retained';c.sendMode='local';
 db.prepare("UPDATE entities SET data=? WHERE id='campaign'").run(JSON.stringify(c));
 for(let i=0;i<count;i++)db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,'queued','local','html','subject','sender','reply',?,'time')").run(`j${String(i).padStart(3,'0')}`,'tenant','campaign',i===0?'c':`c${i}`,'person@example.invalid',`token-${i}`);
 return db;
}
function control(action){return captureOperationalQueueRequest({operation:'queue.control',operationId:randomUUID(),session:'fixture-session',payload:{campaign:'campaign',action,confirmName:action==='pause'?null:'Curso',expectedVersion:null}});}
function execute(db,r){return atomic(db,()=>applyQueueControl(db,args,r,inspectQueueControl(db,args,r)));}
test('0017 preserves legacy payload, advances marker for every writer and chunks reproduce historical null/absent fields',async()=>{
 const db=await fixture();try{
  const request=control('pause'),paused=execute(db,request);assert.ok(paused.bytes>4096);
  assert.equal(execute(db,request).digest,paused.digest);
  const page=offset=>atomic(db,()=>inspectOperationalQueueRequest(db,anchor,{operation:'queue.result',operationId:request.operationId,session:request.session,payload:{campaign:'campaign',digest:paused.digest,offset}}));
  const chunks=[];let offset=0;do{const row=page(offset);chunks.push(Buffer.from(row.chunk,'base64'));offset=row.nextOffset;}while(offset!==null);
  const bytes=Buffer.concat(chunks),saved=JSON.parse(bytes);assert.equal(createHash('sha256').update(bytes).digest('hex'),paused.digest);assert.equal(saved.status,'paused');assert.equal(saved.customLegacy,'retained');assert.equal(saved.sentAt,undefined);
  assert.throws(()=>page(1),e=>e.status===400);
  assert.throws(()=>atomic(db,()=>inspectQueueControl(db,{...args,actor:'another'},request)),e=>e.status===404);
  const resume=control('resume'),resumed=execute(db,resume);assert.equal(resumed.status,'queued');assert.equal(execute(db,request).digest,paused.digest);
  const version=db.prepare('SELECT version FROM campaign_queue_control_state').get().version;
  db.prepare("UPDATE entities SET data=json_set(data,'$.status','queued') WHERE id='campaign'").run();
  db.prepare("UPDATE entities SET data=json_set(data,'$.status','paused') WHERE id='campaign'").run();
  assert.equal(db.prepare('SELECT version FROM campaign_queue_control_state').get().version,version+2);
  assert.equal(JSON.parse(Buffer.concat(chunks)).status,'paused');assert.equal(page(0).digest,paused.digest);
  // A semantic edit during paging cannot be relabelled as the historic result.
  db.prepare("UPDATE entities SET data=json_set(data,'$.name','changed') WHERE id='campaign'").run();assert.throws(()=>page(2048),e=>e.status===409);
  db.prepare('DELETE FROM sessions').run();assert.throws(()=>page(0),e=>e.status===401);
 }finally{db.close();}
});
test('cancel projects immediately, bounded cleanup survives rollback and preserves started/uncertain jobs',async()=>{
 const db=await fixture(130);try{
  db.prepare("UPDATE jobs SET id=NULL WHERE id='j129'").run();db.prepare("UPDATE jobs SET status='processing' WHERE id='j000'").run();db.prepare("UPDATE jobs SET status='failed' WHERE id='j001'").run();
  const request=control('cancel'),cancelled=execute(db,request);assert.equal(cancelled.cleanupPending,true);
  assert.equal(db.prepare("SELECT count(*) n FROM posta_visible_jobs WHERE status='cancelled'").get().n,128);
  assert.equal(claimPublishedJob(db,'tenant','j002').changes,0);
  assert.throws(()=>db.prepare("UPDATE jobs SET status='processing' WHERE id='j002'").run(),/claim/);
  const cleanup={...request,operation:'queue.cleanup',payload:{campaign:'campaign'}};
  const plan=atomic(db,()=>inspectQueueControl(db,args,cleanup));
  db.exec('BEGIN');applyQueueControl(db,args,cleanup,plan);db.exec('ROLLBACK');
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get().n,128);
  assert.equal(execute(db,cleanup).cleanupPending,true);assert.equal(execute(db,cleanup).cleanupPending,false);
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j000'").get().status,'processing');assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j001'").get().status,'failed');
  assert.deepEqual(execute(db,request),cancelled);atomic(db,()=>auditCampaignQueueCounters(db));assert.equal(db.prepare('SELECT cleanup_count FROM campaign_queue_control_operations').get().cleanup_count,128);
 }finally{db.close();}
});
test('request validation and actor are derived inside the queue domain',async()=>{
 const db=await fixture();try{assert.throws(()=>captureOperationalQueueRequest({...control('pause'),payload:{...control('pause').payload,actor:'owner'}}),e=>e.status===400);assert.equal(authorizeOperationalQueueRequest(db,anchor,control('pause')).actor,'actor');
  db.exec("INSERT INTO tenants VALUES('other','Other',0,'{}')");db.prepare("UPDATE users SET tenant='other' WHERE id='actor'").run();assert.throws(()=>authorizeOperationalQueueRequest(db,anchor,control('pause')),e=>[401,403].includes(e.status));
 }finally{db.close();}
});
