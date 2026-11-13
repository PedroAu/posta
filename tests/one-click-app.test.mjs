import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createApp } from "./helpers/app-fixture.mjs";
import { activateMaintenance } from "../server/maintenance.mjs";
import { CONSENT_LEDGER_SCHEMA_SQL, grantExplicitConsent } from "../server/consent-ledger.mjs";

async function fixture() {
  const instance = createApp({ dbPath: ":memory:", env: { NODE_ENV: "test", APP_URL: "http://127.0.0.1:4311" } });
  const db = instance.store.db;
  db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("tenant", "Fixture", 0, "{}");
  db.prepare("INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)").run("contact", "tenant", "person@example.invalid", "Pessoa", "tag", "subscribed", 1, "fixture", "2026-01-01T00:00:00.000Z");
  const insert = db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
  insert.run("sent", "tenant", "c1", "contact", "person@example.invalid", "accepted", "ses", "", "", "", "", "sent-token", "2026-01-01T00:00:00.000Z");
  insert.run("pending", "tenant", "c2", "contact", "person@example.invalid", "queued", "ses", "", "", "", "", "pending-token", "2026-01-01T00:00:00.000Z");
  const server = instance.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    db,
    url: `http://127.0.0.1:${server.address().port}/u/sent-token/one-click`,
    async close() { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); db.close(); },
  };
}

function state(db) {
  return {
    contact: db.prepare("SELECT status FROM contacts WHERE id='contact'").get().status,
    pending: db.prepare("SELECT status FROM jobs WHERE id='pending'").get().status,
    suppressions: db.prepare("SELECT COUNT(*) AS n FROM suppressions").get().n,
  };
}

test('link de descadastro impede cache e referrer inclusive em erros e manutenção', async () => {
  const f = await fixture();
  try {
    const manual = f.url.replace('/one-click', '');
    const requests = [
      await fetch(manual),
      await fetch(manual.replace('sent-token', 'unknown-token')),
      await fetch(f.url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'invalid' }),
      await fetch(f.url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'x'.repeat(16385) }),
    ];
    activateMaintenance(f.db, 'fixture-operator');
    requests.push(await fetch(manual));
    assert.deepEqual(requests.map(response => response.status), [200, 404, 400, 413, 503]);
    for (const response of requests) {
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    }
    assert.deepEqual(state(f.db), { contact: 'subscribed', pending: 'queued', suppressions: 0 });
  } finally { await f.close(); }
});

test('confirmação manual exige formulário vazio e não altera dados em pedidos inválidos', async () => {
  const f = await fixture();
  try {
    const url = f.url.replace('/one-click', '');
    for (const request of [
      { headers: { 'content-type': 'application/json' }, body: '{}' },
      { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'unexpected=1' },
      { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'x'.repeat(16385) },
    ]) {
      const response = await fetch(url, { method: 'POST', ...request });
      assert.equal(response.status, request.body.length > 16384 ? 413 : 400);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(state(f.db), { contact: 'subscribed', pending: 'queued', suppressions: 0 });
    }
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
    assert.equal(response.status, 200);
    assert.deepEqual(state(f.db), { contact: 'unsubscribed', pending: 'suppressed', suppressions: 1 });
  } finally { await f.close(); }
});

