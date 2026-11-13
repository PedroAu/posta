import test from "node:test";
import assert from "node:assert/strict";
import { queueFixture, grantFixtureConsent } from "./helpers/queue-fixture.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { requireApprovedJob } from "../server/campaign-approvals.mjs";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function approvedFixture(t) {
  const fixture = await queueFixture();
  t.after(() => fixture.close());
  fixture.store.db.exec(APPROVAL_SCHEMA_SQL);
  grantFixtureConsent(fixture, 'marketing');
  const url = `/api/campaigns/${fixture.campaign.id}/revisions`;
  const revision = await fixture.request(url, "POST", {
    purpose: "marketing", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z",
  });
  assert.equal(revision.status, 201);
  const approval = await fixture.request(`${url}/${revision.data.id}/approve`, "POST", {});
  assert.equal(approval.status, 200);
  return fixture;
}

test("fila real exige aprovação e vincula revisão, mas simulação permanece disponível", async (t) => {
  const fixture = await queueFixture();
  t.after(() => fixture.close());
  fixture.store.db.exec(APPROVAL_SCHEMA_SQL);
  const blocked = await fixture.control("send");
  assert.equal(blocked.status, 409);
  assert.equal(fixture.jobs().length, 0);
  assert.equal((await fixture.control("simulate", {})).status, 200);
  assert.equal(fixture.calls.length, 0);
});

test("aprovação vinculada permite enfileirar e invalidação posterior pausa worker", async (t) => {
  const fixture = await approvedFixture(t);
  assert.equal((await fixture.control("send")).status, 200);
  assert.ok(fixture.current().approvalRevision);
  await fixture.request(`/api/contacts/${fixture.contacts[0].id}`, "PATCH", { status: "unsubscribed" });
  await fixture.tick();
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.current().status, "paused");
  assert.equal((await fixture.control("resume")).status, 409);
});

test("aprovação vigente permite processamento sintético apenas uma vez", async (t) => {
  const fixture = await approvedFixture(t);
  assert.equal((await fixture.control("send")).status, 200);
  await fixture.tick();
  await fixture.tick();
  assert.equal(fixture.calls.length, fixture.contacts.length);
  assert.ok(fixture.jobs().every((job) => job.status === "accepted"));
});

test('fila manual é revertida se a janela expira durante a materialização', async (t) => {
  const fixture = await approvedFixture(t);
  const originalNow = Date.now;
  const originalSave = fixture.store.save;
  fixture.store.save = (...args) => {
    const result = originalSave(...args);
    if (args[1] === 'campaigns' && args[2]?.status === 'queued') Date.now = () => Date.parse('2099-01-01T00:00:00Z');
    return result;
  };
  try {
    const response = await fixture.control('send');
    assert.equal(response.status, 409);
    assert.equal(fixture.jobs().length, 0);
    assert.equal(fixture.calls.length, 0);
    assert.equal(fixture.current().status, 'draft');
  } finally {
    Date.now = originalNow;
    fixture.store.save = originalSave;
  }
});

test('fila manual é revertida se a janela expira durante a revisão final do público', async (t) => {
  const fixture = await approvedFixture(t);
  const originalNow = Date.now;
  const originalSave = fixture.store.save;
  const originalContacts = fixture.store.contacts;
  let materialized = false;
  fixture.store.save = (...args) => {
    const result = originalSave(...args);
    if (args[1] === 'campaigns' && args[2]?.status === 'queued') materialized = true;
    return result;
  };
  fixture.store.contacts = (...args) => {
    const result = originalContacts(...args);
    if (materialized) Date.now = () => Date.parse('2099-01-01T00:00:00Z');
    return result;
  };
  try {
    const response = await fixture.control('send');
    assert.equal(response.status, 409);
    assert.equal(fixture.jobs().length, 0);
    assert.equal(fixture.calls.length, 0);
    assert.equal(fixture.current().status, 'draft');
  } finally {
    Date.now = originalNow;
    fixture.store.save = originalSave;
    fixture.store.contacts = originalContacts;
  }
});

