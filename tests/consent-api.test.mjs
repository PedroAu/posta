import test from 'node:test';
import assert from 'node:assert/strict';
import { queueFixture } from './helpers/queue-fixture.mjs';
import { CONSENT_LEDGER_SCHEMA_SQL } from '../server/consent-ledger.mjs';
import { randomUUID } from 'node:crypto';

test('cadastro parcial de consentimento bloqueia cancelamento e exclusão sem alterar contato', async t => {
  const f=await queueFixture({env:{SES_OWNER_EMAIL:'owner@example.com'}}); t.after(()=>f.close());
  const c=f.contacts[0], path=`/api/contacts/${c.id}`;
  f.store.db.exec('CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT)');
  assert.equal((await f.request(path,'PATCH',{status:'unsubscribed'})).status,503);
  assert.equal((await f.request(path,'DELETE')).status,503);
  assert.equal(f.store.db.prepare('SELECT status FROM contacts WHERE tenant=? AND id=?').get(f.tenant,c.id).status,'subscribed');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM suppressions WHERE tenant=? AND email=?').get(f.tenant,c.email).n,0);
});

test('cancelamento manual revoga todas finalidades atomicamente e exclusão protegida não causa supressão parcial', async t => {
  const f=await queueFixture({env:{SES_OWNER_EMAIL:'owner@example.com'}}); t.after(()=>f.close());
  f.store.db.exec(CONSENT_LEDGER_SCHEMA_SQL);
  const c=f.contacts[0], path=`/api/contacts/${c.id}`;
  const other=f.contacts[1];
  f.store.db.exec("CREATE TRIGGER test_delete_failure BEFORE DELETE ON contacts BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.equal((await f.request(`/api/contacts/${other.id}`,'DELETE')).status,500);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM suppressions WHERE tenant=? AND email=?').get(f.tenant,other.email).n,0);
  assert.equal(f.store.db.prepare('SELECT status FROM contacts WHERE tenant=? AND id=?').get(f.tenant,other.id).status,'subscribed');
  f.store.db.exec('DROP TRIGGER test_delete_failure');
  for (const purpose of ['marketing','cursos']) {
    const response=await f.request(`${path}/consent-operations/${randomUUID()}`,'POST',{purpose,evidence:'prova sintética',consentConfirmed:true});
    assert.equal(response.data.state,'completed');
  }
  const insert=f.store.db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  insert.run('manual-cancel-job',f.tenant,f.campaign.id,c.id,c.email,'queued','local','fixture','fixture','{}','reply','manual-cancel-token',new Date().toISOString());
  insert.run('old-address-job',f.tenant,f.campaign.id,c.id,'old-address@example.invalid','queued','ses-test','fixture','fixture','{}','reply','old-address-token',new Date().toISOString());
  assert.equal((await f.request(path,'DELETE')).status,409);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM suppressions WHERE tenant=? AND email=?').get(f.tenant,c.email).n,0);
  assert.equal(f.store.db.prepare('SELECT status FROM jobs WHERE id=?').get('manual-cancel-job').status,'queued');
  f.store.db.exec("CREATE TRIGGER test_revoke_failure BEFORE INSERT ON intake_consent_audit WHEN NEW.action='revoke' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.equal((await f.request(path,'PATCH',{status:'unsubscribed'})).status,500);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM intake_subscription_epochs WHERE tenant=? AND contact=? AND current=1').get(f.tenant,c.id).n,2);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM suppressions WHERE tenant=? AND email=?').get(f.tenant,c.email).n,0);
  assert.equal(f.store.db.prepare('SELECT status FROM jobs WHERE id=?').get('manual-cancel-job').status,'queued');
  f.store.db.exec('DROP TRIGGER test_revoke_failure');
  assert.equal((await f.request(path,'PATCH',{status:'unsubscribed'})).status,200);
  assert.equal((await f.request(path,'PATCH',{status:'unsubscribed'})).status,200);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM intake_subscription_epochs WHERE tenant=? AND contact=? AND current=1').get(f.tenant,c.id).n,0);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM intake_consent_audit WHERE tenant=? AND contact=? AND action='revoke'").get(f.tenant,c.id).n,2);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM suppressions WHERE tenant=? AND email=?').get(f.tenant,c.email).n,1);
  assert.equal(f.store.db.prepare('SELECT status FROM jobs WHERE id=?').get('manual-cancel-job').status,'suppressed');
  assert.equal(f.store.db.prepare('SELECT status FROM jobs WHERE id=?').get('old-address-job').status,'suppressed');
  assert.equal(f.calls.length,0);
});

