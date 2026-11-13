import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_SCHEMA_SQL } from '../server/migrations/0001-current-schema.mjs';
import { CONSENT_LEDGER_SCHEMA_SQL, grantExplicitConsent, revokeConsent, insertBoundCampaignJob, suppressFromDirectLink, suppressContactManually } from '../server/consent-ledger.mjs';
import { APPROVAL_SCHEMA_SQL } from '../server/migrations/0002-campaign-approval.mjs';
import { SNS_IDENTITY_SCHEMA_SQL } from '../server/migrations/0003-sns-event-identity.mjs';
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from '../server/migrations/0004-maintenance-attribution.mjs';
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from '../server/migrations/0005-campaign-schedule-intents.mjs';
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from '../server/migrations/0006-schedule-operation-reconciliation.mjs';
import { QUEUE_RECONCILIATION_SCHEMA_SQL } from '../server/migrations/0007-queue-reconciliation.mjs';
import migration from '../server/migrations/0008-consent-ledger.mjs';

function fixture() {
 const db=new DatabaseSync(':memory:'); db.exec(CURRENT_SCHEMA_SQL+CONSENT_LEDGER_SCHEMA_SQL);
 db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('t','Teste',0,'{}');
 db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('actor','t','owner@example.invalid','Owner','hash');
 db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('c','t','person@example.invalid','Pessoa','tag','subscribed',1,'fixture','2026-11-01T00:00:00.000Z');
 const args={tenant:'t',contact:'c',purpose:'marketing',actor:'actor',evidence:'registro-externo-001',now:new Date('2026-11-05T12:00:00Z')};
 return {db,args};
}
function newJob(id) { return {id,tenant:'t',campaign:id,contact:'c',email:'person@example.invalid',status:'queued',mode:'ses',html:'',subject:'',sender:'',reply_to:'',token:id,created:'2026-11-05T12:00:01.000Z'}; }
function addJob(db,id) { db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,'t',id,'c','person@example.invalid','queued','ses','','','','',id,'2026-11-05T12:00:01.000Z'); }

test('descadastros preservam supressão anterior com caixa diferente e suprimem jobs', () => {
 for (const method of ['revoke', 'manual', 'link']) {
  const {db,args}=fixture();
  try {
   if (method === 'revoke') grantExplicitConsent(db,args);
   addJob(db,'legacy');
   db.prepare('INSERT INTO suppressions VALUES(?,?,?)').run('t','PERSON@example.invalid','historical');
   if (method === 'revoke') revokeConsent(db,args);
   if (method === 'manual') suppressContactManually(db,args);
   if (method === 'link') assert.equal(suppressFromDirectLink(db,{token:'legacy',now:args.now}),true);
   const rows=db.prepare('SELECT email,created FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE').all('t','person@example.invalid');
   assert.deepEqual(rows.map(row=>({email:row.email,created:row.created})),[{email:'PERSON@example.invalid',created:'historical'}],method);
   assert.equal(db.prepare("SELECT status FROM contacts WHERE id='c'").get().status,'unsubscribed',method);
   assert.equal(db.prepare("SELECT status FROM jobs WHERE id='legacy'").get().status,'suppressed',method);
  } finally { db.close(); }
 }
});

test('migration aditiva preserva contatos e jobs legados sem inventar concessão',()=>{
 const db=new DatabaseSync(':memory:');
 try {
  db.exec(CURRENT_SCHEMA_SQL+APPROVAL_SCHEMA_SQL+SNS_IDENTITY_SCHEMA_SQL+MAINTENANCE_ATTRIBUTION_SCHEMA_SQL+CAMPAIGN_SCHEDULE_SCHEMA_SQL+SCHEDULE_OPERATIONS_SCHEMA_SQL+QUEUE_RECONCILIATION_SCHEMA_SQL);
  db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('t','Teste',0,'{}');
  db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('c','t','person@example.invalid','Pessoa','tag','subscribed',1,'fixture','2026-11-01T00:00:00.000Z');
  addJob(db,'legacy');
  migration.preflight(db); db.exec('BEGIN IMMEDIATE'); migration.up(db); migration.validateSchema(db); db.exec('COMMIT');
  assert.equal(db.prepare('SELECT consent FROM contacts').get().consent,1);
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,1);
  for (const table of ['intake_subscription_epochs','intake_consent_audit','intake_job_consent','intake_replay_applied','intake_replay_effects']) assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,0);
 } finally {db.close();}
});

