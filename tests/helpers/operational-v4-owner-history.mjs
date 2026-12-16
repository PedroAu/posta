// Synthetic historical receipt, prepared only inside the disposable systemd
// composition. No transport is created or invoked by the materializer.
import {writeFileSync} from 'node:fs';
import {createCampaignApprovalOperations} from '../../server/campaign-approvals-engine.mjs';
import {parseStoredCampaign} from '../../server/campaign-content-contract.mjs';
import {operationalScheduleStore} from '../../server/intake/operational-schedule-domain.mjs';
import {CURRENT_SCHEMA_SQL} from '../../server/migrations/0001-current-schema.mjs';
import {applyUp,loadMigrations} from '../../server/migrations/runner.mjs';
import {recordSesEvent} from '../../server/ses-events.mjs';

function prepareApprovedRevision(db,owner) {
  const now=Date.now();
  const campaign={name:'Curso',status:'draft',subject:'Convite',senderName:'Empresa',senderEmail:owner,
    replyTo:owner,segment:'Teste',blocks:[{id:'b',type:'text',content:'Texto'}]};
  db.prepare("UPDATE tenants SET settings=? WHERE id='tenant'").run(JSON.stringify({company:'Empresa',address:'Rua Exemplo, 123'}));
  db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)').run('campaign','tenant','campaigns',JSON.stringify(campaign),new Date(now).toISOString());
  const operations=createCampaignApprovalOperations(parseStoredCampaign);
  const store=operationalScheduleStore(db);
  const review={tenant:'tenant',actor:'actor',campaign:'campaign',purpose:'Cursos',now,
    windowStart:new Date(now-60000).toISOString(),windowEnd:new Date(now+3600000).toISOString()};
  const {id:revision,counts}=operations.createCampaignRevisionInTransaction(store,review);
  if(counts.requested!==1||counts.eligible!==1||counts.excluded!==0)throw new Error('invalid synthetic audience');
  operations.approveCampaignRevisionInTransaction(store,{...review,revision});
  return revision;
}

export async function prepareOwnerHistory(db,path,identity) {
  if (process.env.POSTA_SYSTEMD_OWNER_STATUS_FIXTURE !== '1' || process.platform !== 'linux' ||
      path!=='/var/lib/posta-intake-coordinator/main.sqlite') throw new Error('fixture unavailable');
  db.exec(CURRENT_SCHEMA_SQL);
  const result=applyUp({db,databasePath:path,migrations:await loadMigrations(),
    backupDirectory:'/tmp/owner-history-backup',env:{SEND_ENABLED:'false',TEST_SEND_ENABLED:'false'}});
  if (result.applied.length!==18) throw new Error('unexpected owner history schema');
  const operation='44444444-4444-4444-8444-444444444444';
  const job='55555555-5555-4555-8555-555555555555';
  const attempt='66666666-6666-4666-8666-666666666666';
  const when='2026-01-01T00:00:00.000Z';
  const owner='owner@example.invalid';
  db.exec(`BEGIN IMMEDIATE;
    INSERT INTO tenants VALUES('tenant','fixture',0,'{}');
    INSERT INTO users VALUES('actor','tenant','owner@example.invalid','Owner','fixture-password');
    INSERT INTO sessions VALUES('fixture-session','actor',9999999999999);`);
  db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('c','tenant',owner,'Owner','Teste','subscribed',1,'fixture',when);
  db.prepare('INSERT INTO maintenance_operations VALUES(?,?,?,?,?,?,?,?,NULL,?)')
    .run(operation,'posta_maintenance_lease:'+operation,'http',identity.installationId,'fixture','host','boot',when,'open');
  db.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(job,'tenant','campaign','c',owner,'processing','ses-test','fixture','fixture','fixture',owner,'fake-token',null,null,when);
  db.prepare("INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,'ses-test',?,NULL,'prepared',NULL)")
    .run(attempt,operation,'tenant',job,when);
  db.prepare("UPDATE maintenance_send_attempts SET state='accepted',finished_at=?,provider_id='synthetic' WHERE attempt_id=?").run(when,attempt);
  db.prepare("UPDATE jobs SET status='accepted',provider_id='synthetic' WHERE id=?").run(job);
  db.prepare("UPDATE maintenance_operations SET state='closed',ended_at=? WHERE operation_id=?").run(when,operation);
  const revision=process.env.POSTA_SYSTEMD_REVISION_READ_FIXTURE==='1' ? prepareApprovedRevision(db,owner) : null;
  db.exec('COMMIT');
  const event=recordSesEvent({db},{Type:'Notification',Timestamp:when,MessageId:'synthetic-notice',
    TopicArn:'arn:aws:sns:us-east-2:123456789012:posta',
    Message:JSON.stringify({eventType:'Delivery',mail:{messageId:'synthetic'},delivery:{recipients:[owner]}})});
  if(event.processed!==1)throw new Error('invalid synthetic delivery');
  // Export only the generated ID before sealing MAIN. The probe never needs SQLite access.
  if(revision)writeFileSync('/run/posta-systemd-revision-read.json',JSON.stringify({revision}),{flag:'wx',mode:0o600});
}
