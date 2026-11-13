import test from 'node:test';
import assert from 'node:assert/strict';
import { queueFixture } from './helpers/queue-fixture.mjs';
import { APPROVAL_SCHEMA_SQL } from '../server/migrations/0002-campaign-approval.mjs';
import { CONSENT_LEDGER_SCHEMA_SQL, grantExplicitConsent, revokeConsent } from '../server/consent-ledger.mjs';

test('fila real exige a finalidade exata e preserva atomicidade até cada inscrição estar autorizada', async (t) => {
 const f=await queueFixture({count:2}); t.after(()=>f.close());
 const db=f.store.db; db.exec(APPROVAL_SCHEMA_SQL+CONSENT_LEDGER_SCHEMA_SQL);
 const actor=db.prepare('SELECT id FROM users WHERE tenant=?').get(f.tenant).id;
 const review=await f.request(`/api/campaigns/${f.campaign.id}/revisions`,'POST',{purpose:'marketing',windowStart:'2020-01-01T00:00:00Z',windowEnd:'2099-01-01T00:00:00Z'});
 assert.equal(review.status,201); assert.equal((await f.request(`/api/campaigns/${f.campaign.id}/revisions/${review.data.id}/approve`,'POST',{})).status,200);
 assert.throws(()=>db.prepare('INSERT INTO intake_revision_purpose VALUES(?,?,?,?)').run(review.data.id,f.tenant,f.campaign.id,'outra_finalidade'),/inválida/);
 const grant=(contact,purpose)=>grantExplicitConsent(db,{tenant:f.tenant,contact:contact.id,purpose,actor,evidence:'comprovante de teste',now:new Date()});
 grant(f.contacts[0],'marketing'); grant(f.contacts[1],'outra_finalidade');
 assert.equal((await f.control('send')).status,409); assert.equal(f.jobs().length,0); assert.equal(f.current().status,'draft');
 grant(f.contacts[1],'marketing');
 assert.equal((await f.control('send')).status,200);
 assert.equal(db.prepare('SELECT count(*) n FROM intake_job_consent WHERE tenant=? AND purpose_id=?').get(f.tenant,'marketing').n,2);
 assert.throws(()=>db.prepare('UPDATE intake_revision_purpose SET purpose_id=? WHERE revision=?').run('outra_finalidade',review.data.id),/imutável/);
 assert.throws(()=>db.prepare('INSERT OR REPLACE INTO intake_revision_purpose VALUES(?,?,?,?)').run(review.data.id,f.tenant,f.campaign.id,'outra_finalidade'),/inválida/);
 revokeConsent(db,{tenant:f.tenant,contact:f.contacts[0].id,purpose:'marketing',actor,evidence:'pedido de teste',now:new Date()});
 await f.tick();
 assert.equal(f.calls.some(call=>call.to===f.contacts[0].email),false);
 assert.equal(f.jobs().find(job=>job.contact===f.contacts[0].id).status,'suppressed');
});

test('finalidade textual livre exige nova revisão e não cria jobs reais', async (t) => {
 const f=await queueFixture({count:1}); t.after(()=>f.close());
 f.store.db.exec(APPROVAL_SCHEMA_SQL+CONSENT_LEDGER_SCHEMA_SQL);
 const review=await f.request(`/api/campaigns/${f.campaign.id}/revisions`,'POST',{purpose:'finalidade sem identificador',windowStart:'2020-01-01T00:00:00Z',windowEnd:'2099-01-01T00:00:00Z'});
 assert.equal(review.status,201); assert.equal((await f.request(`/api/campaigns/${f.campaign.id}/revisions/${review.data.id}/approve`,'POST',{})).status,200);
 const result=await f.control('send'); assert.equal(result.status,409); assert.match(result.data.error,/identificador exato/); assert.equal(f.jobs().length,0);
});

test('nova época não autoriza job criado para inscrição anterior', async (t) => {
 const f=await queueFixture({count:1}); t.after(()=>f.close());
 const db=f.store.db; db.exec(APPROVAL_SCHEMA_SQL+CONSENT_LEDGER_SCHEMA_SQL);
 const actor=db.prepare('SELECT id FROM users WHERE tenant=?').get(f.tenant).id;
 const args={tenant:f.tenant,contact:f.contacts[0].id,purpose:'marketing',actor,evidence:'comprovante de teste',now:new Date()};
 const old=grantExplicitConsent(db,args);
 const review=await f.request(`/api/campaigns/${f.campaign.id}/revisions`,'POST',{purpose:'marketing',windowStart:'2020-01-01T00:00:00Z',windowEnd:'2099-01-01T00:00:00Z'});
 assert.equal((await f.request(`/api/campaigns/${f.campaign.id}/revisions/${review.data.id}/approve`,'POST',{})).status,200);
 assert.equal((await f.control('send')).status,200);
 db.prepare('UPDATE intake_subscription_epochs SET current=0 WHERE tenant=? AND contact=? AND epoch_id=?').run(f.tenant,f.contacts[0].id,old);
 grantExplicitConsent(db,args);
 await f.tick();
 assert.equal(f.calls.length,0); assert.equal(f.current().status,'paused');
});
