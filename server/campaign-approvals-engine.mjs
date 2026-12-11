import {effectiveCampaign} from './campaign-runtime-status.mjs';
import { publishedJobsSource } from "./published-job-visibility.mjs";
import { randomUUID } from "node:crypto";
import { approvalIdentity, approvalWindowState, normalizeApprovalWindow } from "./campaign-approval-contract.mjs";
import { checkCampaign, eligibleContacts, renderEmail } from "./domain-content.mjs";
import {campaignRevisionRejections} from "./campaign-revision-write-contract.mjs";

export const campaignApprovalSql = Object.freeze({
  settings: "SELECT settings FROM tenants WHERE id=?",
  suppressions: "SELECT email FROM suppressions WHERE tenant=?",
  revision: "SELECT * FROM campaign_revisions WHERE tenant=? AND campaign=? AND id=?",
  invalidateRevision: "UPDATE campaign_revisions SET invalidated_at=?,invalidation_reason='new_revision' WHERE tenant=? AND campaign=? AND invalidated_at IS NULL",
  invalidateApproval: "UPDATE campaign_approvals SET invalidated_at=?,invalidation_reason='new_revision' WHERE tenant=? AND campaign=? AND invalidated_at IS NULL",
  insertRevision: "INSERT INTO campaign_revisions(id,tenant,campaign,created_by,created_at,version_hash,audience_hash,payload,window_start,window_end) VALUES(?,?,?,?,?,?,?,?,?,?)",
  historicalRevision: `SELECT r.* FROM campaign_revisions r JOIN campaign_revision_identity i
      ON i.id=r.id AND i.tenant=r.tenant AND i.campaign=r.campaign
      WHERE r.tenant=? AND r.campaign=? AND r.id=? AND r.created_by=? AND r.created_at=?`,
  approvalScoped: "SELECT * FROM campaign_approvals WHERE tenant=? AND campaign=? AND revision=?",
  inspectApprovalScoped: "SELECT id,actor,approved_at,invalidated_at,invalidation_reason FROM campaign_approvals WHERE tenant=? AND campaign=? AND revision=?",
  insertApproval: "INSERT INTO campaign_approvals(id,tenant,campaign,revision,actor,approved_at) VALUES(?,?,?,?,?,?)",
});

const revisionRejections = new WeakMap();
export const campaignRevisionRejectionCode = error => revisionRejections.get(error);
function rejectRevision(code) {
  const {status, error: message} = campaignRevisionRejections[code];
  const error = Object.assign(new Error(message), {status});
  revisionRejections.set(error, code);
  return error;
}

