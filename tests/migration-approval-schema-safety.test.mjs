import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import migration, { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { CURRENT_SCHEMA_SQL, assertBaselineCompatible } from "../server/migrations/0001-current-schema.mjs";
import { queueFixture, grantFixtureConsent } from "./helpers/queue-fixture.mjs";
import { requireApprovedJob } from "../server/campaign-approvals.mjs";

test("validação 0002 preserva caixa, espaços e pontuação de literais nas triggers", () => {
  for (const replacement of ["'CAMPAIGNS'", "'campaigns '", "'campaigns,'"]) {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL);
      migration.validateSchema(db);
      const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='approval_campaign_update'").get().sql;
      db.exec("DROP TRIGGER approval_campaign_update");
      db.exec(sql.replace("'campaigns'", replacement));
      assert.throws(() => migration.validateSchema(db), /Schema incompatível/);
    } finally { db.close(); }
  }
});

test("baseline 0001 rejeita literal não reconhecido em DDL", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(CURRENT_SCHEMA_SQL.replace("demo INTEGER NOT NULL DEFAULT 0", "demo INTEGER NOT NULL DEFAULT '0'"));
    assert.throws(() => assertBaselineCompatible(db), /incompatível/);
  } finally { db.close(); }
});

test("REPLACE de campanha invalida aprovação com recursive_triggers desligado", async (t) => {
  const fixture = await queueFixture();
  t.after(() => fixture.close());
  const db = fixture.store.db;
  db.exec("PRAGMA recursive_triggers=OFF");
  db.exec(APPROVAL_SCHEMA_SQL);
  const url = `/api/campaigns/${fixture.campaign.id}/revisions`;
  const revision = await fixture.request(url, "POST", { purpose: "Teste", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
  assert.equal(revision.status, 201);
  assert.equal((await fixture.request(`${url}/${revision.data.id}/approve`, "POST", {})).status, 200);
  db.prepare("INSERT OR REPLACE INTO entities SELECT id,tenant,kind,data,created FROM entities WHERE id=?").run(fixture.campaign.id);
  const row = db.prepare("SELECT invalidated_at FROM campaign_approvals WHERE revision=?").get(revision.data.id);
  assert.ok(row.invalidated_at);
  assert.equal((await fixture.control("send")).status, 409);
});

test("REPLACE não consegue remover job aprovado por nenhuma chave única", async (t) => {
  const fixture = await queueFixture();
  t.after(() => fixture.close());
  const db = fixture.store.db;
  db.exec("PRAGMA recursive_triggers=OFF");
  db.exec(APPROVAL_SCHEMA_SQL);
  grantFixtureConsent(fixture, 'Teste');
  const url = `/api/campaigns/${fixture.campaign.id}/revisions`;
  const revision = await fixture.request(url, "POST", { purpose: "Teste", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
  assert.equal((await fixture.request(`${url}/${revision.data.id}/approve`, "POST", {})).status, 200);
  assert.equal((await fixture.control("send")).status, 200);
  const job = fixture.jobs()[0];
  const replace = db.prepare("INSERT OR REPLACE INTO jobs SELECT ?,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,?,provider_id,error,created FROM jobs WHERE id=?");
  assert.throws(() => replace.run(job.id, job.token, job.id), /imutável/);
  assert.throws(() => replace.run("novo-id", job.token, job.id), /imutável/);
  assert.throws(() => replace.run("novo-id", "novo-token", job.id), /imutável/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM campaign_job_approvals WHERE job=?").get(job.id).n, 1);
});

test("job vinculado não pode ser apagado, renomeado ou recriado com chaves estrangeiras desligadas", async (t) => {
  const fixture = await queueFixture();
  t.after(() => fixture.close());
  const db = fixture.store.db;
  db.exec(APPROVAL_SCHEMA_SQL);
  grantFixtureConsent(fixture, 'Teste');
  const url = `/api/campaigns/${fixture.campaign.id}/revisions`;
  const revision = await fixture.request(url, "POST", { purpose: "Teste", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
  assert.equal((await fixture.request(`${url}/${revision.data.id}/approve`, "POST", {})).status, 200);
  assert.equal((await fixture.control("send")).status, 200);
  const job = fixture.jobs()[0];
  for (const foreignKeys of ["OFF", "ON"]) {
    for (const recursive of ["OFF", "ON"]) {
      db.exec(`PRAGMA foreign_keys=${foreignKeys}; PRAGMA recursive_triggers=${recursive};`);
      assert.throws(() => db.prepare("DELETE FROM jobs WHERE id=?").run(job.id), /imutável/);
      assert.throws(() => db.prepare("UPDATE jobs SET id=? WHERE id=?").run("renomeado", job.id), /imutável/);
      assert.throws(() => db.prepare("INSERT OR REPLACE INTO jobs SELECT * FROM jobs WHERE id=?").run(job.id), /imutável/);
      assert.equal(db.prepare("SELECT subject FROM jobs WHERE id=?").get(job.id).subject, job.subject);
    }
  }
  db.exec("PRAGMA foreign_keys=OFF; PRAGMA recursive_triggers=OFF");
  assert.throws(() => db.prepare("INSERT INTO campaign_job_approvals(job,tenant,campaign,revision) VALUES(?,?,?,?)").run("orfao", fixture.tenant, job.campaign, revision.data.id), /fora do público/);
  db.prepare("INSERT INTO jobs SELECT ?,tenant,?,contact,email,status,mode,html,subject,sender,reply_to,?,provider_id,error,created FROM jobs WHERE id=?").run("livre", "campanha-livre", "token-livre", job.id);
  assert.equal(db.prepare("DELETE FROM jobs WHERE id=?").run("livre").changes, 1);
});

test("UPDATE OR REPLACE não remove outro job aprovado por nenhuma chave única", async (t) => {
  const fixture = await queueFixture();
  t.after(() => fixture.close());
  const db = fixture.store.db;
  db.exec(APPROVAL_SCHEMA_SQL);
  grantFixtureConsent(fixture, 'Teste');
  const url = `/api/campaigns/${fixture.campaign.id}/revisions`;
  const revision = await fixture.request(url, "POST", { purpose: "Teste", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
  assert.equal((await fixture.request(`${url}/${revision.data.id}/approve`, "POST", {})).status, 200);
  assert.equal((await fixture.control("send")).status, 200);
  const job = fixture.jobs()[0];
  db.prepare("INSERT INTO jobs SELECT ?,?, ?, ?,email,status,?,html,?,sender,reply_to,?,provider_id,error,created FROM jobs WHERE id=?")
    .run("unbound-job", "other-tenant", "other-campaign", "other-contact", "other-mode", "tampered", "other-token", job.id);
  const statements = [
    ["UPDATE OR REPLACE jobs SET id=? WHERE id='unbound-job'", [job.id]],
    ["UPDATE OR REPLACE jobs SET token=? WHERE id='unbound-job'", [job.token]],
    ["UPDATE OR REPLACE jobs SET campaign=?,contact=?,mode=? WHERE id='unbound-job'", [job.campaign, job.contact, job.mode]],
    ["UPDATE OR REPLACE jobs SET id=?,mode=?,token=? WHERE id='unbound-job'", [job.id, job.mode, job.token]],
  ];
  for (const foreignKeys of ["OFF", "ON"]) {
    for (const recursive of ["OFF", "ON"]) {
      db.exec(`PRAGMA foreign_keys=${foreignKeys}; PRAGMA recursive_triggers=${recursive};`);
      for (const [sql, values] of statements) {
        assert.throws(() => db.prepare(sql).run(...values), /imutável/);
        assert.equal(db.prepare("SELECT subject FROM jobs WHERE id=?").get(job.id).subject, job.subject);
        assert.equal(db.prepare("SELECT subject FROM jobs WHERE id='unbound-job'").get().subject, "tampered");
        assert.equal(requireApprovedJob(fixture.store, { appUrl: "https://posta.example.com", tenant: fixture.tenant, campaign: job.campaign, job: job.id, revision: revision.data.id, status: job.status }), true);
      }
      assert.equal(db.prepare("UPDATE jobs SET status=status WHERE id=?").run(job.id).changes, 1);
      assert.equal(db.prepare("UPDATE jobs SET subject=subject WHERE id='unbound-job'").run().changes, 1);
    }
  }
});

test("REPLACE de contato invalida o tenant anterior mesmo sem recursive_triggers", async (t) => {
  const fixture = await queueFixture();
  t.after(() => fixture.close());
  const db = fixture.store.db;
  db.exec("PRAGMA recursive_triggers=OFF");
  db.exec(APPROVAL_SCHEMA_SQL);
  db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("tenant-outro", "Outro", 0, "{}");
  const url = `/api/campaigns/${fixture.campaign.id}/revisions`;
  const revision = await fixture.request(url, "POST", { purpose: "Teste", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
  assert.equal((await fixture.request(`${url}/${revision.data.id}/approve`, "POST", {})).status, 200);
  db.prepare("INSERT OR REPLACE INTO contacts SELECT id,?,email,name,tag,status,consent,source,created FROM contacts WHERE id=?").run("tenant-outro", fixture.contacts[0].id);
  assert.ok(db.prepare("SELECT invalidated_at FROM campaign_approvals WHERE revision=?").get(revision.data.id).invalidated_at);
  assert.equal((await fixture.control("send")).status, 409);
});

test("colisões REPLACE de contatos invalidam todos os tenants afetados nas quatro configurações SQLite", () => {
  for (const foreignKeys of ["OFF", "ON"]) {
    for (const recursive of ["OFF", "ON"]) {
      for (const action of ["update-id-only", "update-id", "update-email", "update-both", "insert-id", "insert-email", "insert-both", "ordinary"]) {
        const db = new DatabaseSync(":memory:");
        try {
          db.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL);
          for (const tenant of ["a", "b", "c", "unaffected"]) {
            db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run(tenant, tenant, 0, "{}");
            db.prepare("INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)").run(`id-${tenant}`, tenant, `${tenant}@example.invalid`, tenant, "tag", "subscribed", 1, "fixture", "2026-11-03T00:00:00Z");
          }
          for (const tenant of ["a", "b", "c", "unaffected"]) {
            const revision = `revision-${tenant}`;
            db.prepare("INSERT INTO campaign_revisions(id,tenant,campaign,created_by,created_at,version_hash,audience_hash,payload,window_start,window_end) VALUES(?,?,?,?,?,?,?,?,?,?)").run(revision, tenant, `campaign-${tenant}`, "owner", "2026-11-03T00:00:00Z", "v", "a", JSON.stringify({ audience: { eligible: [] } }), "2026-11-03T00:00:00Z", "2099-01-01T00:00:00Z");
            db.prepare("INSERT INTO campaign_approvals(id,tenant,campaign,revision,actor,approved_at) VALUES(?,?,?,?,?,?)").run(`approval-${tenant}`, tenant, `campaign-${tenant}`, revision, "owner", "2026-11-03T00:00:00Z");
          }
          db.exec(`PRAGMA foreign_keys=${foreignKeys}; PRAGMA recursive_triggers=${recursive};`);
          const update = db.prepare("UPDATE OR REPLACE contacts SET id=?, tenant=?, email=? WHERE id='id-a'");
          const insert = db.prepare("INSERT OR REPLACE INTO contacts VALUES(?,?,?,?,?,?,?,?,?)");
          if (action === "update-id-only") db.prepare("UPDATE OR REPLACE contacts SET id=? WHERE id='id-a'").run("id-b");
          if (action === "update-id") update.run("id-b", "a", "a-new@example.invalid");
          if (action === "update-email") update.run("id-a", "b", "b@example.invalid");
          if (action === "update-both") update.run("id-b", "c", "c@example.invalid");
          if (action === "insert-id") insert.run("id-b", "a", "new@example.invalid", "Novo", "tag", "subscribed", 1, "fixture", "2026-11-03T00:00:00Z");
          if (action === "insert-email") insert.run("new-id", "b", "b@example.invalid", "Novo", "tag", "subscribed", 1, "fixture", "2026-11-03T00:00:00Z");
          if (action === "insert-both") insert.run("id-b", "c", "c@example.invalid", "Novo", "tag", "subscribed", 1, "fixture", "2026-11-03T00:00:00Z");
          if (action === "ordinary") db.prepare("UPDATE contacts SET name='Alterado' WHERE id='id-a'").run();
          const expected = {
            "update-id-only": ["a", "b"], "update-id": ["a", "b"], "update-email": ["a", "b"], "update-both": ["a", "b", "c"],
            "insert-id": ["a", "b"], "insert-email": ["b"], "insert-both": ["b", "c"], ordinary: ["a"],
          }[action];
          for (const tenant of ["a", "b", "c", "unaffected"]) {
            for (const table of ["campaign_revisions", "campaign_approvals"]) {
              const row = db.prepare(`SELECT invalidated_at FROM ${table} WHERE tenant=?`).get(tenant);
              assert.equal(Boolean(row.invalidated_at), expected.includes(tenant), `${foreignKeys}/${recursive}/${action}/${tenant}/${table}`);
            }
          }
          if (action === "update-id") {
            db.prepare("UPDATE contacts SET id='id-a' WHERE id='id-b'").run();
            assert.ok(db.prepare("SELECT invalidated_at FROM campaign_approvals WHERE tenant='b'").get().invalidated_at);
          }
        } finally { db.close(); }
      }
    }
  }
});

test("REPLACE de tenant invalida revisão mesmo sem disparar DELETE", async (t) => {
  const fixture = await queueFixture();
  t.after(() => fixture.close());
  const db = fixture.store.db;
  db.exec("PRAGMA recursive_triggers=OFF; PRAGMA foreign_keys=OFF");
  db.exec(APPROVAL_SCHEMA_SQL);
  const url = `/api/campaigns/${fixture.campaign.id}/revisions`;
  const revision = await fixture.request(url, "POST", { purpose: "Teste", windowStart: "2020-01-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" });
  assert.equal((await fixture.request(`${url}/${revision.data.id}/approve`, "POST", {})).status, 200);
  db.prepare("INSERT OR REPLACE INTO tenants SELECT id,name,demo,settings FROM tenants WHERE id=?").run(fixture.tenant);
  assert.ok(db.prepare("SELECT invalidated_at FROM campaign_approvals WHERE revision=?").get(revision.data.id).invalidated_at);
  assert.equal((await fixture.control("send")).status, 409);
});
