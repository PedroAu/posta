// Administrative synthetic fixture provisioning before the main genesis is
// computed. No runtime path calls this function or grants a sending gate.
import { CURRENT_SCHEMA_SQL } from '../../server/migrations/0001-current-schema.mjs';
import { APPROVAL_SCHEMA_SQL } from '../../server/migrations/0002-campaign-approval.mjs';
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from '../../server/campaign-schedule-schema.mjs';
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from '../../server/migrations/0006-schedule-operation-reconciliation.mjs';
import { CONSENT_LEDGER_SCHEMA_SQL } from '../../server/consent-ledger.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from '../../server/intake/journal-schema.mjs';
import { createCampaignRevision, approveCampaignRevision } from '../../server/campaign-approvals.mjs';
import { operationalScheduleStore } from '../../server/intake/operational-schedule-domain.mjs';

export function seedOperationalScheduleFixture(db,{session='fixture-session',now=Date.now(),contacts=1}={}) {
  if(db.isTransaction || !Number.isSafeInteger(contacts) || contacts<1 || contacts>15000) throw new Error('schedule fixture unavailable');
  db.exec([CURRENT_SCHEMA_SQL,CONSENT_LEDGER_SCHEMA_SQL,APPROVAL_SCHEMA_SQL,CAMPAIGN_SCHEDULE_SCHEMA_SQL,SCHEDULE_OPERATIONS_SCHEMA_SQL,FRESHNESS_JOURNAL_SCHEMA.head,FRESHNESS_JOURNAL_SCHEMA.log].join(';'));
  return populateOperationalScheduleFixture(db,{session,now,contacts});
}
export function populateOperationalScheduleFixture(db,{session='fixture-session',now=Date.now(),contacts=1}={}) {
  if(db.isTransaction || !Number.isSafeInteger(contacts) || contacts<1 || contacts>15000) throw new Error('schedule fixture unavailable');
  db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('tenant','fixture',0,JSON.stringify({company:'Empresa',address:'Rua Exemplo, 123'}));
  db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('actor','tenant','owner@example.invalid','Owner','fixture-password');
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(session,'actor',9999999999999);
  const created=new Date(now).toISOString();
  db.exec('BEGIN');
  try {
    const insert=db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)');
    for(let index=0;index<contacts;index++) {
      const contact=index===0?'c':`c${index}`;
      insert.run(contact,'tenant',index===0?'person@example.invalid':`person${index}@example.invalid`,'Pessoa','Cursos','subscribed',1,'fixture',created);
      db.prepare('INSERT INTO intake_subscription_epochs VALUES(?,?,?,?,1)').run('tenant',contact,`epoch-${index}`,'Cursos');
    }
    db.exec('COMMIT');
  } catch(error) {db.exec('ROLLBACK');throw error;}
  const campaign={name:'Curso',status:'draft',subject:'Convite',senderName:'Empresa',senderEmail:'owner@example.invalid',replyTo:'owner@example.invalid',segment:'Cursos',blocks:[{id:'b',type:'text',content:'Texto'}]};
  db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)').run('campaign','tenant','campaigns',JSON.stringify(campaign),created);
  const args={tenant:'tenant',actor:'actor',campaign:'campaign',purpose:'Cursos',windowStart:new Date(now+60000).toISOString(),windowEnd:new Date(now+3600000).toISOString(),now};
  const store=operationalScheduleStore(db);
  const revision=createCampaignRevision(store,args);
  approveCampaignRevision(store,{...args,revision:revision.id});
  return Object.freeze({campaign:'campaign',request:Object.freeze({action:'create',revision:revision.id,dueAt:new Date(now+120000).toISOString(),mode:'ses'})});
}