test('vínculos futuros só podem usar concessão explícita e guardam a mesma época',()=>{
 const {db,args}=fixture(); try {
  addJob(db,'legacy');
  assert.equal(db.prepare('SELECT count(*) n FROM intake_subscription_epochs').get().n,0);
  db.exec('BEGIN'); assert.throws(()=>insertBoundCampaignJob(db,{...args,job:newJob('attempt')})); db.exec('COMMIT'); assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE id='attempt'").get().n,0);
  const epoch=grantExplicitConsent(db,args);
  assert.throws(()=>db.prepare('INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)').run('missing','t','c',epoch,'marketing',args.now.toISOString()),/indisponível/);
  assert.throws(()=>db.prepare('INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)').run('legacy','t','c',epoch,'other',args.now.toISOString()),/indisponível/);
  assert.throws(()=>grantExplicitConsent(db,args));
  db.exec('BEGIN'); assert.equal(insertBoundCampaignJob(db,{...args,job:newJob('new1')}),epoch); assert.equal(insertBoundCampaignJob(db,{...args,job:newJob('new2')}),epoch); db.exec('COMMIT');
  assert.equal(db.prepare('SELECT count(*) n FROM intake_job_consent WHERE epoch_id=?').get(epoch).n,2);
  assert.equal(db.prepare('SELECT count(*) n FROM intake_job_consent WHERE job=?').get('legacy').n,0);
  assert.throws(()=>db.exec("UPDATE intake_job_consent SET purpose_id='other'"),/imutável/);
  assert.throws(()=>db.exec("INSERT OR REPLACE INTO intake_job_consent SELECT * FROM intake_job_consent WHERE job='new1'"),/imutável/);
  assert.throws(()=>db.exec("INSERT OR REPLACE INTO intake_subscription_epochs SELECT * FROM intake_subscription_epochs"),/imutável/);
  assert.throws(()=>db.exec("INSERT OR REPLACE INTO intake_consent_audit SELECT * FROM intake_consent_audit"),/imutável/);
  for (const sql of ["DELETE FROM jobs WHERE id='new1'", "UPDATE jobs SET contact='other' WHERE id='new1'", "UPDATE jobs SET email='other@example.invalid' WHERE id='new1'", "UPDATE jobs SET token='other' WHERE id='new1'", "UPDATE jobs SET mode='smtp' WHERE id='new1'", "INSERT OR REPLACE INTO jobs SELECT * FROM jobs WHERE id='new1'"]) assert.throws(()=>db.exec(sql),/imutável/);
  for (const field of ['campaign','html','subject','sender','reply_to','created']) assert.throws(()=>db.prepare(`UPDATE jobs SET ${field}=? WHERE id='new1'`).run('alterado'),/imutável/);
  assert.equal(db.prepare('PRAGMA recursive_triggers').get().recursive_triggers,0);
  for (const sql of [
   "INSERT OR REPLACE INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) SELECT 'replace-token',tenant,'another',contact,email,status,mode,html,subject,sender,reply_to,token,created FROM jobs WHERE id='new1'",
   "INSERT OR REPLACE INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) SELECT 'replace-composite',tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,'another-token',created FROM jobs WHERE id='new1'",
   "UPDATE OR REPLACE jobs SET token='new1' WHERE id='legacy'",
   "UPDATE OR REPLACE jobs SET campaign='new1' WHERE id='legacy'",
   "UPDATE OR REPLACE jobs SET id='new1' WHERE id='legacy'",
  ]) assert.throws(()=>db.exec(sql),/imutável/);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE id IN ('new1','new2','legacy')").get().n,3);
  assert.equal(db.prepare("SELECT count(*) n FROM intake_job_consent WHERE job IN ('new1','new2')").get().n,2);
  db.exec("UPDATE jobs SET status='suppressed',provider_id='provider',error='fixture' WHERE id='new1'");
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='new1'").get().status,'suppressed');
  assert.throws(()=>db.exec('DELETE FROM intake_consent_audit'),/imutável/);
 } finally {db.close();}
});

