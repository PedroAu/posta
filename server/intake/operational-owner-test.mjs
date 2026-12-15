import {createHash, randomUUID, randomBytes} from 'node:crypto';
import {captureAttemptDelivery,capturedAttemptId} from '../attempt-delivery-binding.mjs';
import {campaignApprovalSql,createCampaignApprovalOperations} from '../campaign-approvals-engine.mjs';
import {parseStoredCampaign} from '../campaign-content-contract.mjs';
import {CAMPAIGN_RUNTIME_SQL} from '../campaign-runtime-status.mjs';
import {checkCampaign, renderEmail} from '../domain-content.mjs';
import {maintenanceActive} from '../maintenance.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {SESSION_USER_SQL, findSessionUser} from '../session-identity.mjs';
import {assertOwnerTestDelivery} from '../v2-delivery-registry.mjs';
import {consentDomainFailure as failure, validOperationalOwnerEmail} from './operational-consent-domain.mjs';
import {operationalScheduleStore} from './operational-schedule-domain.mjs';

export const ownerTestKinds = Object.freeze(['owner-test-prepare','owner-test-finish']);
const {inspectCampaignApproval} = createCampaignApprovalOperations(parseStoredCampaign);
const sql = Object.freeze({
  approvals: 'SELECT revision FROM campaign_approvals WHERE tenant=? AND campaign=? AND invalidated_at IS NULL LIMIT 2',
  audience: 'SELECT * FROM contacts WHERE tenant=? ORDER BY created DESC',
  contact: 'SELECT * FROM contacts WHERE tenant=? AND email=? COLLATE NOCASE LIMIT 2',
  suppressed: 'SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE',
  prior: "SELECT 1 FROM jobs WHERE tenant=? AND campaign=? AND mode='ses-test' LIMIT 1",
  // This owner-only release is authorized for one attempt. The immutable
  // operation remains authoritative across draft changes and process exits.
  attempted: `SELECT 1 FROM maintenance_send_attempts a
    JOIN maintenance_operations o ON o.operation_id=a.operation_id
    WHERE a.channel='ses-test' AND a.tenant_id=? AND o.installation_id=? LIMIT 1`,
  operation: 'SELECT 1 FROM maintenance_operations WHERE operation_id=?',
  pending: "SELECT 1 FROM maintenance_send_attempts WHERE state IN ('prepared','uncertain') LIMIT 1",
  lease: "INSERT INTO meta(key,value) VALUES(?,'http')",
  open: "INSERT INTO maintenance_operations VALUES(?,?,'http',?,?,?,?,?,NULL,'open')",
  insert: "INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,'processing','ses-test',?,?,?,?,?,?)",
  prepare: "INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,'ses-test',?,NULL,'prepared',NULL)",
  current: `SELECT j.*, a.state AS attempt_state, a.provider_id AS attempt_provider, o.state AS operation_state
    FROM jobs j JOIN maintenance_send_attempts a ON a.job_id=j.id AND a.tenant_id=j.tenant
    JOIN maintenance_operations o ON a.operation_id=o.operation_id
    WHERE j.id=? AND j.tenant=? AND j.campaign=? AND j.mode='ses-test' AND a.channel='ses-test'
    AND a.attempt_id=? AND o.operation_id=? AND o.kind='http' AND o.installation_id=?`,
  finish: "UPDATE maintenance_send_attempts SET state=?,finished_at=?,provider_id=? WHERE attempt_id=? AND operation_id=? AND job_id=? AND tenant_id=? AND channel='ses-test' AND state='prepared' AND provider_id IS NULL",
  job: "UPDATE jobs SET status=?,provider_id=?,error=? WHERE id=? AND tenant=? AND mode='ses-test' AND status='processing' AND provider_id IS NULL",
  close: "UPDATE maintenance_operations SET state='closed',ended_at=? WHERE operation_id=? AND state='open' AND lease_key=?",
  release: "DELETE FROM meta WHERE key=? AND value='http'",
});

export const ownerTestStatements = Object.freeze([
  ...[SESSION_USER_SQL, 'SELECT value FROM meta WHERE key=?', sql.suppressed, sql.prior, sql.attempted, sql.operation, sql.pending,
    CAMPAIGN_RUNTIME_SQL.available, CAMPAIGN_RUNTIME_SQL.read, CAMPAIGN_RUNTIME_SQL.published,
    "SELECT id,data,created FROM entities WHERE tenant=? AND kind='campaigns' AND id=?"].map(query => [query,'get',ownerTestKinds[0]]),
  ...[sql.contact,sql.approvals,sql.audience,campaignApprovalSql.suppressions].map(query => [query,'all',ownerTestKinds[0]]),
  ...[campaignApprovalSql.settings,campaignApprovalSql.revision,campaignApprovalSql.inspectApprovalScoped].map(query => [query,'get',ownerTestKinds[0]]),
  ...[sql.lease,sql.open,sql.insert,sql.prepare].map(query => [query,'run',ownerTestKinds[0]]),
  [sql.current,'get',ownerTestKinds[1]],
  ...[sql.finish,sql.job,sql.close,sql.release].map(query => [query,'run',ownerTestKinds[1]]),
]);