test("worker rejeita aprovação expirada e protege revisão imutável", async (t) => {
  const fixture = await approvedFixture(t);
  assert.throws(() => fixture.store.db.prepare("UPDATE campaign_revisions SET payload='{}'").run(), /imutável/);
  assert.equal((await fixture.control("send")).status, 200);
  const job = fixture.jobs()[0];
  assert.throws(() => requireApprovedJob(fixture.store, { appUrl: "https://posta.example.com", tenant: fixture.tenant, campaign: fixture.campaign.id, job: job.id, revision: fixture.current().approvalRevision, status: "queued", now: Date.parse("2100-01-01T00:00:00Z") }), /fora da janela/);
});

test("verificação individual rejeita supressão com outra caixa após enfileiramento", async (t) => {
  const fixture = await approvedFixture(t);
  assert.equal((await fixture.control("send")).status, 200);
  const job = fixture.jobs()[0];
  const args = { appUrl: "https://posta.example.com", tenant: fixture.tenant, campaign: job.campaign, job: job.id, revision: fixture.current().approvalRevision, status: "queued" };
  assert.equal(requireApprovedJob(fixture.store, args), true);
  // Isolate the per-job predicate from the separate approval invalidation
  // trigger; this does not represent an intact migrated database.
  fixture.store.db.exec("DROP TRIGGER approval_suppressions_insert");
  fixture.store.db.prepare("INSERT INTO suppressions(tenant,email,created) VALUES(?,?,?)").run(fixture.tenant, job.email.toUpperCase(), new Date().toISOString());
  assert.throws(() => requireApprovedJob(fixture.store, args), /destinatário elegível/);
});

test("verificação de job é pontual e bloqueia vínculos ou conteúdo adulterados", async (t) => {
  const fixture = await approvedFixture(t);
  assert.equal((await fixture.control("send")).status, 200);
  const job = fixture.jobs()[0];
  const revision = fixture.current().approvalRevision;
  const contacts = fixture.store.contacts;
  fixture.store.contacts = () => { throw new Error("reconciliação global indevida"); };
  try {
    for (let i = 0; i < 1000; i++) assert.equal(requireApprovedJob(fixture.store, { appUrl: "https://posta.example.com", tenant: fixture.tenant, campaign: job.campaign, job: job.id, revision, status: "queued" }), true);
    assert.throws(() => fixture.store.db.prepare("UPDATE jobs SET html='alterado' WHERE id=?").run(job.id), /imutável/);
    assert.throws(() => fixture.store.db.prepare("UPDATE campaign_job_approvals SET revision='outro' WHERE job=?").run(job.id), /imutável/);
    assert.throws(() => requireApprovedJob(fixture.store, { appUrl: "https://posta.example.com", tenant: fixture.tenant, campaign: job.campaign, job: job.id, revision: "outro", status: "queued" }), /sem aprovação/);
  } finally { fixture.store.contacts = contacts; }
});

