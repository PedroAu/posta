import { supportedApplicationSchema } from "./supported-application-schema.mjs";
import { publishedJobsSource, claimPublishedJob, assertPublishedScheduleHistory } from "./published-job-visibility.mjs";
// Internal building block for operation attribution. It is not yet connected to
// app.mjs, does not attest host identity or fence a process, and never resumes
// maintenance or authorizes a provider call. Integrators must prove those gates.
import { randomBytes, randomUUID } from "node:crypto";
import { captureAttemptDelivery } from "./attempt-delivery-binding.mjs";
import { inspectDatabase, loadMigrations } from "./migrations/runner.mjs";
import { maintenanceActive } from "./maintenance.mjs";
import { requireApprovedJob } from "./campaign-approvals.mjs";
import { checkCampaign, renderEmail } from "./domain.mjs";

const prefix = "posta_maintenance_lease:";
const opaqueId = (value) => typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value);
const required = (value) => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 512;
const testJobProjection = (job) => JSON.stringify([job.id, job.tenant, job.campaign, job.contact, job.email, job.mode, job.html, job.subject, job.sender, job.reply_to, job.token, job.created]);
function requestSession(request) {
  const cookie = request.headers?.cookie;
  if (cookie === undefined) return null;
  if (typeof cookie !== "string" || Buffer.byteLength(cookie) > 8192) throw new Error("Cookie inválido.");
  const matches = cookie.split(";").map((part) => part.trim()).filter((part) => part.startsWith("posta_session="));
  if (matches.length > 1) throw new Error("Cookie ambíguo.");
  if (!matches.length) return null;
  const token = matches[0].slice("posta_session=".length);
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Cookie inválido.");
  return token;
}

function atomic(db, fn, beforeCommit) {
  if (db.isTransaction !== false) throw new Error("Operação já possui transação ativa ou estado indisponível.");
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    if (beforeCommit) {
      const verified = beforeCommit();
      if (verified && typeof verified.then === "function") throw new Error("Guarda assíncrona indisponível.");
    }
    db.exec("COMMIT");
    return value;
  }
  catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}

/** The caller is internal trusted bootstrap; never accept identity from HTTP.
 * Identity values are only recorded, not authenticated by this module. */
