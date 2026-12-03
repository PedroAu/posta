// Derived business counters, installed by migration 0012 before V2 capture.
// All writes are ordinary SQLite trigger effects and therefore enter the same
// authenticated OLD/NEW ledger, primary roots and journal as their causes.
const integer = name => `${name} INTEGER NOT NULL CHECK(typeof(${name})='integer' AND ${name} BETWEEN 0 AND 9007199254740991)`;
const counterFields = ['total','matching_mode','fully_bound','staged','queued','processing','pending_ses'];
const match = j => `b.job=${j}.id AND b.tenant=${j}.tenant AND b.contact=${j}.contact AND h.tenant=${j}.tenant AND h.campaign=${j}.campaign`;
const joined = j => `campaign_schedule_staged_jobs b JOIN campaign_schedule_staging h ON h.intent_id=b.intent_id JOIN campaign_schedule_intents i ON i.id=h.intent_id WHERE ${match(j)}`;
const bound = j => `EXISTS(SELECT 1 FROM campaign_job_approvals a WHERE a.job=${j}.id AND a.tenant=${j}.tenant AND a.campaign=${j}.campaign AND a.revision=h.revision) AND EXISTS(SELECT 1 FROM intake_job_consent c WHERE c.job=${j}.id AND c.tenant=${j}.tenant AND c.contact=${j}.contact AND c.epoch_id=b.epoch_id AND c.purpose_id=b.purpose_id)`;
const pending = j => `${j}.mode='ses' AND ${j}.status IN ('staged','queued','processing')`;
const visible = h => `${h}.state='published' AND EXISTS(SELECT 1 FROM campaign_schedule_materializations m WHERE m.intent_id=${h}.intent_id AND m.tenant=${h}.tenant AND m.campaign=${h}.campaign AND m.revision=${h}.revision AND m.job_count=${h}.total) AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit a WHERE a.intent_id=${h}.intent_id AND a.action='cancel')`;
const scalar = sql => `coalesce((${sql}),0)`;
function adjustJob(alias, sign) {
 const values = {total:'1',matching_mode:`${alias}.mode=i.mode`,fully_bound:`${alias}.mode=i.mode AND ${bound(alias)}`,staged:`${alias}.status='staged'`,queued:`${alias}.status='queued'`,processing:`${alias}.status='processing'`,pending_ses:pending(alias)};
 return `INSERT INTO campaign_queue_campaign_counts(tenant,campaign,mode,total,queued,processing,staged) VALUES(${alias}.tenant,${alias}.campaign,${alias}.mode,0,0,0,0) ON CONFLICT(tenant,campaign,mode) DO NOTHING;
 UPDATE campaign_queue_campaign_counts SET total=total+(${sign}),queued=queued+(${sign})*(${alias}.status='queued'),processing=processing+(${sign})*(${alias}.status='processing'),staged=staged+(${sign})*(${alias}.status='staged') WHERE tenant=${alias}.tenant AND campaign=${alias}.campaign AND mode=${alias}.mode;
 UPDATE campaign_queue_quota SET pending_ses=pending_ses+(${sign})*(${alias}.mode='ses' AND ${alias}.status IN ('queued','processing') AND NOT EXISTS(SELECT 1 FROM campaign_schedule_staged_jobs b WHERE b.job=${alias}.id)) WHERE scope='global';
 UPDATE campaign_queue_intent_counts SET ${counterFields.map(field=>`${field}=${field}+(${sign})*${scalar(`SELECT (${values[field]}) FROM ${joined(alias)}`)}`).join(',')} WHERE intent_id=(SELECT b.intent_id FROM ${joined(alias)});
 `;
}
function adjustBinding(table, alias, sign) {
 const isConsent=table==='intake_job_consent';
 const self=isConsent?`${alias}.job=j.id AND ${alias}.tenant=j.tenant AND ${alias}.contact=j.contact AND ${alias}.epoch_id=b.epoch_id AND ${alias}.purpose_id=b.purpose_id`:`${alias}.job=j.id AND ${alias}.tenant=j.tenant AND ${alias}.campaign=j.campaign AND ${alias}.revision=h.revision`;
 const other=isConsent?`EXISTS(SELECT 1 FROM campaign_job_approvals a WHERE a.job=j.id AND a.tenant=j.tenant AND a.campaign=j.campaign AND a.revision=h.revision)`:`EXISTS(SELECT 1 FROM intake_job_consent c WHERE c.job=j.id AND c.tenant=j.tenant AND c.contact=j.contact AND c.epoch_id=b.epoch_id AND c.purpose_id=b.purpose_id)`;
 return `UPDATE campaign_queue_intent_counts SET fully_bound=fully_bound+(${sign}) WHERE intent_id IN (SELECT h.intent_id FROM jobs j JOIN campaign_schedule_staged_jobs b ON b.job=j.id JOIN campaign_schedule_staging h ON h.intent_id=b.intent_id JOIN campaign_schedule_intents i ON i.id=h.intent_id WHERE j.id=${alias}.job AND ${match('j')} AND j.mode=i.mode AND ${self} AND ${other});`;
}
const refreshVisibility = intent => `UPDATE campaign_queue_intent_counts SET visible=${scalar(`SELECT (${visible('h')}) FROM campaign_schedule_staging h WHERE h.intent_id=${intent}`)} WHERE intent_id=${intent};`;
const trigger = (name, timing, event, table, body) => `CREATE TRIGGER ${name} ${timing} ${event} ON ${table} BEGIN ${body} END;`;
export const CAMPAIGN_QUEUE_COUNTERS_SQL = `
CREATE TABLE campaign_queue_quota(scope TEXT PRIMARY KEY NOT NULL CHECK(scope='global'),${integer('pending_ses')});
CREATE TABLE campaign_queue_campaign_counts(tenant TEXT NOT NULL,campaign TEXT NOT NULL,mode TEXT NOT NULL,${['total','queued','processing','staged'].map(integer).join(',')},PRIMARY KEY(tenant,campaign,mode));
CREATE TABLE campaign_queue_intent_counts(intent_id TEXT PRIMARY KEY NOT NULL,${counterFields.map(integer).join(',')},visible INTEGER NOT NULL CHECK(visible IN (0,1)));
${trigger('campaign_quota_intent_insert','AFTER','INSERT','campaign_queue_intent_counts',"UPDATE campaign_queue_quota SET pending_ses=pending_ses+NEW.pending_ses*NEW.visible WHERE scope='global';")}
${trigger('campaign_quota_intent_update','AFTER','UPDATE','campaign_queue_intent_counts',"UPDATE campaign_queue_quota SET pending_ses=pending_ses+NEW.pending_ses*NEW.visible-OLD.pending_ses*OLD.visible WHERE scope='global';")}
${trigger('campaign_quota_intent_delete','AFTER','DELETE','campaign_queue_intent_counts',"UPDATE campaign_queue_quota SET pending_ses=pending_ses-OLD.pending_ses*OLD.visible WHERE scope='global';")}
${trigger('campaign_quota_job_insert','AFTER','INSERT','jobs',adjustJob('NEW',1))}
${trigger('campaign_quota_job_delete','BEFORE','DELETE','jobs',adjustJob('OLD',-1))}
${trigger('campaign_quota_job_before_update','BEFORE','UPDATE','jobs',adjustJob('OLD',-1))}
${trigger('campaign_quota_job_after_update','AFTER','UPDATE','jobs',adjustJob('NEW',1))}
${trigger('campaign_quota_header_insert','AFTER','INSERT','campaign_schedule_staging',"INSERT INTO campaign_queue_intent_counts VALUES(NEW.intent_id,0,0,0,0,0,0,0,0);"+refreshVisibility('NEW.intent_id'))}
${trigger('campaign_quota_header_update','AFTER','UPDATE','campaign_schedule_staging',refreshVisibility('NEW.intent_id'))}
${trigger('campaign_quota_marker_insert','AFTER','INSERT','campaign_schedule_materializations',refreshVisibility('NEW.intent_id'))}
${trigger('campaign_quota_marker_delete','AFTER','DELETE','campaign_schedule_materializations',refreshVisibility('OLD.intent_id'))}
${trigger('campaign_quota_marker_update','AFTER','UPDATE','campaign_schedule_materializations',refreshVisibility('OLD.intent_id')+refreshVisibility('NEW.intent_id'))}
${trigger('campaign_quota_audit_insert','AFTER','INSERT','campaign_schedule_audit',refreshVisibility('NEW.intent_id'))}
${trigger('campaign_quota_audit_delete','AFTER','DELETE','campaign_schedule_audit',refreshVisibility('OLD.intent_id'))}
${trigger('campaign_quota_audit_update','AFTER','UPDATE','campaign_schedule_audit',refreshVisibility('OLD.intent_id')+refreshVisibility('NEW.intent_id'))}
${['intake_job_consent','campaign_job_approvals'].map((table,i)=>[
 trigger(`campaign_quota_binding_${i}_insert`,'AFTER','INSERT',table,adjustBinding(table,'NEW',1)),
 trigger(`campaign_quota_binding_${i}_delete`,'BEFORE','DELETE',table,adjustBinding(table,'OLD',-1)),
 trigger(`campaign_quota_binding_${i}_before_update`,'BEFORE','UPDATE',table,adjustBinding(table,'OLD',-1)),
 trigger(`campaign_quota_binding_${i}_after_update`,'AFTER','UPDATE',table,adjustBinding(table,'NEW',1)),
].join('\n')).join('\n')}
`;
export const CAMPAIGN_QUEUE_QUOTA_SQL = "SELECT pending_ses FROM campaign_queue_quota WHERE scope='global'";
export const CAMPAIGN_QUEUE_INTENT_COUNTS_SQL = 'SELECT * FROM campaign_queue_intent_counts WHERE intent_id=?';
export const CAMPAIGN_QUEUE_CAMPAIGN_COUNTS_SQL = 'SELECT * FROM campaign_queue_campaign_counts WHERE tenant=? AND campaign=? AND mode=?';
const fail = () => { throw new Error('Contadores de fila indisponíveis.'); };
const intentOracle = `SELECT h.intent_id,
 (SELECT count(*) FROM jobs j JOIN campaign_schedule_staged_jobs b ON b.job=j.id WHERE b.intent_id=h.intent_id AND b.tenant=j.tenant AND b.contact=j.contact AND h.tenant=j.tenant AND h.campaign=j.campaign) total,
 ${['matching_mode','fully_bound','staged','queued','processing','pending_ses'].map(field=> {
  const condition={matching_mode:'j.mode=i.mode',fully_bound:`j.mode=i.mode AND ${bound('j')}`,staged:"j.status='staged'",queued:"j.status='queued'",processing:"j.status='processing'",pending_ses:pending('j')}[field];
  return `(SELECT count(*) FROM jobs j JOIN campaign_schedule_staged_jobs b ON b.job=j.id JOIN campaign_schedule_intents i ON i.id=h.intent_id WHERE b.intent_id=h.intent_id AND b.tenant=j.tenant AND b.contact=j.contact AND h.tenant=j.tenant AND h.campaign=j.campaign AND ${condition}) ${field}`;
 }).join(',')},(${visible('h')}) visible FROM campaign_schedule_staging h`;