test('registro de consentimento exige dono, confirmação explícita e prova informada, sem reativar suprimidos', async t => {
  const f = await queueFixture({ env: { SES_OWNER_EMAIL: 'owner@example.com' } });
  t.after(() => f.close());
  const contact = f.contacts[0];
  const path = `/api/contacts/${contact.id}/consents`;
  const operation = (id = randomUUID()) => `/api/contacts/${contact.id}/consent-operations/${id}`;
  const grant = { purpose: 'marketing', evidence: 'evidencia-sintetica-privada', consentConfirmed: true };
  assert.equal((await f.request(operation(), 'POST', grant)).status, 503);
  f.store.db.exec(CONSENT_LEDGER_SCHEMA_SQL);
  assert.equal((await f.request(path, 'GET', undefined, '')).status, 401);
  const other = await f.register('other@example.invalid');
  const otherContact = await f.request('/api/contacts', 'POST', { name: 'Outra pessoa', email: 'outro@example.invalid', tag: 'Cursos', consent: true }, other);
  assert.equal(otherContact.status, 201);
  const otherPath = `/api/contacts/${otherContact.data.id}/consents`;
  assert.equal((await f.request(otherPath)).status, 404);
  assert.equal((await f.request(`/api/contacts/${otherContact.data.id}/consent-operations/${randomUUID()}`, 'POST', grant)).status, 404);
  f.store.db.prepare('UPDATE users SET tenant=? WHERE email=?').run(f.tenant, 'other@example.invalid');
  assert.equal((await f.request(operation(), 'POST', grant, other)).status, 403);
  assert.equal((await f.request(path, 'GET', undefined, other)).status, 403);
  for (const invalid of [ { ...grant, consentConfirmed: false }, { ...grant, evidence: '  ' }, { ...grant, purpose: 'Marketing geral' }, { ...grant, extra: true } ])
    assert.equal((await f.request(operation(), 'POST', invalid)).status, 400);
  const noOrigin = await fetch(f.base + operation(), { method: 'POST', headers: { Cookie: f.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(grant) });
  assert.equal(noOrigin.status, 403);
  const hostile = await fetch(f.base + operation(), { method: 'POST', headers: { Cookie: f.cookie, Origin: 'https://hostile.invalid', 'X-Posta-Request': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(grant) });
  assert.equal(hostile.status, 403);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM intake_subscription_epochs').get().n, 0);
  const opPath=operation();
  const created = await f.request(opPath, 'POST', grant);
  assert.equal(created.status, 200);
  assert.equal(created.data.state, 'completed');
  assert.deepEqual((await f.request(opPath, 'POST', grant)).data,created.data);
  assert.equal((await f.request(opPath, 'POST', {...grant,evidence:'evidencia-diferente'})).status,409);
  assert.equal((await f.request(operation(), 'POST', grant)).data.state, 'rejected');
  const list = await f.request(path);
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.epochs, [{ epochId: created.data.epochId, purpose: 'marketing', current: true }]);
  assert.doesNotMatch(JSON.stringify(list.data), /evidencia-sintetica-privada/);
  const audit = f.store.db.prepare('SELECT actor,action,evidence FROM intake_consent_audit').get();
  assert.equal(audit.action, 'grant'); assert.equal(audit.evidence, grant.evidence);
  assert.equal(audit.actor, f.store.db.prepare('SELECT id FROM users WHERE email=?').get('owner@example.com').id);
  const suppressed = f.contacts[1];
  f.store.db.prepare('INSERT INTO suppressions(tenant,email,created) VALUES(?,?,?)').run(f.tenant, suppressed.email, new Date().toISOString());
  assert.equal((await f.request(`/api/contacts/${suppressed.id}/consent-operations/${randomUUID()}`, 'POST', grant)).data.state, 'rejected');
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM intake_subscription_epochs').get().n, 1);
  assert.equal((await f.request('/api/contacts/not-owned/consents')).status, 404);
  assert.equal((await f.request(`/api/contacts/not-owned/consent-operations/${randomUUID()}`, 'POST', grant)).status, 404);
  assert.equal(f.calls.length, 0);
});

test('registro de consentimento fecha acesso sem proprietário configurado', async t => {
  const f = await queueFixture({ env: { SES_OWNER_EMAIL: '' } }); t.after(() => f.close());
  f.store.db.exec(CONSENT_LEDGER_SCHEMA_SQL);
  const path = `/api/contacts/${f.contacts[0].id}/consents`;
  assert.equal((await f.request(path)).status, 403);
  assert.equal((await f.request(`/api/contacts/${f.contacts[0].id}/consent-operations/${randomUUID()}`, 'POST', { purpose: 'marketing', evidence: 'comprovante', consentConfirmed: true })).status, 403);
});

test('fechamento durável impede POST atrasado e preserva o resultado já concluído', async t => {
  const f=await queueFixture({env:{SES_OWNER_EMAIL:'owner@example.com'}}); t.after(()=>f.close()); f.store.db.exec(CONSENT_LEDGER_SCHEMA_SQL);
  const id=randomUUID(), path=`/api/contacts/${f.contacts[0].id}/consent-operations/${id}`;
  const grant={purpose:'marketing',evidence:'prova-original',consentConfirmed:true};
  assert.equal((await f.request(`${path}/close`,'POST')).data.state,'closed');
  assert.equal((await f.request(path,'POST',grant)).data.state,'closed');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM intake_subscription_epochs').get().n,0);
  const next=`/api/contacts/${f.contacts[0].id}/consent-operations/${randomUUID()}`;
  const created=await f.request(next,'POST',grant);
  assert.equal(created.data.state,'completed');
  assert.deepEqual((await f.request(`${next}/close`,'POST')).data,created.data);
  assert.equal((await f.request(`/api/contacts/${f.contacts[0].id}/consents`,'POST',grant)).status,410);
});
