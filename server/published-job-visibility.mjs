import {effectiveCampaignStatusSQL} from './campaign-runtime-status.mjs';
// A fixed read relation, selected from the installed schema. Legacy queues
// remain unchanged; staged rows never become visible merely by changing status.
export function publishedJobsSource(db) {
  const staging = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='campaign_schedule_staging'").get();
  if (!staging) return 'jobs';
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='posta_visible_jobs'").get()) throw new Error('Visibilidade da fila indisponível.');
  return 'posta_visible_jobs';
}
export function claimPublishedJob(db,tenant,id) {
  const source=publishedJobsSource(db);
  return db.prepare(`UPDATE jobs SET status='processing' WHERE id=? AND tenant=? AND status IN ('queued','staged') AND EXISTS(SELECT 1 FROM ${source} v WHERE v.id=jobs.id AND v.tenant=jobs.tenant AND v.status='queued') AND EXISTS(SELECT 1 FROM entities c WHERE c.id=jobs.campaign AND c.tenant=jobs.tenant AND c.kind='campaigns' AND (${effectiveCampaignStatusSQL(db)})='queued')`).run(id,tenant);
}
export function cancelPublishedJobs(db,tenant,campaign) {
  const source=publishedJobsSource(db);
  return db.prepare(`UPDATE jobs SET status='cancelled' WHERE tenant=? AND campaign=? AND status IN ('queued','staged') AND EXISTS(SELECT 1 FROM ${source} v WHERE v.id=jobs.id AND v.tenant=jobs.tenant AND v.status='queued')`).run(tenant,campaign);
}

// A historical automatic attempt alone never authorizes the worker. Only the
// exact published, journalled staging lineage can account for its own marker.
export function assertPublishedScheduleHistory(db,tenant,campaign,jobId) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='campaign_schedule_auto_attempts'").get()) throw new Error('Histórico de tentativas indisponível.');
  const attempts=db.prepare('SELECT * FROM campaign_schedule_auto_attempts WHERE tenant=? AND campaign=?').all(tenant,campaign);
  if(!attempts.length)return;
  if(publishedJobsSource(db)!=='posta_visible_jobs' || !jobId)throw new Error('Tentativa de agendamento requer reconciliação.');
  for(const attempt of attempts) {
    const row=db.prepare("SELECT h.intent_id FROM campaign_schedule_staging h JOIN campaign_schedule_staged_jobs b ON b.intent_id=h.intent_id JOIN campaign_schedule_materializations m ON m.intent_id=h.intent_id JOIN campaign_schedule_intents i ON i.id=h.intent_id WHERE h.intent_id=? AND h.tenant=? AND h.campaign=? AND h.state='published' AND h.staged_count=h.total AND b.job=? AND b.tenant=h.tenant AND m.tenant=h.tenant AND m.campaign=h.campaign AND m.revision=h.revision AND m.job_count=h.total AND i.tenant=h.tenant AND i.campaign=h.campaign AND i.revision=h.revision AND m.mode=i.mode").get(attempt.intent_id,tenant,campaign,jobId);
    if(!row)throw new Error('Tentativa de agendamento requer reconciliação.');
  }
}
