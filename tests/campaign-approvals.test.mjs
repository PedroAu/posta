import test from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../server/db.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { createCampaignRevision, approveCampaignRevision, inspectCampaignApproval, requireCampaignApproval } from "../server/campaign-approvals.mjs";

function fixture() {
  const store = createStore(":memory:");
  store.db.exec(APPROVAL_SCHEMA_SQL);
  store.db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t1", "Empresa", 0, JSON.stringify({ company: "Empresa", address: "Rua Exemplo, 123" }));
  store.addContact("t1", { name: "Pessoa", email: "pessoa@example.invalid", tag: "Cursos", status: "subscribed", consent: true, source: "fixture" });
  const campaign = store.save("t1", "campaigns", { name: "Curso", subject: "Convite", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Cursos", blocks: [{ id: "b1", type: "text", content: "Olá", url: "", color: "#45354d" }] });
  return { store, campaign };
}

test("revisão persiste aprovação idempotente e recusa alteração de conteúdo ou audiência", () => {
  const { store, campaign } = fixture();
  try {
    const now = Date.parse("2026-11-10T12:00:00Z");
    const input = { tenant: "t1", actor: "u1", campaign: campaign.id, purpose: "Curso", windowStart: "2026-11-10T11:00:00Z", windowEnd: "2026-11-10T13:00:00Z", now };
    const review = createCampaignRevision(store, input);
    const first = approveCampaignRevision(store, { ...input, revision: review.id });
    const second = approveCampaignRevision(store, { ...input, revision: review.id });
    assert.equal(first.id, second.id);
    assert.equal(second.idempotent, true);
    assert.equal(inspectCampaignApproval(store, { ...input, revision: review.id }).current, true);
    assert.equal(requireCampaignApproval(store, input).id, review.id);
    store.save("t1", "campaigns", { ...campaign, status: "queued", sendMode: "local", queueRevision: 1 }, campaign.id);
    assert.equal(inspectCampaignApproval(store, { ...input, revision: review.id }).current, true);
    store.save("t1", "campaigns", { ...campaign, subject: "Alterado" }, campaign.id);
    store.save("t1", "campaigns", campaign, campaign.id);
    assert.throws(() => requireCampaignApproval(store, input), /sem aprovação válida/);
    assert.throws(() => approveCampaignRevision(store, { ...input, revision: review.id }), /obsoleta/);
    assert.throws(() => inspectCampaignApproval(store, { ...input, tenant: "outro", revision: review.id }), /não encontrada/);
  } finally { store.db.close(); }
});

test("mudança e reversão de audiência invalida revisão e aprovação permanentemente", () => {
  const { store, campaign } = fixture();
  try {
    const now = Date.parse("2026-11-10T12:00:00Z");
    const input = { tenant: "t1", actor: "u1", campaign: campaign.id, purpose: "Curso", windowStart: "2026-11-10T11:00:00Z", windowEnd: "2026-11-10T13:00:00Z", now };
    const review = createCampaignRevision(store, input);
    approveCampaignRevision(store, { ...input, revision: review.id });
    store.db.prepare("UPDATE contacts SET tag='Outro' WHERE tenant=?").run("t1");
    store.db.prepare("UPDATE contacts SET tag='Cursos' WHERE tenant=?").run("t1");
    assert.throws(() => store.db.prepare("UPDATE campaign_approvals SET invalidated_at=NULL, invalidation_reason=NULL WHERE revision=?").run(review.id), /imutável/);
    assert.throws(() => store.db.prepare("INSERT OR REPLACE INTO campaign_approvals SELECT * FROM campaign_approvals WHERE revision=?").run(review.id), /imutável/);
    assert.equal(inspectCampaignApproval(store, { ...input, revision: review.id }).current, false);
    assert.throws(() => requireCampaignApproval(store, input), /sem aprovação válida/);
    assert.throws(() => approveCampaignRevision(store, { ...input, revision: review.id }), /obsoleta/);
  } finally { store.db.close(); }
});

test("nova revisão invalida aprovação anterior mesmo quando finalidade ou janela mudam", () => {
  const { store, campaign } = fixture();
  try {
    const now = Date.parse("2026-11-10T12:00:00Z");
    const input = { tenant: "t1", actor: "u1", campaign: campaign.id, purpose: "Curso", windowStart: "2026-11-10T11:00:00Z", windowEnd: "2026-11-10T13:00:00Z", now };
    const first = createCampaignRevision(store, input);
    approveCampaignRevision(store, { ...input, revision: first.id });
    const second = createCampaignRevision(store, { ...input, purpose: "Outra finalidade" });
    assert.notEqual(first.versionHash, second.versionHash);
    assert.equal(inspectCampaignApproval(store, { ...input, revision: first.id }).invalidationReason, "new_revision");
    assert.throws(() => requireCampaignApproval(store, input), /sem aprovação válida/);
  } finally { store.db.close(); }
});

test("mover contato entre tenants invalida aprovações dos dois lados, sem reversão", () => {
  const { store, campaign } = fixture();
  try {
    store.db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t2", "Outra", 0, JSON.stringify({ company: "Outra", address: "Rua Dois, 456" }));
    store.addContact("t2", { name: "Outro", email: "outro@example.invalid", tag: "Cursos", status: "subscribed", consent: true, source: "fixture" });
    const other = store.save("t2", "campaigns", { ...campaign, id: "outra-campanha" }, "outra-campanha");
    const now = Date.parse("2026-11-10T12:00:00Z");
    const common = { actor: "owner", purpose: "Curso", windowStart: "2026-11-10T11:00:00Z", windowEnd: "2026-11-10T13:00:00Z", now };
    const a = { ...common, tenant: "t1", campaign: campaign.id };
    const b = { ...common, tenant: "t2", campaign: other.id };
    for (const args of [a, b]) { const r = createCampaignRevision(store, args); approveCampaignRevision(store, { ...args, revision: r.id }); }
    const contact = store.contacts("t1")[0];
    store.db.prepare("UPDATE contacts SET tenant='t2' WHERE id=?").run(contact.id);
    store.db.prepare("UPDATE contacts SET tenant='t1' WHERE id=?").run(contact.id);
    for (const args of [a, b]) assert.throws(() => requireCampaignApproval(store, args), /sem aprovação válida/);
  } finally { store.db.close(); }
});

test("invalidação durante reconstrução do snapshot impede aprovação mesmo após reversão", () => {
  const { store, campaign } = fixture();
  try {
    const now = Date.parse("2026-11-10T12:00:00Z");
    const input = { tenant: "t1", actor: "u1", campaign: campaign.id, purpose: "Curso", windowStart: "2026-11-10T11:00:00Z", windowEnd: "2026-11-10T13:00:00Z", now };
    const revision = createCampaignRevision(store, input);
    approveCampaignRevision(store, { ...input, revision: revision.id });
    const original = store.contacts;
    store.contacts = (tenant) => {
      store.db.prepare("UPDATE contacts SET tag='Outro' WHERE tenant=?").run(tenant);
      store.db.prepare("UPDATE contacts SET tag='Cursos' WHERE tenant=?").run(tenant);
      return original(tenant);
    };
    assert.throws(() => requireCampaignApproval(store, input), /invalidada durante/);
  } finally { store.db.close(); }
});