export function createCampaignApprovalOperations(parseCampaign) {

const conflict = (message) => Object.assign(new Error(message), { status: 409 });
const unavailable = (message, cause) => Object.assign(new Error(message, {cause}), {status: 503});

function atomic(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try { const result = fn(); db.exec("COMMIT"); return result; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}

function snapshot(store, tenant, campaignId, window, strict = false) {
  const campaign = store.get(tenant, "campaigns", campaignId);
  if (!campaign) throw rejectRevision("campaign_not_found");
  let content;
  try {
    content = parseCampaign(campaign);
  } catch (error) {
    if (strict) throw unavailable("Conteúdo da campanha indisponível.", error);
    throw error;
  }
  delete content.scheduledAt;
  const settingsRow = store.db.prepare(campaignApprovalSql.settings).get(tenant);
  if (!settingsRow) {
    if (strict) throw unavailable("Organização indisponível.");
    throw conflict("Organização indisponível.");
  }
  const settings = JSON.parse(settingsRow.settings);
  if (strict && (typeof settings?.company !== "string" || typeof settings.address !== "string")) {
    throw new Error("Configuração da organização indisponível.");
  }
  const all = store.contacts(tenant);
  const fixedAudience = new Set(content.audienceEmails);
  const selected = content.audienceMode === "fixed"
    ? all.filter((c) => fixedAudience.has(c.email.toLowerCase()))
    : all.filter((c) => !content.segment || c.tag === content.segment);
  const suppressed = new Set(store.db.prepare(campaignApprovalSql.suppressions).all(tenant).map((r) => r.email.toLowerCase()));
  const eligible = eligibleContacts(content, selected).filter((c) => !suppressed.has(c.email.toLowerCase()));
  const requested = content.audienceMode === "fixed"
    ? [...content.audienceEmails].sort()
    : selected.map((c) => c.email.toLowerCase()).sort();
  const eligibleEmails = new Set(eligible.map((c) => c.email.toLowerCase()));
  const audience = {
    requested,
    eligible: eligible.map(({ id, email, name }) => ({ id, email, name })).sort((a, b) => a.id.localeCompare(b.id)),
    excluded: requested.filter((email) => !eligibleEmails.has(email)),
  };
  const review = checkCampaign(content, selected, settings, { ready: true, sender: content.senderEmail });
  const checks = review.checks.filter((c) => c.label !== "Provedor e remetente configurados");
  if (!eligible.length || !checks.every((c) => c.ok) || (content.audienceMode === "fixed" && audience.excluded.length)) {
    throw rejectRevision("campaign_ineligible");
  }
  const versionHash = approvalIdentity({ content, settings, window });
  const audienceHash = approvalIdentity(audience);
  return { content, settings, window, audience, checks, versionHash, audienceHash };
}

function revisionFor(db, tenant, campaign, revision) {
  const row = db.prepare(campaignApprovalSql.revision).get(tenant, campaign, revision);
  if (!row) throw rejectRevision("revision_not_found");
  return row;
}

function sameRevision(store, row, strict = false) {
  if (row.invalidated_at) return false;
  const saved = JSON.parse(row.payload);
  const current = snapshot(store, row.tenant, row.campaign, saved.window, strict);
  return current.versionHash === row.version_hash && current.audienceHash === row.audience_hash;
}

function assertOperationalWriteContext(store, now) {
  if (store?.db?.isTransaction !== true) throw unavailable("Transação indisponível.");
  if (!Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime())) {
    throw unavailable("Relógio indisponível.");
  }
}

function reviewWindow({purpose, windowStart, windowEnd, now}) {
  const window = normalizeApprovalWindow({purpose, windowStart, windowEnd});
  if (!Number.isFinite(now) || approvalWindowState(window, now) === "expired") throw rejectRevision("review_window_expired");
  return window;
}

function createCampaignRevisionLocked(store, {tenant, actor, campaign, now}, window, strict = false) {
  const data = snapshot(store, tenant, campaign, window, strict);
  const id = randomUUID();
  const createdAt = new Date(now).toISOString();
  store.db.prepare(campaignApprovalSql.invalidateRevision).run(createdAt, tenant, campaign);
  store.db.prepare(campaignApprovalSql.invalidateApproval).run(createdAt, tenant, campaign);
  store.db.prepare(campaignApprovalSql.insertRevision).run(id, tenant, campaign, actor, createdAt, data.versionHash, data.audienceHash, JSON.stringify(data), window.windowStart, window.windowEnd);
  return campaignRevisionResult(id, createdAt, data);
}

function campaignRevisionResult(id, createdAt, {versionHash, audienceHash, window, checks, audience}) {
  return {id, createdAt, versionHash, audienceHash, window, checks,
    counts: {requested: audience.requested.length, eligible: audience.eligible.length, excluded: audience.excluded.length}};
}

function readHistoricalCampaignRevision(store, {tenant, actor, campaign, revision, recordedAt}) {
  try {
    const row = store.db.prepare(campaignApprovalSql.historicalRevision).get(tenant, campaign, revision, actor, recordedAt);
    if (!row) throw unavailable("Vínculo do recibo indisponível.");
    const payload = JSON.parse(row.payload);
    assertStoredRevisionIdentity(row, payload);
    const window = normalizeApprovalWindow(payload.window);
    if (![payload.audience.requested, payload.audience.eligible, payload.audience.excluded, payload.checks].every(Array.isArray) ||
        !payload.checks.every(check => typeof check?.label === "string" && typeof check.ok === "boolean")) {
      throw unavailable("Projeção do recibo indisponível.");
    }
    const checks = payload.checks.map(({label, ok}) => ({label, ok}));
    return campaignRevisionResult(row.id, row.created_at, {...payload, versionHash: row.version_hash, audienceHash: row.audience_hash, window, checks});
  } catch (error) {
    throw unavailable("Projeção do recibo indisponível.", error);
  }
}

function createCampaignRevision(store, {tenant, actor, campaign, purpose, windowStart, windowEnd, now = Date.now()}) {
  const window = reviewWindow({purpose, windowStart, windowEnd, now});
  return atomic(store.db, () => createCampaignRevisionLocked(store, {tenant, actor, campaign, now}, window));
}

// The gateway owns the transaction and provides scoped inputs and wall time.
function createCampaignRevisionInTransaction(store, args) {
  assertOperationalWriteContext(store, args.now);
  const window = reviewWindow(args);
  return createCampaignRevisionLocked(store, args, window, true);
}

function assertStoredRevisionIdentity(row, payload) {
  if (payload.window.windowStart !== row.window_start || payload.window.windowEnd !== row.window_end ||
      approvalIdentity({content: payload.content, settings: payload.settings, window: payload.window}) !== row.version_hash ||
      approvalIdentity(payload.audience) !== row.audience_hash) {
    throw unavailable("Identidade da revisão indisponível.");
  }
}

function approveCampaignRevisionLocked(store, {tenant, actor, campaign, revision, now}, strict = false) {
  const row = revisionFor(store.db, tenant, campaign, revision);
  const payload = JSON.parse(row.payload);
  if (strict) assertStoredRevisionIdentity(row, payload);
  if (!Number.isFinite(now) || approvalWindowState(payload.window, now) === "expired") throw rejectRevision("approval_window_expired");
  if (!sameRevision(store, row, strict)) throw rejectRevision("revision_obsolete");
  const existing = strict
    ? store.db.prepare(campaignApprovalSql.approvalScoped).get(tenant, campaign, revision)
    : store.db.prepare("SELECT * FROM campaign_approvals WHERE revision=? AND tenant=?").get(revision, tenant);
  if (existing) {
    if (existing.invalidated_at) throw rejectRevision("approval_invalidated");
    return {id: existing.id, revision, actor: existing.actor, approvedAt: existing.approved_at, idempotent: true};
  }
  const id = randomUUID(), approvedAt = new Date(now).toISOString();
  store.db.prepare(campaignApprovalSql.insertApproval).run(id, tenant, campaign, revision, actor, approvedAt);
  return {id, revision, actor, approvedAt, idempotent: false};
}

function approveCampaignRevision(store, {tenant, actor, campaign, revision, now = Date.now()}) {
  return atomic(store.db, () => approveCampaignRevisionLocked(store, {tenant, actor, campaign, revision, now}));
}

function approveCampaignRevisionInTransaction(store, args) {
  assertOperationalWriteContext(store, args.now);
  return approveCampaignRevisionLocked(store, args, true);
}

function inspectCampaignApproval(store, { tenant, campaign, revision, now = Date.now(), strict = false }) {
  const row = revisionFor(store.db, tenant, campaign, revision);
  const payload = JSON.parse(row.payload);
  if (strict) assertStoredRevisionIdentity(row, payload);
  // Scheduled operations also use this engine through an existing fixed SQL
  // statement catalogue. Keep that statement stable for legacy callers.
  const approval = (strict
    ? store.db.prepare(campaignApprovalSql.inspectApprovalScoped).get(tenant, campaign, revision)
    : store.db.prepare("SELECT id,actor,approved_at,invalidated_at,invalidation_reason FROM campaign_approvals WHERE tenant=? AND revision=?").get(tenant, revision)) || null;
  let current = false;
  try {
    current = sameRevision(store, row, strict);
  } catch (error) {
    if (strict && !["campaign_not_found", "campaign_ineligible"].includes(campaignRevisionRejectionCode(error))) throw error;
  }
  const { name, subject, preheader, senderName, senderEmail, replyTo, audienceMode, audienceName, segment, blocks } = payload.content;
  return { id: row.id, versionHash: row.version_hash, audienceHash: row.audience_hash, window: payload.window, content: { name, subject, preheader, senderName, senderEmail, replyTo, audienceMode, audienceName, segment, blocks }, footer: { company: payload.settings.company, address: payload.settings.address }, checks: payload.checks, counts: { requested: payload.audience.requested.length, eligible: payload.audience.eligible.length, excluded: payload.audience.excluded.length }, invalidatedAt: row.invalidated_at, invalidationReason: row.invalidation_reason, approval, current, windowState: approvalWindowState(payload.window, now) };
}

function inspectCampaignAudience(store, { tenant, campaign, revision, group, offset, limit }) {
  if (!['requested', 'eligible', 'excluded'].includes(group) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw Object.assign(new Error("Parâmetros de paginação inválidos."), { status: 400 });
  }
  const row = revisionFor(store.db, tenant, campaign, revision);
  const audience = JSON.parse(row.payload).audience[group];
  const items = audience.slice(offset, offset + limit).map((item) => typeof item === 'string' ? item : item.email);
  return { group, offset, limit, total: audience.length, items };
}

function requireCampaignApproval(store, { tenant, campaign, revision, now = Date.now() }) {
  if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign_approvals'").get()) throw conflict("Aprovação indisponível: schema não migrado.");
  const approval = revision
    ? store.db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=? AND revision=? AND invalidated_at IS NULL").get(tenant, campaign, revision)
    : store.db.prepare("SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=? AND invalidated_at IS NULL ORDER BY approved_at DESC,id DESC LIMIT 1").get(tenant, campaign);
  if (!approval) throw conflict("Campanha sem aprovação válida.");
  const inspection = inspectCampaignApproval(store, { tenant, campaign, revision: approval.revision, now });
  if (!inspection.current || inspection.windowState !== "active") throw conflict("Aprovação obsoleta ou fora da janela.");
  if (!store.db.prepare("SELECT 1 FROM campaign_revisions r JOIN campaign_approvals a ON a.revision=r.id AND a.tenant=r.tenant AND a.campaign=r.campaign WHERE r.id=? AND r.tenant=? AND r.campaign=? AND r.invalidated_at IS NULL AND a.invalidated_at IS NULL").get(approval.revision, tenant, campaign)) throw conflict("Aprovação invalidada durante a verificação.");
  return inspection;
}

// One read statement observes the persisted claim, revision and recipient together.
// Full reconciliation happens before queue creation, under BEGIN IMMEDIATE.
function requireApprovedJob(store, { tenant, campaign, job, revision, status, appUrl, now = Date.now() }) {
  if (!Number.isFinite(now)) throw conflict("Relógio inválido.");
  if (typeof appUrl !== "string" || !appUrl) throw conflict("Origem de descadastro indisponível.");
  const row = store.db.prepare(`SELECT r.window_start, r.window_end, r.content_json, r.settings_json, m.name, j.mode, j.html, j.subject, j.sender, j.reply_to, j.token, e.data FROM campaign_job_approvals b
    JOIN ${publishedJobsSource(store.db)} j ON j.id=b.job AND j.tenant=b.tenant AND j.campaign=b.campaign
    JOIN campaign_revisions r ON r.id=b.revision AND r.tenant=b.tenant AND r.campaign=b.campaign
    JOIN campaign_approvals a ON a.revision=r.id AND a.tenant=r.tenant AND a.campaign=r.campaign
    JOIN campaign_revision_members m ON m.revision=r.id AND m.contact=j.contact AND m.email=j.email
    JOIN entities e ON e.id=j.campaign AND e.tenant=j.tenant AND e.kind='campaigns'
    JOIN contacts c ON c.id=j.contact AND c.tenant=j.tenant AND c.email=j.email
    WHERE b.job=? AND b.tenant=? AND b.campaign=? AND b.revision=? AND j.status=?
      AND r.invalidated_at IS NULL AND a.invalidated_at IS NULL
      AND c.status='subscribed' AND c.consent=1
      AND NOT EXISTS(SELECT 1 FROM suppressions s WHERE s.tenant=j.tenant AND s.email=j.email COLLATE NOCASE)`)
    .get(job, tenant, campaign, revision, status);
  if (!row) throw conflict("Job sem aprovação ou destinatário elegível.");
  if (["smtp", "ses"].includes(row.mode)) {
    if (store.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('intake_job_consent','intake_revision_purpose')").get().n !== 2)
      throw conflict("Consentimento para a finalidade aprovada indisponível.");
    const consent = store.db.prepare(`SELECT 1 FROM intake_job_consent b
      JOIN intake_subscription_epochs e ON e.tenant=b.tenant AND e.contact=b.contact AND e.epoch_id=b.epoch_id AND e.purpose_id=b.purpose_id AND e.current=1
      JOIN ${publishedJobsSource(store.db)} j ON j.id=b.job AND j.tenant=b.tenant AND j.contact=b.contact
      JOIN intake_revision_purpose p ON p.tenant=j.tenant AND p.campaign=j.campaign AND p.purpose_id=b.purpose_id
      WHERE b.job=? AND b.tenant=? AND p.revision=?`).get(job, tenant, revision);
    if (!consent) throw conflict("Job sem consentimento vigente para a finalidade aprovada.");
  }
  const window = { windowStart: row.window_start, windowEnd: row.window_end };
  const campaignState = effectiveCampaign(store.db,tenant,campaign,JSON.parse(row.data));
  if (campaignState.status !== "queued" || campaignState.approvalRevision !== revision || approvalWindowState(window, now) !== "active") throw conflict("Aprovação obsoleta ou fora da janela.");
  const content = JSON.parse(row.content_json), settings = JSON.parse(row.settings_json);
  if (row.subject !== content.subject || row.sender !== JSON.stringify({ name: content.senderName, address: content.senderEmail }) || row.reply_to !== content.replyTo || row.html !== renderEmail(content, { name: row.name }, settings, `${appUrl}/u/${row.token}`)) throw conflict("Conteúdo do job não corresponde à revisão aprovada.");
  if (row.mode !== campaignState.sendMode) throw conflict("Modo do job não corresponde à campanha aprovada.");
  return true;
}
return Object.freeze({createCampaignRevision,approveCampaignRevision,createCampaignRevisionInTransaction,approveCampaignRevisionInTransaction,readHistoricalCampaignRevision,inspectCampaignApproval,inspectCampaignAudience,requireCampaignApproval,requireApprovedJob});
}