test('revogação é auditada, suprime fila e não reativa o endereço',()=>{
 const {db,args}=fixture(); try {
  const epoch=grantExplicitConsent(db,args); db.exec('BEGIN'); insertBoundCampaignJob(db,{...args,job:newJob('new')}); db.exec('COMMIT');
  assert.equal(revokeConsent(db,{...args,evidence:'cancelamento-001'}),epoch);
  assert.equal(db.prepare('SELECT status FROM contacts').get().status,'unsubscribed');
  assert.equal(db.prepare('SELECT status FROM jobs').get().status,'suppressed');
  assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n,1);
  assert.equal(db.prepare('SELECT current FROM intake_subscription_epochs').get().current,0);
  assert.equal(db.prepare('SELECT count(*) n FROM intake_consent_audit').get().n,2);
  assert.throws(()=>grantExplicitConsent(db,args),/indisponível/);
  assert.throws(()=>revokeConsent(db,args),/indisponível/);
 } finally {db.close();}
});

test('link antigo vinculado revoga uma reinscrição já existente e suprime a fila',()=>{
 const {db,args}=fixture(); try {
  const oldEpoch=grantExplicitConsent(db,args);
  db.exec('BEGIN'); insertBoundCampaignJob(db,{...args,job:newJob('old-link')}); db.exec('COMMIT');
  revokeConsent(db,{...args,evidence:'descadastro anterior'});
  // Fixture only: the operational, explicitly confirmed re-subscription flow
  // remains unavailable; model its resulting state without claiming it exists.
  db.exec("DELETE FROM suppressions WHERE tenant='t'; UPDATE contacts SET status='subscribed' WHERE tenant='t' AND id='c'");
  const newEpoch=grantExplicitConsent(db,{...args,evidence:'reinscrição confirmada'});
  db.exec('BEGIN'); insertBoundCampaignJob(db,{...args,job:newJob('new-job')}); db.exec('COMMIT');
  assert.equal(suppressFromDirectLink(db,{token:'old-link',now:args.now}),true);
  assert.equal(db.prepare('SELECT current FROM intake_subscription_epochs WHERE epoch_id=?').get(oldEpoch).current,0);
  assert.equal(db.prepare('SELECT current FROM intake_subscription_epochs WHERE epoch_id=?').get(newEpoch).current,0);
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='new-job'").get().status,'suppressed');
  assert.equal(db.prepare("SELECT status FROM contacts WHERE id='c'").get().status,'unsubscribed');
  assert.equal(db.prepare("SELECT count(*) n FROM intake_consent_audit WHERE action='revoke' AND epoch_id=?").get(newEpoch).n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n,1);
 } finally {db.close();}
});