test("one-click supports urlencoded and multipart requests and suppresses pending jobs", async () => {
  for (const mode of ["urlencoded", "multipart"]) {
    const f = await fixture();
    try {
      const form = new FormData();
      form.set("List-Unsubscribe", "One-Click");
      const request = mode === "multipart" ? { body: form } : { headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" };
      const response = await fetch(f.url, { method: "POST", ...request });
      assert.equal(response.status, 200);
      assert.deepEqual(state(f.db), { contact: "unsubscribed", pending: "suppressed", suppressions: 1 });
      const repeat = await fetch(f.url, { method: "POST", ...request });
      assert.equal(repeat.status, 200);
      assert.deepEqual(state(f.db), { contact: "unsubscribed", pending: "suppressed", suppressions: 1 });
    } finally { await f.close(); }
  }
});

test("link legado atualiza contato e fila quando a grafia do endereço difere em caixa", async () => {
  const f = await fixture();
  try {
    f.db.prepare("UPDATE contacts SET email='PERSON@example.invalid' WHERE id='contact'").run();
    f.db.prepare("UPDATE jobs SET email='PERSON@EXAMPLE.INVALID' WHERE id='pending'").run();
    const response = await fetch(f.url, { method:'POST', headers:{ 'content-type':'application/x-www-form-urlencoded' }, body:'List-Unsubscribe=One-Click' });
    assert.equal(response.status, 200);
    assert.deepEqual(state(f.db), { contact:'unsubscribed', pending:'suppressed', suppressions:1 });
  } finally { await f.close(); }
});

test("one-click rejects malformed, unexpected and oversized bodies before changing contacts", async () => {
  const f = await fixture();
  try {
    const duplicates = new FormData();
    duplicates.append("List-Unsubscribe", "One-Click");
    duplicates.append("List-Unsubscribe", "One-Click");
    const requests = [
      { headers: { "content-type": "application/json" }, body: '{"List-Unsubscribe":"One-Click"}', status: 400 },
      { headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click&extra=1", status: 400 },
      { headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click%", status: 400 },
      { body: duplicates, status: 400 },
      { headers: { "content-type": "application/x-www-form-urlencoded" }, body: "x".repeat(16385), status: 413 },
    ];
    for (const { status, ...request } of requests) {
      const response = await fetch(f.url, { method: "POST", ...request });
      assert.equal(response.status, status);
      assert.deepEqual(state(f.db), { contact: "subscribed", pending: "queued", suppressions: 0 });
    }
  } finally { await f.close(); }
});

test("maintenance still rejects one-click without recording an unsubscribe", async () => {
  const f = await fixture();
  try {
    activateMaintenance(f.db, "fixture-operator");
    const response = await fetch(f.url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
    assert.equal(response.status, 503);
    assert.deepEqual(state(f.db), { contact: "subscribed", pending: "queued", suppressions: 0 });
  } finally { await f.close(); }
});

test('descadastro HTTP recusa identidade com bytes inválidos sem confirmar ou alterar dados', async () => {
  for (const oneClick of [false, true]) {
    const f = await fixture();
    try {
      f.db.prepare("UPDATE jobs SET tenant=? WHERE id='sent'").run('tenant\0other');
      const url = oneClick ? f.url : f.url.replace('/one-click', '');
      const options = oneClick
        ? { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' }
        : { method: 'POST' };
      const response = await fetch(url, options);
      assert.equal(response.status, 503);
      assert.equal((await response.text()).includes('sent-token'), false);
      assert.deepEqual(state(f.db), { contact: 'subscribed', pending: 'queued', suppressions: 0 });
    } finally { await f.close(); }
  }
});

test('link ligado a época antiga cancela e audita inscrição atual de mesma identidade', async () => {
  for (const oneClick of [false,true]) {
    const f=await fixture();
    try {
      const db=f.db; db.exec(CONSENT_LEDGER_SCHEMA_SQL);
      db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('owner','tenant','owner@example.invalid','Owner','fixture');
      const grant=purpose=>grantExplicitConsent(db,{tenant:'tenant',contact:'contact',actor:'owner',purpose,evidence:'fixture',now:new Date()});
      const old=grant('marketing');
      db.prepare("UPDATE jobs SET status='queued' WHERE id='sent'").run();
      db.prepare('INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)').run('sent','tenant','contact',old,'marketing',new Date().toISOString());
      db.prepare("UPDATE jobs SET status='accepted' WHERE id='sent'").run();
      db.prepare('UPDATE intake_subscription_epochs SET current=0 WHERE epoch_id=?').run(old);
      grant('marketing'); grant('cursos');
      db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run('prior-address','tenant','c3','contact','prior@example.invalid','queued','ses','','','','','prior-token','2026-01-01T00:00:00.000Z');
      const url=oneClick?f.url:f.url.replace('/one-click','');
      const options=oneClick?{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'List-Unsubscribe=One-Click'}:{method:'POST'};
      assert.equal((await fetch(url,options)).status,200);
      assert.equal((await fetch(url,options)).status,200);
      assert.equal(db.prepare("SELECT count(*) n FROM intake_subscription_epochs WHERE contact='contact' AND current=1").get().n,0);
      assert.equal(db.prepare("SELECT count(*) n FROM intake_consent_audit WHERE contact='contact' AND action='revoke' AND actor='system.unsubscribe'").get().n,2);
      assert.equal(db.prepare("SELECT status FROM jobs WHERE id='prior-address'").get().status,'suppressed');
      assert.deepEqual(state(db),{contact:'unsubscribed',pending:'suppressed',suppressions:1});
    } finally { await f.close(); }
  }
});

test('link sem vínculo comprovado ou com endereço alterado não confirma cancelamento parcial', async () => {
  for (const changedAddress of [false,true]) {
    const f=await fixture();
    try {
      const db=f.db; db.exec(CONSENT_LEDGER_SCHEMA_SQL);
      db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('owner','tenant','owner@example.invalid','Owner','fixture');
      const epoch=grantExplicitConsent(db,{tenant:'tenant',contact:'contact',actor:'owner',purpose:'marketing',evidence:'fixture',now:new Date()});
      if (changedAddress) {
        db.prepare("UPDATE jobs SET status='queued' WHERE id='sent'").run();
        db.prepare('INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)').run('sent','tenant','contact',epoch,'marketing',new Date().toISOString());
        db.prepare("UPDATE jobs SET status='accepted' WHERE id='sent'").run();
        db.prepare("UPDATE contacts SET email='changed@example.invalid' WHERE id='contact'").run();
      }
      const response=await fetch(f.url,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'List-Unsubscribe=One-Click'});
      assert.equal(response.status,503);
      assert.deepEqual(state(db),{contact:'subscribed',pending:'queued',suppressions:0});
      assert.equal(db.prepare("SELECT count(*) n FROM intake_subscription_epochs WHERE contact='contact' AND current=1").get().n,1);
      assert.equal(db.prepare("SELECT count(*) n FROM intake_consent_audit WHERE action='revoke'").get().n,0);
    } finally { await f.close(); }
  }
});

test('falha na auditoria de descadastro reverte revogação e supressão', async () => {
  const f=await fixture();
  try {
    const db=f.db; db.exec(CONSENT_LEDGER_SCHEMA_SQL);
    db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('owner','tenant','owner@example.invalid','Owner','fixture');
    const epoch=grantExplicitConsent(db,{tenant:'tenant',contact:'contact',actor:'owner',purpose:'marketing',evidence:'fixture',now:new Date()});
    db.prepare("UPDATE jobs SET status='queued' WHERE id='sent'").run();
    db.prepare('INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)').run('sent','tenant','contact',epoch,'marketing',new Date().toISOString());
    db.prepare("UPDATE jobs SET status='accepted' WHERE id='sent'").run();
    db.exec("CREATE TRIGGER test_revoke_failure BEFORE INSERT ON intake_consent_audit WHEN NEW.action='revoke' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
    const response=await fetch(f.url,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'List-Unsubscribe=One-Click'});
    assert.equal(response.status,500);
    assert.deepEqual(state(db),{contact:'subscribed',pending:'queued',suppressions:0});
    assert.equal(db.prepare("SELECT count(*) n FROM intake_subscription_epochs WHERE contact='contact' AND current=1").get().n,1);
  } finally { await f.close(); }
});

test('ledger parcial não confirma nem aplica descadastro', async () => {
  const f=await fixture();
  try {
    f.db.exec('CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT)');
    const response=await fetch(f.url,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'List-Unsubscribe=One-Click'});
    assert.equal(response.status,503);
    assert.deepEqual(state(f.db),{contact:'subscribed',pending:'queued',suppressions:0});
  } finally { await f.close(); }
});

test('falha ao bloquear fila reverte também auditoria e revogação', async () => {
  const f=await fixture();
  try {
    const db=f.db; db.exec(CONSENT_LEDGER_SCHEMA_SQL);
    db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('owner','tenant','owner@example.invalid','Owner','fixture');
    const epoch=grantExplicitConsent(db,{tenant:'tenant',contact:'contact',actor:'owner',purpose:'marketing',evidence:'fixture',now:new Date()});
    db.prepare("UPDATE jobs SET status='queued' WHERE id='sent'").run();
    db.prepare('INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)').run('sent','tenant','contact',epoch,'marketing',new Date().toISOString());
    db.prepare("UPDATE jobs SET status='accepted' WHERE id='sent'").run();
    db.exec("CREATE TRIGGER test_queue_failure BEFORE UPDATE ON jobs WHEN NEW.status='suppressed' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
    const response=await fetch(f.url,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'List-Unsubscribe=One-Click'});
    assert.equal(response.status,500);
    assert.deepEqual(state(db),{contact:'subscribed',pending:'queued',suppressions:0});
    assert.equal(db.prepare("SELECT count(*) n FROM intake_subscription_epochs WHERE contact='contact' AND current=1").get().n,1);
    assert.equal(db.prepare("SELECT count(*) n FROM intake_consent_audit WHERE action='revoke'").get().n,0);
  } finally { await f.close(); }
});

test('link legado não altera consentimento de outro contato que recebeu o mesmo endereço', async () => {
  const f=await fixture();
  try {
    const db=f.db; db.exec(CONSENT_LEDGER_SCHEMA_SQL);
    db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('owner','tenant','owner@example.invalid','Owner','fixture');
    db.prepare("DELETE FROM contacts WHERE id='contact'").run();
    db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('different','tenant','person@example.invalid','Outra','tag','subscribed',1,'fixture','2026-01-01T00:00:00.000Z');
    grantExplicitConsent(db,{tenant:'tenant',contact:'different',actor:'owner',purpose:'marketing',evidence:'fixture',now:new Date()});
    const response=await fetch(f.url,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'List-Unsubscribe=One-Click'});
    assert.equal(response.status,503);
    assert.equal(db.prepare("SELECT status FROM contacts WHERE id='different'").get().status,'subscribed');
    assert.equal(db.prepare("SELECT count(*) n FROM intake_subscription_epochs WHERE contact='different' AND current=1").get().n,1);
    assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n,0);
  } finally { await f.close(); }
});

test('link legado sem ledger não suprime novo contato que recebeu o mesmo endereço', async () => {
  const f=await fixture();
  try {
    const db=f.db;
    db.prepare("DELETE FROM contacts WHERE id='contact'").run();
    db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('different','tenant','person@example.invalid','Outra','tag','subscribed',1,'fixture','2026-01-01T00:00:00.000Z');
    const response=await fetch(f.url,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'List-Unsubscribe=One-Click'});
    assert.equal(response.status,503);
    assert.equal(db.prepare("SELECT status FROM contacts WHERE id='different'").get().status,'subscribed');
    assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n,0);
    assert.equal(db.prepare("SELECT status FROM jobs WHERE id='pending'").get().status,'queued');
  } finally { await f.close(); }
});