test("outra conexão não altera audiência durante claim e invalidação persiste após reversão", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "posta-approval-race-"));
  const fixture = await queueFixture({ dbPath: join(directory, "fixture.sqlite") });
  t.after(async () => { await fixture.close(); rmSync(directory, { recursive: true }); });
  fixture.store.db.exec(APPROVAL_SCHEMA_SQL);
  const url = `/api/campaigns/${fixture.campaign.id}/revisions`;
  grantFixtureConsent(fixture, 'marketing');
  const revision = await fixture.request(url, "POST", { purpose: "marketing", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
  await fixture.request(`${url}/${revision.data.id}/approve`, "POST", {});
  assert.equal((await fixture.control("send")).status, 200);
  const job = fixture.jobs()[0];
  const second = new DatabaseSync(join(directory, "fixture.sqlite"));
  try {
    second.exec("PRAGMA busy_timeout=0");
    fixture.store.db.exec("BEGIN IMMEDIATE");
    assert.throws(() => second.prepare("UPDATE contacts SET name='modificado' WHERE id=?").run(job.contact), /locked/);
    requireApprovedJob(fixture.store, { appUrl: "https://posta.example.com", tenant: fixture.tenant, campaign: job.campaign, job: job.id, revision: revision.data.id, status: "queued" });
    fixture.store.db.exec("COMMIT");
    second.prepare("UPDATE contacts SET name='modificado' WHERE id=?").run(job.contact);
    second.prepare("UPDATE contacts SET name=? WHERE id=?").run(fixture.contacts[0].name, job.contact);
    assert.throws(() => requireApprovedJob(fixture.store, { appUrl: "https://posta.example.com", tenant: fixture.tenant, campaign: job.campaign, job: job.id, revision: revision.data.id, status: "queued" }), /sem aprovação/);
  } finally { second.close(); }
});

test("vínculo direto não autoriza contato excluído ou conteúdo adulterado", async (t) => {
  const fixture = await queueFixture();
  t.after(() => fixture.close());
  const db = fixture.store.db;
  db.exec(APPROVAL_SCHEMA_SQL);
  grantFixtureConsent(fixture, 'marketing');
  db.prepare("UPDATE contacts SET tag='Outro' WHERE id=?").run(fixture.contacts[2].id);
  const url = `/api/campaigns/${fixture.campaign.id}/revisions`;
  const revision = await fixture.request(url, "POST", { purpose: "marketing", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
  assert.equal((await fixture.request(`${url}/${revision.data.id}/approve`, "POST", {})).status, 200);
  assert.equal((await fixture.control("send")).status, 200);
  const job = fixture.jobs()[0];
  const excluded = db.prepare("SELECT * FROM contacts WHERE id=?").get(fixture.contacts[2].id);
  for (const foreignKeys of ["OFF", "ON"]) {
    for (const recursive of ["OFF", "ON"]) {
      db.exec(`PRAGMA foreign_keys=${foreignKeys}; PRAGMA recursive_triggers=${recursive}`);
      const insert = db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
      const bind = db.prepare("INSERT INTO campaign_job_approvals VALUES(?,?,?,?)");
      db.exec("SAVEPOINT adversarial");
      insert.run("excluded-job", fixture.tenant, job.campaign, excluded.id, excluded.email, "queued", "different-mode", job.html, job.subject, job.sender, job.reply_to, "excluded-token", job.created);
      assert.throws(() => bind.run("excluded-job", fixture.tenant, job.campaign, revision.data.id), /fora do público/);
      assert.throws(() => db.prepare("INSERT INTO campaign_revision_members VALUES(?,?,?,?)").run(revision.data.id, excluded.id, excluded.email, excluded.name), /imutável/);
      for (const field of ["html", "subject", "sender", "reply_to"]) {
        db.exec("SAVEPOINT tamper");
        const altered = { ...job, html: job.html.replace(`/u/${job.token}`, "/u/tampered-token"), [field]: "adulterado" };
        insert.run("tampered-job", fixture.tenant, job.campaign, job.contact, job.email, "queued", "different-mode", altered.html, altered.subject, altered.sender, altered.reply_to, "tampered-token", job.created);
        bind.run("tampered-job", fixture.tenant, job.campaign, revision.data.id);
        assert.throws(() => requireApprovedJob(fixture.store, { appUrl: "https://posta.example.com", tenant: fixture.tenant, campaign: job.campaign, job: "tampered-job", revision: revision.data.id, status: "queued" }), /não corresponde/);
        db.exec("ROLLBACK TO tamper; RELEASE tamper");
      }
      db.exec("ROLLBACK TO adversarial; RELEASE adversarial");
    }
  }
});