test('revogação suprime jobs do contato com endereço antigo sem suprimir outro contato',()=>{
 const {db,args}=fixture(); try {
  grantExplicitConsent(db,args);
  db.exec('BEGIN'); insertBoundCampaignJob(db,{...args,job:newJob('old-address')}); db.exec('COMMIT');
  db.prepare("UPDATE contacts SET email='new@example.invalid' WHERE tenant='t' AND id='c'").run();
  db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('other','t','person@example.invalid','Outro','tag','subscribed',1,'fixture','2026-11-01T00:00:00.000Z');
  db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run('other-job','t','other','other','person@example.invalid','queued','ses','','','','','other-token',args.now.toISOString());
  revokeConsent(db,args);
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='old-address'").get().status,'suppressed');
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='other-job'").get().status,'queued');
  assert.equal(db.prepare("SELECT count(*) n FROM suppressions WHERE tenant='t' AND email='new@example.invalid'").get().n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM suppressions WHERE tenant='t' AND email='person@example.invalid'").get().n,0);
 } finally {db.close();}
});

test('nega origem suprimida, ator alheio e binding fora da transação',()=>{
 const {db,args}=fixture(); try {
  assert.throws(()=>grantExplicitConsent(db,{...args,actor:'other'}),/Responsável/);
  db.prepare('INSERT INTO suppressions VALUES(?,?,?)').run('t','person@example.invalid',args.now.toISOString());
  assert.throws(()=>grantExplicitConsent(db,args),/indisponível/);
  assert.throws(()=>insertBoundCampaignJob(db,{...args,job:newJob('missing')}),/indisponível/);
  assert.equal(db.prepare('SELECT count(*) n FROM intake_consent_audit').get().n,0);
 } finally {db.close();}
});

test('concessão recusa supressão existente com grafia de caixa diferente',()=>{
 const {db,args}=fixture(); try {
  db.prepare('INSERT INTO suppressions VALUES(?,?,?)').run('t','PERSON@EXAMPLE.INVALID',args.now.toISOString());
  assert.throws(()=>grantExplicitConsent(db,args),/indisponível/);
  assert.equal(db.prepare('SELECT count(*) n FROM intake_subscription_epochs').get().n,0);
 } finally {db.close();}
});

test('link legado recusa endereço atribuído a outro contato com caixa diferente',()=>{
 const {db,args}=fixture(); try {
  addJob(db,'legacy');
  db.prepare("UPDATE contacts SET email='new@example.invalid' WHERE id='c'").run();
  db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('other','t','PERSON@example.invalid','Outro','tag','subscribed',1,'fixture',args.now.toISOString());
  assert.throws(()=>suppressFromDirectLink(db,{token:'legacy',now:args.now}),/indisponível/);
  assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n,0);
  assert.equal(db.prepare("SELECT status FROM contacts WHERE id='other'").get().status,'subscribed');
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='legacy'").get().status,'queued');
 } finally {db.close();}
});

test('link legado recusa tenant do job com bytes ocultos após NUL',()=>{
 const {db,args}=fixture(); try {
  db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,CAST(? AS TEXT),?,?,?,?,?,?,?,?,?,?,?)")
    .run('foreign-job',Buffer.from([0x74,0x00,0x78]),'campaign','c','person@example.invalid','queued','ses','','','','','foreign-token',args.now.toISOString());
  assert.throws(()=>suppressFromDirectLink(db,{token:'foreign-token',now:args.now}),/indisponível/i);
  assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n,0);
  assert.equal(db.prepare("SELECT status FROM contacts WHERE tenant='t' AND id='c'").get().status,'subscribed');
 } finally {db.close();}
});

test('link legado recusa bytes ocultos em identidade e endereço do job',()=>{
 for(const field of ['id','tenant','contact','email']) {
  const {db,args}=fixture(); try {
   addJob(db,'legacy');
   const original = {id:'legacy',tenant:'t',contact:'c',email:'person@example.invalid'}[field];
   db.prepare(`UPDATE jobs SET ${field}=CAST(? AS TEXT) WHERE token='legacy'`).run(Buffer.concat([Buffer.from(original),Buffer.from([0,0x78])]));
   assert.throws(()=>suppressFromDirectLink(db,{token:'legacy',now:args.now}),/indisponível/i,field);
   assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n,0,field);
   assert.equal(db.prepare("SELECT status FROM contacts WHERE id='c'").get().status,'subscribed',field);
  } finally {db.close();}
 }
});

test('revogações recusam época ativa com bytes ocultos sem produzir efeitos',()=>{
 for(const method of ['revoke','manual','link']) {
  const {db,args}=fixture(); try {
   grantExplicitConsent(db,args);
   db.exec('BEGIN'); insertBoundCampaignJob(db,{...args,job:newJob('bound')}); db.exec('COMMIT');
   db.prepare("INSERT INTO intake_subscription_epochs VALUES('t','c',CAST(? AS TEXT),'other',1)").run(Buffer.from([0x65,0,0x78]));
   if(method==='revoke') assert.throws(()=>revokeConsent(db,args),/indisponível/i);
   if(method==='manual') assert.throws(()=>suppressContactManually(db,args),/indisponível/i);
   if(method==='link') assert.throws(()=>suppressFromDirectLink(db,{token:'bound',now:args.now}),/indisponível/i);
   assert.equal(db.prepare('SELECT count(*) n FROM intake_subscription_epochs WHERE current=1').get().n,2,method);
   assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n,0,method);
   assert.equal(db.prepare("SELECT count(*) n FROM intake_consent_audit WHERE action='revoke'").get().n,0,method);
  } finally {db.close();}
 }
});