export function authorizeOwnerTest(db, anchor, request) {
  if (!db.isTransaction || !validOperationalOwnerEmail(anchor.ownerEmail)) throw failure(503);
  const user = findSessionUser(db, request.session, Date.now());
  if (!user) throw failure(401);
  if (user.demo !== 0 || user.tenant !== anchor.tenantId || user.email?.toLowerCase() !== anchor.ownerEmail) throw failure(403);
  if (request.payload.email.toLowerCase() !== anchor.ownerEmail) throw failure(400);
  return user;
}

function inspect(db, anchor, request, config) {
  const user = authorizeOwnerTest(db, anchor, request);
  if (maintenanceActive(db)) throw failure(409);
  const {campaign:id, confirmName} = request.payload;
  const stored = operationalScheduleStore(db).get(user.tenant, 'campaigns', id);
  if (!stored) throw failure(404);
  if (stored.status !== 'draft') throw failure(409);
  const campaign = parseStoredCampaign(stored);
  if (campaign.name !== confirmName || campaign.senderEmail !== config.sender) throw failure(400);
  const contacts = db.prepare(sql.contact).all(user.tenant, anchor.ownerEmail);
  const [contact] = contacts;
  if (contacts.length !== 1 || contact.email.toLowerCase() !== anchor.ownerEmail || contact.consent !== 1 ||
      contact.status !== 'subscribed' || db.prepare(sql.suppressed).get(user.tenant, anchor.ownerEmail)) throw failure(400);
  const settings = JSON.parse(user.settings);
  const {checks} = checkCampaign(campaign,[contact],settings,{ready:false,sender:config.sender});
  const excluded = ['Público com consentimento','Endereço postal da empresa','Provedor e remetente configurados'];
  if (checks.some(check => !check.ok && !excluded.includes(check.label))) throw failure(400);
  // Resolve the approval from the authenticated tenant, never from HTTP.
  // Ambiguous active rows must not select a revision by timestamp.
  const active = db.prepare(sql.approvals).all(user.tenant,id);
  if (active.length !== 1) throw failure(409);
  const review = inspectCampaignApproval(operationalScheduleStore(db), {
    tenant:user.tenant, campaign:id, revision:active[0].revision, strict:true,
  });
  if (!review.current || review.windowState !== 'active' || review.invalidatedAt !== null ||
      !review.approval || review.approval.invalidated_at !== null || review.approval.actor !== user.id) throw failure(409);
  const approval = {revision:review.id, id:review.approval.id, at:review.approval.approved_at,
    versionHash:review.versionHash, audienceHash:review.audienceHash};
  return {campaign, contact, settings, actor:user.id, approval};
}

export function inspectNewOwnerTest(db, anchor, request, config) {
  const input = inspect(db,anchor,request,config);
  if (db.prepare(sql.prior).get(anchor.tenantId,request.payload.campaign) ||
      db.prepare(sql.attempted).get(anchor.tenantId,anchor.installationId) ||
      db.prepare(sql.operation).get(request.operationId) || db.prepare(sql.pending).get()) throw failure(409);
  return input;
}

const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
export function ownerTestPlan(anchor, request, identity, config, input) {
  const {campaign,contact,settings,actor} = input;
  const token = randomBytes(32).toString('hex');
  const job = Object.freeze({
    id:randomUUID(), tenant:anchor.tenantId, campaign:request.payload.campaign, contact:contact.id,
    email:anchor.ownerEmail, mode:'ses-test', status:'processing', token,
    html:renderEmail(campaign,contact,settings,config.appUrl+'/u/'+token,{internalTest:true}),
    subject:'[TESTE INTERNO] '+campaign.subject, sender:JSON.stringify({name:campaign.senderName,address:config.sender}),
    reply_to:campaign.replyTo, created:new Date().toISOString(),
  });
  return Object.freeze({job, identity, config, request, actor, installation:anchor.installationId,
    lease:'posta_maintenance_lease:'+request.operationId, attempt:randomUUID(), fingerprint:digest(input)});
}

export function ownerTestAuthorityId(plan, kind) {
  return digest(['posta/owner-test/v1',plan.installation,plan.job.tenant,plan.actor,plan.request.operationId,
    kind,plan.job.id,plan.attempt,plan.fingerprint]);
}
function changed(result) { if (result.changes !== 1) throw failure(503); }

