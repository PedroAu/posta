import test from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../server/db.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { approveCampaignRevision, createCampaignRevision, requireApprovedJob } from "../server/campaign-approvals.mjs";
import { renderEmail } from "../server/domain.mjs";
import { CONSENT_LEDGER_SCHEMA_SQL } from "../server/consent-ledger.mjs";

test("revisão de 15 mil contatos preserva público, exclusões e ordenação", { timeout: 30000 }, () => {
  const store = createStore(":memory:");
  try {
    store.db.exec(APPROVAL_SCHEMA_SQL);
    store.db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "Empresa", 0, JSON.stringify({ company: "Empresa", address: "Rua Exemplo, 123" }));
    const insert = store.db.prepare("INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)");
    const suppress = store.db.prepare("INSERT INTO suppressions VALUES(?,?,?)");
    store.db.exec("BEGIN");
    for (let i = 0; i < 15000; i++) {
      const id = String(i).padStart(5, "0");
      const email = `contato${id}@example.invalid`;
      insert.run(id, "t", email, `Pessoa ${id}`, "Cursos", i % 101 === 0 ? "unsubscribed" : "subscribed", 1, "fixture", "2026-11-03");
      if (i % 137 === 0) suppress.run("t", email, "2026-11-03");
    }
    store.db.exec("COMMIT");
    const campaign = store.save("t", "campaigns", { name: "Curso", subject: "Convite", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Cursos", blocks: [{ id: "b1", type: "text", content: "Olá", url: "", color: "#45354d" }] });
    const now = Date.parse("2026-11-10T12:00:00Z");
    const result = createCampaignRevision(store, { tenant: "t", actor: "u", campaign: campaign.id, purpose: "Curso", windowStart: "2026-11-10T11:00:00Z", windowEnd: "2026-11-10T13:00:00Z", now });
    const payload = JSON.parse(store.db.prepare("SELECT payload FROM campaign_revisions WHERE id=?").get(result.id).payload);
    const requested = Array.from({ length: 15000 }, (_, i) => `contato${String(i).padStart(5, "0")}@example.invalid`).sort();
    const excluded = requested.filter((_, i) => i % 101 === 0 || i % 137 === 0);
    assert.deepEqual(payload.audience.requested, requested);
    assert.deepEqual(payload.audience.excluded, excluded);
    assert.deepEqual(payload.audience.eligible.map(({ id }) => id), Array.from({ length: 15000 }, (_, i) => i).filter((i) => i % 101 !== 0 && i % 137 !== 0).map((i) => String(i).padStart(5, "0")));
    assert.deepEqual(result.counts, { requested: 15000, eligible: 15000 - excluded.length, excluded: excluded.length });
  } finally {
    store.db.close();
  }
});

test("checagem pontual de lote de 15 mil jobs não reconstrói audiência", { timeout: 30000 }, (t) => {
  const store = createStore(":memory:");
  try {
    store.db.exec(APPROVAL_SCHEMA_SQL + CONSENT_LEDGER_SCHEMA_SQL);
    store.db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t", "Empresa", 0, JSON.stringify({ company: "Empresa", address: "Rua Exemplo, 123" }));
    const insertContact = store.db.prepare("INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)");
    store.db.exec("BEGIN");
    for (let i = 0; i < 15000; i++) insertContact.run(`c${i}`, "t", `c${i}@example.invalid`, `Pessoa ${i}`, "Cursos", "subscribed", 1, "fixture", "2026-11-03");
    store.db.exec("COMMIT");
    const campaign = store.save("t", "campaigns", { name: "Curso", subject: "Convite", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Cursos", blocks: [{ id: "b1", type: "text", content: "Olá", url: "", color: "#45354d" }] });
    const now = Date.parse("2026-11-10T12:00:00Z");
    const input = { tenant: "t", actor: "u", campaign: campaign.id, purpose: "Curso", windowStart: "2026-11-10T11:00:00Z", windowEnd: "2026-11-10T13:00:00Z", now };
    const revision = createCampaignRevision(store, input);
    store.db.prepare("INSERT INTO intake_revision_purpose VALUES(?,?,?,?)").run(revision.id, "t", campaign.id, "Curso");
    const approved = JSON.parse(store.db.prepare("SELECT payload FROM campaign_revisions WHERE id=?").get(revision.id).payload);
    approveCampaignRevision(store, { ...input, revision: revision.id });
    store.save("t", "campaigns", { ...campaign, status: "queued", sendMode: "smtp", approvalRevision: revision.id }, campaign.id);
    const insertJob = store.db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const bind = store.db.prepare("INSERT INTO campaign_job_approvals VALUES(?,?,?,?)");
    const epoch = store.db.prepare("INSERT INTO intake_subscription_epochs VALUES(?,?,?,?,1)");
    const grant = store.db.prepare("INSERT INTO intake_consent_audit VALUES(?,?,?,?,?,?,?,?,?)");
    const consentBinding = store.db.prepare("INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)");
    store.db.exec("BEGIN");
    for (let i = 0; i < 15000; i++) {
      const token = `token${i}`;
      epoch.run("t", `c${i}`, `epoch${i}`, "Curso");
      grant.run(`grant${i}`, "t", `c${i}`, `epoch${i}`, "Curso", "u", "grant", "consentimento sintetico", "2026-11-03T00:00:00.000Z");
      insertJob.run(`j${i}`, "t", campaign.id, `c${i}`, `c${i}@example.invalid`, "queued", "smtp", renderEmail(approved.content, { name: `Pessoa ${i}` }, approved.settings, `https://posta.example.com/u/${token}`), approved.content.subject, JSON.stringify({ name: approved.content.senderName, address: approved.content.senderEmail }), approved.content.replyTo, token, "2026-11-03");
      bind.run(`j${i}`, "t", campaign.id, revision.id);
      consentBinding.run(`j${i}`, "t", `c${i}`, `epoch${i}`, "Curso", "2026-11-03T00:00:00.000Z");
    }
    store.db.exec("COMMIT");
    store.contacts = () => { throw new Error("reconciliação global indevida"); };
    const start = performance.now();
    for (let i = 0; i < 15000; i++) requireApprovedJob(store, { tenant: "t", campaign: campaign.id, job: `j${i}`, revision: revision.id, status: "queued", appUrl: "https://posta.example.com", now });
    t.diagnostic(`15 mil guardas pontuais: ${(performance.now() - start).toFixed(0)} ms; sem provedor e sem reconstrução global`);
  } finally { store.db.close(); }
});