test('concessão e cancelamentos recusam endereço de contato com bytes ocultos',()=>{
 for(const method of ['grant','revoke','manual']) {
  const {db,args}=fixture(); try {
   if(method!=='grant') grantExplicitConsent(db,args);
   db.prepare("UPDATE contacts SET email=CAST(? AS TEXT) WHERE id='c'").run(Buffer.concat([Buffer.from('person@example.invalid'),Buffer.from([0,0x78])]));
   if(method==='grant') assert.throws(()=>grantExplicitConsent(db,args),/indisponível/i);
   if(method==='revoke') assert.throws(()=>revokeConsent(db,args),/indisponível/i);
   if(method==='manual') assert.throws(()=>suppressContactManually(db,args),/indisponível/i);
   assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n,0,method);
   assert.equal(db.prepare("SELECT status FROM contacts WHERE id='c'").get().status,'subscribed',method);
  } finally {db.close();}
 }
});

test('época impede substituir ou reutilizar identidade mas permite atualizar email',()=>{
 const {db,args}=fixture(); try {
  grantExplicitConsent(db,args);
  db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('other','t','other@example.invalid','Outro','tag','subscribed',1,'fixture','2026-11-01T00:00:00.000Z');
  for(const sql of [
   "DELETE FROM contacts WHERE id='c'",
   "UPDATE contacts SET id='changed' WHERE id='c'",
   "UPDATE contacts SET tenant='other' WHERE id='c'",
   "INSERT OR REPLACE INTO contacts SELECT * FROM contacts WHERE id='c'",
   "INSERT OR REPLACE INTO contacts SELECT 'different',tenant,email,name,tag,status,consent,source,created FROM contacts WHERE id='c'",
   "UPDATE OR REPLACE contacts SET email='person@example.invalid' WHERE id='other'",
   "UPDATE OR REPLACE contacts SET id='c' WHERE id='other'",
  ]) assert.throws(()=>db.exec(sql),/protegida/);
  db.exec("UPDATE contacts SET email='changed@example.invalid' WHERE id='c'");
  assert.equal(db.prepare("SELECT email FROM contacts WHERE id='c'").get().email,'changed@example.invalid');
 } finally { db.close(); }
});

test('supressão global encerra e audita todas finalidades ativas atomicamente',()=>{
 const {db,args}=fixture(); try {
  const marketing=grantExplicitConsent(db,args);
  const other=grantExplicitConsent(db,{...args,purpose:'other'});
  assert.equal(revokeConsent(db,{...args,evidence:'pedido-global'}),marketing);
  assert.equal(db.prepare('SELECT count(*) n FROM intake_subscription_epochs WHERE current=1').get().n,0);
  const events=db.prepare("SELECT epoch_id,purpose_id FROM intake_consent_audit WHERE action='revoke' ORDER BY purpose_id").all();
  assert.deepEqual(events.map(({epoch_id,purpose_id})=>({epoch_id,purpose_id})),[{epoch_id:marketing,purpose_id:'marketing'},{epoch_id:other,purpose_id:'other'}]);
  assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n,1);
 } finally {db.close();}
});

test('falha ao auditar uma finalidade reverte todas as alterações da revogação',()=>{
 const {db,args}=fixture(); try {
  grantExplicitConsent(db,args); grantExplicitConsent(db,{...args,purpose:'other'});
  db.exec("CREATE TRIGGER reject_revoke BEFORE INSERT ON intake_consent_audit WHEN NEW.action='revoke' AND NEW.purpose_id='other' BEGIN SELECT RAISE(ABORT,'falha injetada'); END");
  assert.throws(()=>revokeConsent(db,args),/falha injetada/);
  assert.equal(db.prepare('SELECT count(*) n FROM intake_subscription_epochs WHERE current=1').get().n,2);
  assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n,0);
  assert.equal(db.prepare('SELECT status FROM contacts').get().status,'subscribed');
  assert.equal(db.prepare("SELECT count(*) n FROM intake_consent_audit WHERE action='revoke'").get().n,0);
 } finally {db.close();}
});