export function prepareOwnerTest(db, anchor, plan) {
  const {job,identity,request,lease,installation,attempt} = plan;
  if (digest(inspectNewOwnerTest(db,anchor,request,plan.config)) !== plan.fingerprint) throw failure(503);
  changed(db.prepare(sql.lease).run(lease));
  changed(db.prepare(sql.open).run(request.operationId,lease,installation,identity.coordinatorInvocationId,
    identity.hostId,identity.bootId,job.created));
  changed(db.prepare(sql.insert).run(job.id,job.tenant,job.campaign,job.contact,job.email,job.html,job.subject,
    job.sender,job.reply_to,job.token,job.created));
  changed(db.prepare(sql.prepare).run(attempt,request.operationId,job.tenant,job.id,job.created));
}

function current(db, plan, acceptedId = null) {
  const {job,attempt,request,installation} = plan;
  const row = db.prepare(sql.current).get(job.id,job.tenant,job.campaign,attempt,request.operationId,installation);
  if (!row || Object.keys(job).some(key => key !== 'status' && row[key] !== job[key]) ||
      row.status !== (acceptedId ? 'accepted' : 'processing') || row.provider_id !== acceptedId ||
      row.attempt_state !== (acceptedId ? 'accepted' : 'prepared') || row.attempt_provider !== acceptedId ||
      row.operation_state !== (acceptedId ? 'closed' : 'open')) throw failure(503);
}

export function assertOwnerTestCurrent(db, anchor, plan) {
  if (digest(inspect(db,anchor,plan.request,plan.config)) !== plan.fingerprint ||
      db.prepare('SELECT value FROM meta WHERE key=?').get(plan.lease)?.value !== 'http') throw failure(503);
  current(db,plan);
}

export function ownerTestDelivery(db, anchor, plan) {
  assertOwnerTestCurrent(db,anchor,plan);
  return captureAttemptDelivery(plan.job,plan.attempt);
}

// The in-memory transition is deliberately irreversible. After a restart the
// private plan is gone and no new decision can close a prepared attempt.
const started = new WeakSet();
export function markOwnerTestStarted(plan, delivery) {
  if (started.has(plan) || capturedAttemptId(delivery) !== plan.attempt) throw failure(503);
  started.add(plan);
}

export function finishOwnerTest(db, plan, providerId, notStarted) {
  if (notStarted === started.has(plan) || (notStarted && providerId !== null)) throw failure(503);
  const {job,attempt,request,lease} = plan;
  current(db,plan);
  const now = new Date().toISOString();
  const outcome = notStarted ? 'not_started' : providerId ? 'accepted' : 'uncertain';
  const status = notStarted ? 'cancelled' : providerId ? 'accepted' : 'failed';
  changed(db.prepare(sql.finish).run(outcome,now,providerId,
    attempt,request.operationId,job.id,job.tenant));
  changed(db.prepare(sql.job).run(status,providerId,
    outcome === 'uncertain' ? 'Resultado incerto; reconciliação necessária.' : null,job.id,job.tenant));
  changed(db.prepare(sql.close).run(now,request.operationId,lease));
  changed(db.prepare(sql.release).run(lease));
}

export function ownerTestReceipt(db, anchor, plan, providerId) {
  if (!providerId || authorizeOwnerTest(db,anchor,plan.request).id !== plan.actor) throw failure(503);
  current(db,plan,providerId);
  return Object.freeze({operationId:plan.request.operationId, campaign:plan.job.campaign,
    id:plan.job.id, email:plan.job.email, status:'accepted'});
}

// Only trusted coordinator composition supplies this adapter and fence. FD7
// never receives a provider handle. A diagnostic channel alone cannot send.
export function captureOwnerTestProvider(value, config) {
  if (!value) throw failure(403);
  const {delivery,withSendFence,verifySendFence,assertSendingAllowed,hostId} = capturePlainData(value,
    ['delivery','withSendFence','verifySendFence','assertSendingAllowed','hostId']);
  if (typeof hostId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(hostId) ||
      typeof assertSendingAllowed !== 'function' || typeof withSendFence !== 'function' || typeof verifySendFence !== 'function' ||
      !Object.isFrozen(delivery) || delivery?.mode !== 'ses' || delivery.owner !== config.ownerEmail) throw failure(403);
  try { assertOwnerTestDelivery(delivery,config); } catch { throw failure(403); }
  function check() {
    const status = delivery.status({email:config.ownerEmail,demo:false});
    const remaining = delivery.remaining();
    if (status?.testEnabled !== true || status.testReady !== true || status.testRecipient !== config.ownerEmail ||
        status.ready !== false || status.sender !== config.sender || status.region !== config.region ||
        status.identity !== config.identity || !Number.isFinite(remaining) || remaining < 1 ||
        delivery.canSendNow() !== true) throw failure(403);
  }
  return Object.freeze({check, hostId, assertSendingAllowed, withSendFence, verifySendFence, send:delivery.sendV2});
}