function assertInputs(db) {
 if(db.isTransaction!==true)fail();
 // Constant-time transitions depend on the existing immutable identities and
 // sidecars. This is an additive 0011 migration, not a generic queue schema.
 for(const name of ['campaign_schedule_staging_insert_guard','campaign_schedule_staging_no_delete','campaign_schedule_staging_update_guard','campaign_schedule_staged_binding_guard','campaign_schedule_staged_binding_no_update','campaign_schedule_staged_binding_no_delete','intake_job_consent_no_update','intake_job_consent_no_delete','approval_job_no_update','approval_job_no_delete'])
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name=?").get(name))fail();
}
export function initializeCampaignQueueCounters(db) {
 assertInputs(db);
 if(db.prepare('PRAGMA recursive_triggers').get().recursive_triggers!==1)fail();
 if(['campaign_queue_quota','campaign_queue_campaign_counts','campaign_queue_intent_counts'].some(table=>db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()))fail();
 db.exec("INSERT INTO campaign_queue_quota VALUES('global',0)");
 db.exec("INSERT INTO campaign_queue_campaign_counts SELECT tenant,campaign,mode,count(*),sum(status='queued'),sum(status='processing'),sum(status='staged') FROM jobs GROUP BY tenant,campaign,mode");
 db.exec(`INSERT INTO campaign_queue_intent_counts ${intentOracle}`);
 db.exec("UPDATE campaign_queue_quota SET pending_ses=pending_ses+(SELECT count(*) FROM jobs j WHERE j.mode='ses' AND j.status IN ('queued','processing') AND NOT EXISTS(SELECT 1 FROM campaign_schedule_staged_jobs b WHERE b.job=j.id)) WHERE scope='global'");
 auditCampaignQueueCounters(db);
}
export function auditCampaignQueueCounters(db) {
 assertInputs(db);
 // 0017 cancellation projects pending rows as cancelled immediately, while
 // retaining quota until bounded cleanup changes each physical pending row.
 const hasControlMarker=!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='campaign_queue_control_state'").get();
 const quota=db.prepare(CAMPAIGN_QUEUE_QUOTA_SQL).get(),physical=db.prepare(hasControlMarker?
 "SELECT count(*) n FROM jobs j WHERE j.mode='ses' AND j.status IN ('queued','staged','processing') AND EXISTS(SELECT 1 FROM posta_visible_jobs v WHERE v.id IS j.id AND v.tenant=j.tenant)":
 "SELECT count(*) n FROM posta_visible_jobs WHERE mode='ses' AND status IN ('queued','processing')").get().n;
 if(!quota || quota.pending_ses!==physical || db.prepare('SELECT count(*) n FROM campaign_queue_quota').get().n!==1)fail();
 const terms=['total','queued','processing','staged'].map(field=>`c.${field}!=(SELECT count(*) FROM jobs j WHERE j.tenant=c.tenant AND j.campaign=c.campaign AND j.mode=c.mode${field==='total'?'':` AND j.status='${field}'`})`);
 if(db.prepare(`SELECT 1 FROM campaign_queue_campaign_counts c WHERE ${terms.join(' OR ')} LIMIT 1`).get())fail();
 if(db.prepare('SELECT 1 FROM jobs j WHERE NOT EXISTS(SELECT 1 FROM campaign_queue_campaign_counts c WHERE c.tenant=j.tenant AND c.campaign=j.campaign AND c.mode=j.mode) LIMIT 1').get())fail();
 if(db.prepare(`WITH expected AS (${intentOracle}) SELECT 1 FROM expected e LEFT JOIN campaign_queue_intent_counts c ON c.intent_id=e.intent_id WHERE c.intent_id IS NULL OR ${[...counterFields,'visible'].map(field=>`c.${field} IS NOT e.${field}`).join(' OR ')} LIMIT 1`).get())fail();
 if(db.prepare('SELECT 1 FROM campaign_queue_intent_counts c WHERE NOT EXISTS(SELECT 1 FROM campaign_schedule_staging h WHERE h.intent_id=c.intent_id) LIMIT 1').get())fail();
 return true;
}
