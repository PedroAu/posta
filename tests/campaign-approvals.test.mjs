import test from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../server/db.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { createCampaignRevision, approveCampaignRevision, inspectCampaignApproval, requireCampaignApproval } from "../server/campaign-approvals.mjs";

import { createCampaignApprovalOperations } from "../server/campaign-approvals-engine.mjs";
import { parseStoredCampaign } from "../server/campaign-content-contract.mjs";
import { operationalScheduleStore } from "../server/intake/operational-schedule-domain.mjs";

const {createCampaignRevisionInTransaction, approveCampaignRevisionInTransaction} = createCampaignApprovalOperations(parseStoredCampaign);
const transactionInput = {
  tenant: 't1', actor: 'u1', purpose: ' Curso ',
  windowStart: '2026-11-10T08:00:00-03:00', windowEnd: '2026-11-10T10:00:00-03:00',
  now: Date.parse('2026-11-10T12:00:00Z'),
};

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

test("revisar e aprovar usam somente as instruções da transação do chamador", () => {
  const {store, campaign} = fixture();
  const db = store.db;
  const input = {...transactionInput, campaign: campaign.id};
  // Match the MAIN statement view: prepare and the transaction state are
  // exposed, while transaction commands stay with the caller.
  const scopedStore = operationalScheduleStore({
    get isTransaction() { return db.isTransaction; },
    prepare: db.prepare.bind(db),
  });
  const old = createCampaignRevision(store, input);
  const previousApproval = approveCampaignRevision(store, {...input, revision: old.id});
  try {
    db.exec('BEGIN IMMEDIATE');
    const reviewed = createCampaignRevisionInTransaction(scopedStore, input);
    const approvalInput = {...input, revision: reviewed.id};
    const approved = approveCampaignRevisionInTransaction(scopedStore, approvalInput);
    assert.equal(reviewed.versionHash, old.versionHash);
    assert.equal(reviewed.audienceHash, old.audienceHash);
    assert.deepEqual(reviewed.window, {
      purpose: ' Curso ', windowStart: '2026-11-10T11:00:00.000Z', windowEnd: '2026-11-10T13:00:00.000Z',
    });
    assert.deepEqual(reviewed.counts, {requested: 1, eligible: 1, excluded: 0});
    assert.deepEqual(approveCampaignRevisionInTransaction(scopedStore, approvalInput), {...approved, idempotent: true});
    assert.equal(inspectCampaignApproval(store, {...input, revision: old.id}).invalidationReason, 'new_revision');
    assert.equal(db.isTransaction, true);
    db.exec('ROLLBACK');

    const restored = inspectCampaignApproval(store, {...input, revision: old.id});
    assert.equal(restored.current, true);
    assert.equal(restored.approval.id, previousApproval.id);
    assert.equal(restored.approval.invalidated_at, null);
    assert.throws(() => inspectCampaignApproval(store, approvalInput), {status: 404});
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM campaign_revision_members WHERE revision=?').get(reviewed.id).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM campaign_approvals WHERE revision=?').get(reviewed.id).n, 0);

    db.exec('BEGIN IMMEDIATE');
    const committed = createCampaignRevisionInTransaction(scopedStore, input);
    const committedInput = {...input, revision: committed.id};
    const committedApproval = approveCampaignRevisionInTransaction(scopedStore, committedInput);
    db.exec('COMMIT');
    assert.equal(inspectCampaignApproval(store, committedInput).approval.id, committedApproval.id);
    assert.equal(inspectCampaignApproval(store, {...input, revision: old.id}).invalidationReason, 'new_revision');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }
});

test("escritas contidas recusam transação ausente, relógio inválido, janela expirada e revisão fora do escopo", () => {
  const {store, campaign} = fixture();
  const db = store.db;
  const input = {...transactionInput, campaign: campaign.id};
  try {
    const reviewed = createCampaignRevision(store, input);
    const approvalInput = {...input, revision: reviewed.id};
    const operational = operationalScheduleStore(db);
    assert.throws(() => createCampaignRevisionInTransaction(operational, input), {status: 503});
    assert.throws(() => approveCampaignRevisionInTransaction(operational, approvalInput), {status: 503});
    db.exec('BEGIN IMMEDIATE');
    for (const now of [undefined, NaN, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => createCampaignRevisionInTransaction(operational, {...input, now}), {status: 503});
      assert.throws(() => approveCampaignRevisionInTransaction(operational, {...approvalInput, now}), {status: 503});
    }
    const now = Date.parse(input.windowEnd);
    assert.throws(() => createCampaignRevisionInTransaction(operational, {...input, now}), {status: 409});
    assert.throws(() => approveCampaignRevisionInTransaction(operational, {...approvalInput, now}), {status: 409});
    assert.throws(() => approveCampaignRevisionInTransaction(operational, {...approvalInput, tenant: 'outro'}), {status: 404});
    assert.throws(() => approveCampaignRevisionInTransaction(operational, {...approvalInput, campaign: 'outro'}), {status: 404});
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM campaign_revisions').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM campaign_approvals').get().n, 0);
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }
});

test("aprovação contida reavalia público e distingue inelegibilidade de falha de parsing", () => {
  const {store, campaign} = fixture();
  const db = store.db;
  const input = {...transactionInput, campaign: campaign.id};
  try {
    const reviewed = createCampaignRevision(store, input);
    const approvalInput = {...input, revision: reviewed.id};
    db.exec('BEGIN IMMEDIATE');
    const operational = operationalScheduleStore(db);
    const malformed = {...operational, get: (...args) => ({...operational.get(...args), subject: 42})};
    assert.throws(() => createCampaignRevisionInTransaction(malformed, input), {status: 503});
    assert.throws(() => approveCampaignRevisionInTransaction(malformed, approvalInput), {status: 503});
    const edited = {...operational, get: (...args) => ({...operational.get(...args), subject: 'Alterado'})};
    assert.throws(() => approveCampaignRevisionInTransaction(edited, approvalInput), {status: 409});

    const changed = {...operational, contacts: tenant => operational.contacts(tenant).map(contact => ({...contact, consent: false}))};
    assert.throws(() => createCampaignRevisionInTransaction(changed, input), {status: 409});
    assert.throws(() => approveCampaignRevisionInTransaction(changed, approvalInput), {status: 409});
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM campaign_revisions').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM campaign_approvals').get().n, 0);
    assert.equal(db.isTransaction, true);
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }
});