export async function createMaintenanceV2({ store, identity, appUrl, testPolicy, verifySendFence }) {
  const db = store?.db;
  if (!db || db.isTransaction !== false || !opaqueId(identity?.installationId) || !opaqueId(identity?.hostId) || !opaqueId(identity?.bootId) || !required(appUrl) || (verifySendFence !== undefined && typeof verifySendFence !== "function")) throw new Error("Identidade de manutenção indisponível.");
  const migrations = await loadMigrations();
  const status = inspectDatabase(db, migrations, {});
  if (!supportedApplicationSchema(status)) throw new Error("Schema compatível de manutenção obrigatório.");
  const context = Object.freeze({ installationId: identity.installationId, hostId: identity.hostId, bootId: identity.bootId, instanceId: randomUUID() });
  // Captured by trusted bootstrap only; never supply this policy from HTTP.
  // Provider readiness and the non-bypassable send fence remain external gates.
  const policy = testPolicy?.enabled === true && required(testPolicy.owner) && required(testPolicy.sender)
    ? Object.freeze({ enabled: true, owner: testPolicy.owner.toLowerCase(), sender: testPolicy.sender }) : Object.freeze({ enabled: false });
  const capabilities = new WeakMap();
  const attempts = new WeakMap();
  const httpWork = new WeakMap();
  const sendSections = new WeakMap();

  // The verifier is fixed by the trusted bootstrap. A caller of finish cannot
  // supply a callback or claim its own authority. No real verifier exists yet;
  // absence of one keeps all V2 completion paths closed.
  function verifyFence(fence, generation) {
    if (typeof verifySendFence !== "function" || !fence || typeof fence !== "object") throw new Error("Guarda de envio indisponível.");
    const result = verifySendFence(fence);
    if (result && typeof result.then === "function") {
      // Reject asynchronous verifiers without leaving a rejected Promise
      // unobserved; this does not cancel work they already started.
      Promise.resolve(result).catch(() => {});
      throw new Error("Guarda de envio indisponível.");
    }
    if (!result || result.valid !== true || result.held !== true || typeof result.generation !== "string" || !result.generation || (generation !== undefined && result.generation !== generation)) throw new Error("Guarda de envio indisponível.");
    return result.generation;
  }

  function openSendSection(fence) {
    const generation = verifyFence(fence);
    const section = Object.freeze(Object.create(null));
    sendSections.set(section, { fence, generation, active: true, attempt: null });
    return section;
  }

  function assertSendSection(section, attempt) {
    const state = sendSections.get(section);
    if (!state?.active || (attempt !== undefined && state.attempt !== attempt)) throw new Error("Guarda de envio indisponível.");
    verifyFence(state.fence, state.generation);
  }

  function reserveSendAttempt(section) {
    assertSendSection(section);
    const sectionState = sendSections.get(section);
    if (sectionState.attempt) throw new Error("Tentativa indisponível.");
    const attempt = Object.freeze(Object.create(null));
    sectionState.attempt = attempt;
    return attempt;
  }

  function closeSendSection(section) {
    const state = sendSections.get(section);
    if (!state?.active) throw new Error("Guarda de envio indisponível.");
    state.active = false;
  }

  function httpOpen(state) {
    const request = state.requestScope;
    // IncomingMessage can become destroyed after a normally completed body,
    // while the response and async handler remain open. A destroyed incomplete
    // request is aborted; completed requests instead depend on response state.
    return state.kind === "http" && !state.httpClosed && !request.aborted && !(request.destroyed && !request.complete) && !request.res.destroyed && !request.res.writableEnded && requestSession(request) === state.sessionToken;
  }

  function acquire(kind, requestScope) {
    if (!["startup", "http", "worker"].includes(kind)) throw new Error("Tipo de operação inválido.");
    if (kind === "http" && (requestScope === null || typeof requestScope !== "object" || typeof requestScope.once !== "function" || typeof requestScope.removeListener !== "function" || !requestScope.res || requestScope.res.req !== requestScope || typeof requestScope.res.once !== "function" || typeof requestScope.res.removeListener !== "function")) throw new Error("Contexto HTTP indisponível.");
    if (kind !== "http" && requestScope !== undefined) throw new Error("Contexto inesperado.");
    const sessionToken = kind === "http" ? requestSession(requestScope) : null;
    const state = { kind, requestScope, sessionToken, httpClosed: false, pendingWork: 0, released: false };
    if (kind === "http" && !httpOpen(state)) throw new Error("Contexto HTTP encerrado.");
    const id = randomUUID();
    const leaseKey = prefix + id;
    const result = atomic(db, () => {
      if (maintenanceActive(db)) return false;
      const timestamp = new Date().toISOString();
      db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(leaseKey, kind);
      db.prepare("INSERT INTO maintenance_operations VALUES(?,?,?,?,?,?,?,?,?,?)").run(id, leaseKey, kind, context.installationId, context.instanceId, context.hostId, context.bootId, timestamp, null, "open");
      return true;
    });
    if (!result) return null;
    const token = Object.freeze(Object.create(null));
    Object.assign(state, { id, leaseKey });
    if (kind === "http") {
      state.onAbort = () => { state.httpClosed = true; };
      state.onRequestClose = () => { if (!requestScope.complete) state.httpClosed = true; };
      state.onResponseEnd = () => { state.httpClosed = true; };
      requestScope.once("aborted", state.onAbort);
      requestScope.once("close", state.onRequestClose);
      requestScope.res.once("finish", state.onResponseEnd);
      requestScope.res.once("close", state.onResponseEnd);
      if (!httpOpen(state)) state.httpClosed = true;
    }
    capabilities.set(token, state);
    return token;
  }

  function active(token, expectedKind) {
    const state = capabilities.get(token);
    if (!state || state.released || (expectedKind && state.kind !== expectedKind)) throw new Error("Capacidade indisponível.");
    const row = db.prepare("SELECT o.state,o.kind,m.value FROM maintenance_operations o LEFT JOIN meta m ON m.key=o.lease_key WHERE o.operation_id=? AND o.lease_key=? AND o.installation_id=? AND o.instance_id=? AND o.host_id=? AND o.boot_id=?").get(state.id, state.leaseKey, context.installationId, context.instanceId, context.hostId, context.bootId);
    if (!row || row.state !== "open" || row.kind !== state.kind || row.value !== state.kind) throw new Error("Operação inconsistente.");
    return state;
  }

  function assertWorkerWork(token) {
    active(token, "worker");
    if (maintenanceActive(db)) throw new Error("Posta em manutenção.");
  }

  function release(token) {
    const state = capabilities.get(token);
    if (!state) throw new Error("Capacidade indisponível.");
    if (state.released) {
      const row = db.prepare("SELECT state FROM maintenance_operations WHERE operation_id=? AND lease_key=?").get(state.id, state.leaseKey);
      if (row?.state !== "closed" || db.prepare("SELECT 1 FROM meta WHERE key=?").get(state.leaseKey)) throw new Error("Operação inconsistente.");
      return;
    }
    if (state.pendingWork !== 0) throw new Error("Trabalho HTTP pendente.");
    atomic(db, () => {
      active(token);
      if (db.prepare("SELECT 1 FROM maintenance_send_attempts WHERE operation_id=? AND state='prepared'").get(state.id)) throw new Error("Tentativa pendente.");
      if (db.prepare("UPDATE maintenance_operations SET state='closed',ended_at=? WHERE operation_id=? AND state='open'").run(new Date().toISOString(), state.id).changes !== 1) throw new Error("Operação inconsistente.");
      if (db.prepare("DELETE FROM meta WHERE key=? AND value=?").run(state.leaseKey, state.kind).changes !== 1) throw new Error("Lease inconsistente.");
    });
    state.released = true;
    if (state.kind === "http") {
      state.requestScope.removeListener("aborted", state.onAbort);
      state.requestScope.removeListener("close", state.onRequestClose);
      state.requestScope.res.removeListener("finish", state.onResponseEnd);
      state.requestScope.res.removeListener("close", state.onResponseEnd);
    }
  }

  // Middleware must begin tracking before the asynchronous handler starts and
  // end only after all work has settled. A closed response does not end work.
  function beginHttpWork(token, requestScope) {
    const state = active(token, "http");
    if (state.requestScope !== requestScope || !httpOpen(state)) throw new Error("Contexto HTTP encerrado.");
    const work = Object.freeze(Object.create(null));
    httpWork.set(work, { token, active: true, outstanding: 0 });
    state.pendingWork++;
    return work;
  }

  function endHttpWork(token, work) {
    const state = active(token, "http");
    const current = httpWork.get(work);
    if (!current || current.token !== token || !current.active || current.outstanding !== 0) throw new Error("Trabalho HTTP pendente.");
    current.active = false;
    state.pendingWork--;
  }

  // Performs all existing queued-job checks and the V2 attempt insert in a
  // single transaction. The job selector comes from trusted worker state.
  function assertScheduleHistoryAvailable(tenant, campaign, jobId) {
    assertPublishedScheduleHistory(db, tenant, campaign, jobId);
  }

  function claimWorker(token, { tenant, jobId }, section) {
    if (!required(tenant) || !required(jobId)) throw new Error("Job indisponível.");
    const attempt = reserveSendAttempt(section);
    const attemptId = randomUUID();
    atomic(db, () => {
      const operation = active(token, "worker");
      if (maintenanceActive(db)) throw new Error("Posta em manutenção.");
      // A prior ambiguous call, including one belonging to a closed operation,
      // blocks all new calls until an approved recovery protocol exists.
      if (db.prepare("SELECT 1 FROM maintenance_send_attempts WHERE state IN ('prepared','uncertain') LIMIT 1").get()) throw new Error("Tentativa pendente de reconciliação.");
      const job = db.prepare(`SELECT * FROM ${publishedJobsSource(db)} WHERE id=? AND tenant=? AND status='queued' AND mode IN ('ses','smtp')`).get(jobId, tenant);
      if (!job) throw new Error("Job indisponível.");
      assertScheduleHistoryAvailable(tenant, job.campaign, job.id);
      const campaign = store.get(tenant, "campaigns", job.campaign);
      if (campaign?.status !== "queued" || !campaign.approvalRevision) throw new Error("Campanha indisponível.");
      requireApprovedJob(store, { tenant, campaign: job.campaign, job: job.id, revision: campaign.approvalRevision, status: "queued", appUrl });
      const contact = db.prepare("SELECT email,status,consent FROM contacts WHERE tenant=? AND id=?").get(tenant, job.contact);
      if (!contact || contact.email !== job.email || contact.status !== "subscribed" || !contact.consent || db.prepare("SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE").get(tenant, job.email)) throw new Error("Destinatário indisponível.");
      if (db.prepare("SELECT 1 FROM maintenance_send_attempts WHERE tenant_id=? AND job_id=? AND state IN ('prepared','uncertain')").get(tenant, job.id)) throw new Error("Tentativa bloqueada.");
      if (claimPublishedJob(db, tenant, job.id).changes !== 1) throw new Error("Job indisponível.");
      db.prepare("INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)").run(attemptId, operation.id, tenant, job.id, "worker", new Date().toISOString(), null, "prepared", null);
    }, () => assertSendSection(section, attempt));
    attempts.set(attempt, { token, tenant, jobId, attemptId, section, kind: "worker", started: false, done: false });
    assertSendSection(section, attempt);
    return attempt;
  }

  // Only the server-created request object may be used as scope. The session
  // determines user and tenant; request bodies do not supply either identity.
  // No provider call is authorized here, and readiness must be rechecked by a
  // future integration after all external fencing requirements are met.
  function claimSesTest(token, requestScope, work, input, section) {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input, "campaignId") || !Object.hasOwn(input, "confirmName")) throw new Error("Teste indisponível.");
    const { campaignId, confirmName } = input;
    const operationState = capabilities.get(token);
    const currentWork = httpWork.get(work);
    if (!policy.enabled || !operationState || operationState.requestScope !== requestScope || !httpOpen(operationState) || !currentWork || currentWork.token !== token || !currentWork.active || !required(operationState.sessionToken) || !required(campaignId) || !required(confirmName)) throw new Error("Teste indisponível.");
    const attempt = reserveSendAttempt(section);
    const sessionToken = operationState.sessionToken;
    const attemptId = randomUUID();
    const jobId = randomUUID();
    let scope;
    atomic(db, () => {
      const operation = active(token, "http");
      if (!httpOpen(operationState) || !currentWork.active) throw new Error("Contexto HTTP encerrado.");
      if (maintenanceActive(db)) throw new Error("Posta em manutenção.");
      if (db.prepare("SELECT 1 FROM maintenance_send_attempts WHERE state IN ('prepared','uncertain') LIMIT 1").get()) throw new Error("Tentativa pendente de reconciliação.");
      const user = db.prepare("SELECT u.id,u.tenant,u.email,t.demo,t.settings FROM sessions s JOIN users u ON u.id=s.user JOIN tenants t ON t.id=u.tenant WHERE s.token=? AND s.expires>?").get(sessionToken, Date.now());
      if (!user || user.demo !== 0 || user.email.toLowerCase() !== policy.owner) throw new Error("Sessão indisponível.");
      const campaign = store.get(user.tenant, "campaigns", campaignId);
      if (!campaign || campaign.status !== "draft" || campaign.name !== confirmName || campaign.senderEmail !== policy.sender) throw new Error("Campanha indisponível.");
      const contact = db.prepare("SELECT * FROM contacts WHERE tenant=? AND email=? COLLATE NOCASE").get(user.tenant, policy.owner);
      if (!contact || contact.email.toLowerCase() !== policy.owner || contact.status !== "subscribed" || !contact.consent || db.prepare("SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE").get(user.tenant, contact.email)) throw new Error("Destinatário indisponível.");
      if (db.prepare(`SELECT 1 FROM ${publishedJobsSource(db)} WHERE tenant=? AND campaign=? AND contact=? AND mode='ses-test'`).get(user.tenant, campaign.id, contact.id)) throw new Error("Teste já solicitado.");
      const settings = JSON.parse(user.settings);
      const checks = checkCampaign(campaign, [contact], settings, { ready: false, sender: policy.sender }).checks.filter((check) => !["Público com consentimento", "Endereço postal da empresa", "Provedor e remetente configurados"].includes(check.label));
      if (!checks.every((check) => check.ok)) throw new Error("Campanha inválida.");
      const unsubscribeToken = randomBytes(32).toString("hex");
      const timestamp = new Date().toISOString();
      db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,'processing','ses-test',?,?,?,?,?,?)")
        .run(jobId, user.tenant, campaign.id, contact.id, contact.email, renderEmail(campaign, contact, settings, `${appUrl}/u/${unsubscribeToken}`, { internalTest: true }), `[TESTE INTERNO] ${campaign.subject}`, JSON.stringify({ name: campaign.senderName, address: campaign.senderEmail }), campaign.replyTo, unsubscribeToken, timestamp);
      db.prepare("INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)").run(attemptId, operation.id, user.tenant, jobId, "ses-test", timestamp, null, "prepared", null);
      const storedJob = db.prepare(`SELECT * FROM ${publishedJobsSource(db)} WHERE tenant=? AND id=?`).get(user.tenant, jobId);
      scope = { tenant: user.tenant, userId: user.id, sessionToken, campaignId: campaign.id, campaign: JSON.stringify(campaign), settings: user.settings, contactId: contact.id, email: contact.email, jobBinding: testJobProjection(storedJob) };
    }, () => assertSendSection(section, attempt));
    currentWork.outstanding++;
    attempts.set(attempt, { token, work, tenant: scope.tenant, jobId, attemptId, section, kind: "http", scope, started: false, done: false });
    assertSendSection(section, attempt);
    return attempt;
  }

  // This transition alone cannot fence a suspended worker or an external call.
  function markStarted(attempt, section) {
    const state = attempts.get(attempt);
    if (!state || state.done || state.started || state.section !== section) throw new Error("Tentativa indisponível.");
    assertSendSection(section, attempt);
    const delivery = atomic(db, () => {
      active(state.token, state.kind);
      if (maintenanceActive(db)) throw new Error("Posta em manutenção.");
      if (state.kind === "http" && (!httpOpen(capabilities.get(state.token)) || !httpWork.get(state.work)?.active)) throw new Error("Contexto HTTP encerrado.");
      const job = db.prepare(`SELECT * FROM ${publishedJobsSource(db)} WHERE tenant=? AND id=? AND status='processing'`).get(state.tenant, state.jobId);
      const campaign = job && store.get(state.tenant, "campaigns", job.campaign);
      if (state.kind === "worker") {
        if (!campaign || campaign.status !== "queued" || !campaign.approvalRevision) throw new Error("Campanha indisponível.");
        assertScheduleHistoryAvailable(state.tenant, job.campaign, job.id);
        requireApprovedJob(store, { tenant: state.tenant, campaign: job.campaign, job: state.jobId, revision: campaign.approvalRevision, status: "processing", appUrl });
      } else {
        const scope = state.scope;
        const session = db.prepare("SELECT u.id,u.tenant,u.email,t.demo,t.settings FROM sessions s JOIN users u ON u.id=s.user JOIN tenants t ON t.id=u.tenant WHERE s.token=? AND s.expires>?").get(scope.sessionToken, Date.now());
        const contact = db.prepare("SELECT email,status,consent FROM contacts WHERE tenant=? AND id=?").get(scope.tenant, scope.contactId);
        if (!policy.enabled || !session || session.id !== scope.userId || session.tenant !== scope.tenant || session.email.toLowerCase() !== policy.owner || session.demo !== 0 || session.settings !== scope.settings || !campaign || campaign.status !== "draft" || JSON.stringify(campaign) !== scope.campaign || testJobProjection(job) !== scope.jobBinding || !contact || contact.email !== scope.email || contact.status !== "subscribed" || !contact.consent || db.prepare("SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE").get(scope.tenant, scope.email)) throw new Error("Teste indisponível.");
      }
      if (!db.prepare("SELECT 1 FROM maintenance_send_attempts WHERE attempt_id=? AND state='prepared'").get(state.attemptId)) throw new Error("Tentativa indisponível.");
      // Capture exactly the job just revalidated. A caller must not reconstruct
      // the message from a stale job read made before the attempt was claimed.
      // This id was persisted when the attempt was claimed, before the
      // provider can be called. It identifies the attempt; it is not proof of
      // provider acceptance or a replacement for the send fence.
      return captureAttemptDelivery(job, state.attemptId);
    }, () => assertSendSection(section, attempt));
    state.started = true;
    state.delivery = delivery;
    assertSendSection(section, attempt);
  }

  function deliveryJob(attempt, section) {
    const state = attempts.get(attempt);
    if (!state || !state.started || state.done || !state.delivery || state.section !== section) throw new Error("Tentativa indisponível.");
    assertSendSection(section, attempt);
    return state.delivery;
  }

  function finish(attempt, outcome, providerId, section) {
    const state = attempts.get(attempt);
    if (!state || state.done || state.section !== section || !["accepted", "uncertain", "not_started"].includes(outcome) || (outcome === "not_started" ? state.started : !state.started) || (outcome === "accepted" ? !required(providerId) : providerId != null)) throw new Error("Resultado de tentativa inválido.");
    assertSendSection(section, attempt);
    atomic(db, () => {
      active(state.token, state.kind);
      const changed = db.prepare("UPDATE maintenance_send_attempts SET state=?,finished_at=?,provider_id=? WHERE attempt_id=? AND state='prepared'").run(outcome, new Date().toISOString(), providerId ?? null, state.attemptId);
      if (changed.changes !== 1) throw new Error("Tentativa indisponível.");
      const current = db.prepare(`SELECT j.campaign,j.email,c.email AS current_email,c.status,c.consent FROM ${publishedJobsSource(db)} j LEFT JOIN contacts c ON c.id=j.contact AND c.tenant=j.tenant WHERE j.tenant=? AND j.id=?`).get(state.tenant, state.jobId);
      const blocked = !current || current.current_email !== current.email || current.status !== "subscribed" || !current.consent || db.prepare("SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE").get(state.tenant, current.email);
      // A known not-started attempt can finish after cancellation cleanup has
      // already passed its processing row. Do not recreate pending quota.
      const cancelled = state.kind === "worker" && current && store.get(state.tenant,"campaigns",current.campaign)?.status === "cancelled";
      const jobStatus = outcome === "accepted" ? "accepted" : outcome === "not_started" ? (blocked ? "suppressed" : state.kind === "http" || cancelled ? "cancelled" : "queued") : "failed";
      if (db.prepare("UPDATE jobs SET status=?,provider_id=?,error=? WHERE tenant=? AND id=? AND status='processing'").run(jobStatus, providerId ?? null, outcome === "uncertain" ? "Resultado incerto; reconciliação necessária." : null, state.tenant, state.jobId).changes !== 1) throw new Error("Job indisponível.");
    }, () => assertSendSection(section, attempt));
    state.done = true;
    if (state.kind === "http") httpWork.get(state.work).outstanding--;
  }

  return Object.freeze({ acquire, release, assertWorkerWork, beginHttpWork, endHttpWork, claimWorker, claimSesTest, markStarted, deliveryJob, openSendSection, assertSendSection, closeSendSection, finish });
}
