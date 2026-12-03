import { publishedJobsSource } from "./published-job-visibility.mjs";
// Fixed aggregate projection shared by legacy HTTP and the authenticated main
// owner. No recipient, message, credential, token or callback crosses FD7.
export function campaignReportInTransaction(db,{tenant,campaign,now=()=>new Date()}) {
 if(!tenant||!campaign||db.isTransaction!==true)throw new Error('Relatório indisponível.');
    if (!db.prepare("SELECT 1 FROM entities WHERE tenant=? AND kind='campaigns' AND id=?").get(tenant, campaign)) {
      return null;
    }
    const rows = db.prepare(`SELECT j.mode,j.status,f.status AS feedback,COUNT(*) AS n
      FROM ${publishedJobsSource(db)} j LEFT JOIN job_feedback f ON f.job=j.id
      WHERE j.tenant=? AND j.campaign=? GROUP BY j.mode,j.status,f.status`).all(tenant, campaign);
    const stamp = now();
    if (!(stamp instanceof Date) || !Number.isFinite(stamp.getTime())) throw new Error('Relatório indisponível.');
    const capturedAt = stamp.toISOString();
    const group = () => ({ total: 0, queued: 0, processing: 0, accepted: 0, suppressed: 0, cancelled: 0, failedOrUncertain: 0, simulated: 0, other: 0, feedback: { delivered: 0, bounced: 0, complained: 0, other: 0 } });
    const actual = group(); const simulation = group(); const unclassified = group();
    const statuses = { queued: 'queued', processing: 'processing', accepted: 'accepted', suppressed: 'suppressed', cancelled: 'cancelled', failed: 'failedOrUncertain', simulated: 'simulated' };
    for (const row of rows) {
      const target = ['ses', 'smtp'].includes(row.mode) ? actual : ['local', 'ses-test'].includes(row.mode) ? simulation : unclassified;
      target.total += row.n;
      target[Object.hasOwn(statuses, row.status) ? statuses[row.status] : 'other'] += row.n;
      if (row.feedback != null) target.feedback[['delivered', 'bounced', 'complained'].includes(row.feedback) ? row.feedback : 'other'] += row.n;
    }
    return { campaignId: campaign, capturedAt, actual, simulation, unclassified,
      metadata: {
        jobs: { source: 'jobs', reliability: 'confirmed', note: 'Estados atuais registrados; falha e resultado incerto não são distinguíveis no histórico.' },
        feedback: { source: 'job_feedback', reliability: 'inferred', note: 'Estado de maior gravidade registrado por job; cobertura da entrada de eventos não foi comprovada. Aceitação não significa entrega.' },
        versions: { source: null, reliability: 'unavailable', reason: 'A atribuição histórica completa por versão não está disponível neste relatório.' },
        clicks: { source: null, reliability: 'unavailable', reason: 'Rastreamento de cliques não implementado.' },
        conversions: { source: null, reliability: 'unavailable', reason: 'Rastreamento de conversões não implementado.' },
      },
    };
}
// Legacy API still owns its read snapshot and preserves the same result shape.
export function campaignReport(db,args) {
 if(!args?.tenant||!args?.campaign||db.isTransaction!==false)throw new Error('Relatório indisponível.');
 db.exec('BEGIN');
 try{const result=campaignReportInTransaction(db,args);db.exec('COMMIT');return result;}
 catch(error){if(db.isTransaction)try{db.exec('ROLLBACK');}catch{}throw error;}
}
