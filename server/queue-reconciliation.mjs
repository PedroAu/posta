import { publishedJobsSource } from "./published-job-visibility.mjs";
import { randomUUID } from 'node:crypto';

const failure = (status, message) => Object.assign(new Error(message), { status });
const evidenceValues = new Set(['provider_reviewed', 'provider_unavailable']);
const reasons = new Set(['no_further_action', 'unable_to_confirm']);

// Diagnostic only: a prepared/uncertain attempt remains a blocker regardless
// of its operation or job state. Do not infer delivery or permit a retry.
export function listUnresolvedSendAttempts(store, tenant, { cursor = null } = {}) {
  if (cursor !== null && (typeof cursor !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(cursor))) throw failure(400, 'Cursor de tentativas inválido.');
  const { db } = store;
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='maintenance_send_attempts'").get()) throw failure(503, 'Diagnóstico de tentativas indisponível.');
  db.exec('BEGIN');
  try {
    const capturedAt = new Date().toISOString();
    const total = db.prepare("SELECT COUNT(*) n FROM maintenance_send_attempts WHERE tenant_id=? AND state IN ('prepared','uncertain')").get(tenant).n;
    const rows = db.prepare(`SELECT a.attempt_id,a.operation_id,a.job_id,a.channel,a.started_at,a.finished_at,a.state,
        j.campaign,j.status AS job_status,o.state AS operation_state,
        f.status AS feedback_status,f.created AS feedback_at
      FROM maintenance_send_attempts a
      LEFT JOIN ${publishedJobsSource(db)} j ON j.id=a.job_id AND j.tenant=a.tenant_id
      LEFT JOIN maintenance_operations o ON o.operation_id=a.operation_id
      LEFT JOIN job_feedback f ON f.job=j.id
      WHERE a.tenant_id=? AND a.state IN ('prepared','uncertain') AND (? IS NULL OR a.attempt_id>?)
      ORDER BY a.attempt_id LIMIT 101`).all(tenant, cursor, cursor);
    const more = rows.length > 100;
    const page = rows.slice(0, 100);
    db.exec('COMMIT');
    return { capturedAt, total, nextCursor: more ? page.at(-1).attempt_id : null,
      items: page.map(row => ({ attemptId: row.attempt_id, operationId: row.operation_id, jobId: row.job_id,
        campaignId: row.campaign ?? null, channel: row.channel, state: row.state, startedAt: row.started_at,
        finishedAt: row.finished_at, jobStatus: row.job_status ?? null, operationState: row.operation_state ?? null,
        feedback: row.feedback_status === null ? null : {
          status: ['delivered', 'bounced', 'complained'].includes(row.feedback_status) ? row.feedback_status : 'unrecognized',
          createdAt: typeof row.feedback_at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(row.feedback_at) && Number.isFinite(Date.parse(row.feedback_at)) ? row.feedback_at : null,
        } })) };
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}

// A failed job may represent either a confirmed failure or an ambiguous
// provider result. Never reclassify historical rows or derive delivery here.
export function listQueueReconciliation(store, tenant, { campaign = null, job = null, cursor = null } = {}) {
  let after = null;
  if (cursor !== null) {
    try {
      if (job !== null || !/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) throw new Error();
      const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
      const value = JSON.parse(decoded);
      if (!Array.isArray(value) || value.length !== 2 || value.some(x => typeof x !== 'string' || !x || Buffer.byteLength(x) > 160) || Buffer.from(decoded).toString('base64url') !== cursor) throw new Error();
      after = value;
    } catch { throw failure(400, 'Cursor de reconciliação inválido.'); }
  }
  const { db } = store;
  db.exec('BEGIN');
  try {
    const capturedAt = new Date().toISOString();
    const hasAttempts = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='maintenance_send_attempts'").get();
    const scope = "tenant=? AND status='failed' AND mode IN ('ses','smtp','ses-test') AND (? IS NULL OR campaign=?) AND (? IS NULL OR id=?)";
    const parameters = [tenant, campaign, campaign, job, job];
    const total = db.prepare(`SELECT count(*) n FROM ${publishedJobsSource(db)} WHERE ${scope}`).get(...parameters).n;
    const rows = db.prepare(`SELECT j.id,j.campaign,j.mode,j.created,j.provider_id,
      ${hasAttempts ? "EXISTS(SELECT 1 FROM maintenance_send_attempts a WHERE a.tenant_id=j.tenant AND a.job_id=j.id AND a.state IN ('prepared','uncertain'))" : 'NULL'} AS unresolved_attempt,
      d.id AS decision_id,d.actor,d.evidence,d.reason,d.created_at AS decision_at,
      f.status AS feedback_status,f.created AS feedback_at
      FROM ${publishedJobsSource(db)} j LEFT JOIN queue_reconciliation_decisions d ON d.job=j.id AND d.tenant=j.tenant
      LEFT JOIN job_feedback f ON f.job=j.id
      WHERE j.tenant=? AND j.status='failed' AND j.mode IN ('ses','smtp','ses-test')
        AND (? IS NULL OR j.campaign=?) AND (? IS NULL OR j.id=?)
        AND (? IS NULL OR j.created>? OR (j.created=? AND j.id>?))
      ORDER BY j.created,j.id LIMIT 201`).all(...parameters, after?.[0] ?? null, after?.[0] ?? null, after?.[0] ?? null, after?.[1] ?? null);
    const more = rows.length > 200;
    const page = rows.slice(0, 200);
    const items = page.map(row => ({ jobId:row.id, campaignId:row.campaign, provider:row.mode,
      createdAt:row.created, classification:'requires_review', providerId:row.provider_id,
      unresolvedAttempt:row.unresolved_attempt === null ? null : row.unresolved_attempt === 1,
      feedback:row.feedback_status ? { status:row.feedback_status, createdAt:row.feedback_at } : null,
      decision:row.decision_id ? { id:row.decision_id, actorId:row.actor, type:'closed_without_retry', evidence:row.evidence, reason:row.reason, createdAt:row.decision_at } : null }));
    db.exec('COMMIT');
    const last = page.at(-1);
    const nextCursor = more && last ? Buffer.from(JSON.stringify([last.created, last.id])).toString('base64url') : null;
    return { capturedAt, total, truncated:more, nextCursor, items };
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}

export function closeQueueReconciliation(store, { tenant, actor, job, evidence, reason }) {
  if (!evidenceValues.has(evidence) || !reasons.has(reason)) throw failure(400, 'Informe evidência e motivo válidos.');
  const { db } = store;
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='maintenance_send_attempts'").get()) throw failure(503, 'Diagnóstico de tentativas indisponível.');
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare(`SELECT id,tenant,campaign FROM ${publishedJobsSource(db)} WHERE tenant=? AND id=? AND status='failed' AND mode IN ('ses','smtp','ses-test')`).get(tenant,job);
    if (!row) throw failure(404,'Item não encontrado.');
    if (db.prepare("SELECT 1 FROM maintenance_send_attempts WHERE tenant_id=? AND job_id=? AND state IN ('prepared','uncertain') LIMIT 1").get(tenant, job)) throw failure(409, 'A tentativa de envio exige reconciliação antes do encerramento.');
    const existing = db.prepare('SELECT id,actor,evidence,reason,created_at FROM queue_reconciliation_decisions WHERE tenant=? AND job=?').get(tenant,job);
    if (existing) {
      if (existing.actor !== actor || existing.evidence !== evidence || existing.reason !== reason) throw failure(409,'Item já encerrado com outra decisão.');
      db.exec('COMMIT');
      return { id:existing.id, jobId:job, type:'closed_without_retry', evidence, reason, actorId:actor, createdAt:existing.created_at };
    }
    const id=randomUUID(), createdAt=new Date().toISOString();
    db.prepare('INSERT INTO queue_reconciliation_decisions VALUES(?,?,?,?,?,?,?,?,?)').run(id,tenant,row.campaign,job,actor,'closed_without_retry',evidence,reason,createdAt);
    db.exec('COMMIT');
    return { id, jobId:job, type:'closed_without_retry', evidence, reason, actorId:actor, createdAt };
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}
