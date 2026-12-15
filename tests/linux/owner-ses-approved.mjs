// Only for the networkless run-owner-ses-approved.py fixture. Tests domain
// operations directly, without selecting a production MAIN or HTTP profile.
import assert from 'node:assert/strict';
import {writeSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {CURRENT_SCHEMA_SQL} from '../../server/migrations/0001-current-schema.mjs';
import {APPROVAL_SCHEMA_SQL} from '../../server/migrations/0002-campaign-approval.mjs';
import {CONSENT_LEDGER_SCHEMA_SQL} from '../../server/consent-ledger.mjs';
import {MAINTENANCE_ATTRIBUTION_SCHEMA_SQL} from '../../server/migrations/0004-maintenance-attribution.mjs';
import {createCampaignApprovalOperations} from '../../server/campaign-approvals-engine.mjs';
import {parseStoredCampaign} from '../../server/campaign-content-contract.mjs';
import {operationalScheduleStore} from '../../server/intake/operational-schedule-domain.mjs';
import {captureOwnerTestRequest, readOwnerTestReceipt} from '../../server/owner-test-contract.mjs';
import {
  captureOwnerTestProvider, inspectNewOwnerTest, ownerTestPlan, prepareOwnerTest, assertOwnerTestCurrent,
  ownerTestDelivery, markOwnerTestStarted, finishOwnerTest, ownerTestReceipt,
} from '../../server/intake/operational-owner-test.mjs';
import {loadOwnerSesMaterial} from '../../server/intake/operational-owner-ses-material.mjs';
import {loadOwnerSesCoordinatorChannel} from '../../server/intake/operational-owner-ses-channel.mjs';
import {composeOwnerSesCoordinator} from '../../server/intake/operational-owner-ses-coordinator.mjs';
import {loadProviderDiagnosticsCoordinatorChannel, refreshProviderDiagnostics} from '../../server/intake/operational-provider-diagnostics-channel.mjs';

assert.equal(process.getuid(), 24002);
const material = loadOwnerSesMaterial();
assert.deepEqual(Object.keys(material), ['config']);
const config = material.config.diagnostics;
assert.equal(config.ownerEmail, 'owner@example.invalid');
assert.equal(config.sender, 'from@example.invalid');
assert.equal(config.configurationSet, 'offline');
assert.equal(config.appUrl, 'https://posta.example.invalid');
assert.equal(config.sendEnabled, false);
const sender = loadOwnerSesCoordinatorChannel(material.config);
const channel = loadProviderDiagnosticsCoordinatorChannel(config);

const db = new DatabaseSync(':memory:');
const store = operationalScheduleStore(db);
function transaction(action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = action();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const {createCampaignRevision, approveCampaignRevision, requireCampaignApproval} =
  createCampaignApprovalOperations(parseStoredCampaign);
db.exec([CURRENT_SCHEMA_SQL,APPROVAL_SCHEMA_SQL,CONSENT_LEDGER_SCHEMA_SQL,MAINTENANCE_ATTRIBUTION_SCHEMA_SQL].join(';'));
db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('tenant','fixture',0,JSON.stringify({company:'Empresa',address:'Rua Exemplo, 123'}));
db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('actor','tenant',config.ownerEmail,'Owner','fixture-password');
db.prepare('INSERT INTO sessions VALUES(?,?,?)').run('fixture-session','actor',Date.now()+120000);
const now = Date.now();
const campaign = 'private-owner';
const draft = {name:'Privado', status:'draft', subject:'Confirmação', senderName:'Empresa',
  senderEmail:config.sender, replyTo:config.sender, segment:'Privado',
  blocks:[{id:'b',type:'text',content:'Convite sintético'}]};
db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)')
  .run(campaign,'tenant','campaigns',JSON.stringify(draft),new Date(now).toISOString());
db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)')
  .run('owner-contact','tenant',config.ownerEmail,'Owner','Privado','subscribed',1,'fixture',new Date(now).toISOString());
db.exec("INSERT INTO intake_subscription_epochs VALUES('tenant','owner-contact','owner-epoch','Cursos',1)");
const review = {tenant:'tenant', actor:'actor', campaign, purpose:'Cursos',
  windowStart:new Date(now-60000).toISOString(),windowEnd:new Date(now+3600000).toISOString(),now};
const {id:revision} = createCampaignRevision(store,review);
const approval = () => requireCampaignApproval(store,{tenant:'tenant',campaign,revision});
assert.throws(approval, /sem aprovação válida/);
approveCampaignRevision(store,{...review,revision});
assert.equal(approval().id,revision);
db.exec('SAVEPOINT changed');
db.prepare("UPDATE entities SET data=json_set(data,'$.subject','Alterado') WHERE id=?").run(campaign);
assert.throws(approval, /sem aprovação válida/);
db.exec('ROLLBACK TO changed; RELEASE changed');
assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n,0);

const request = captureOwnerTestRequest({operation:'campaign.owner-test',operationId:randomUUID(),
  session:'fixture-session',payload:{campaign,confirmName:draft.name,email:config.ownerEmail}});
const identity = {hostId:'fixture',bootId:randomUUID(),coordinatorInvocationId:process.env.INVOCATION_ID};
// This guard is local to the sole connection. It is not a host intake fence.
let active;
const guard = {
  hostId:identity.hostId,
  async withSendFence(work) {
    assert.equal(active,undefined);
    active = Object.freeze({});
    try { return await work(active); } finally { active = undefined; }
  },
  verifySendFence(fence) { return {valid:!!active && active === fence,held:!!active}; },
  assertSendingAllowed(fence,tenant) {
    return !!active && active === fence && tenant === config.tenantId && approval().id === revision;
  },
};
const coordinator = composeOwnerSesCoordinator({channel,config},sender,material.config,guard);
const provider = captureOwnerTestProvider(coordinator.ownerTest,config);
assert.throws(provider.check,/diagnostic/);
await refreshProviderDiagnostics(channel);
await provider.withSendFence(async fence => {
  const allowed = () => provider.verifySendFence(fence).valid && provider.assertSendingAllowed(fence,config.tenantId);
  provider.check();
  const plan = transaction(() => {
    assert.ok(allowed());
    const input = inspectNewOwnerTest(db,config,request,config);
    const plan = ownerTestPlan(config,request,identity,config,input);
    db.exec('SAVEPOINT replaced');
    const {createCampaignRevisionInTransaction,approveCampaignRevisionInTransaction} =
      createCampaignApprovalOperations(parseStoredCampaign);
    const replacement = createCampaignRevisionInTransaction(store,review);
    approveCampaignRevisionInTransaction(store,{...review,revision:replacement.id});
    assert.throws(() => prepareOwnerTest(db,config,plan),{status:503});
    assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n,0);
    db.exec('ROLLBACK TO replaced; RELEASE replaced');
    prepareOwnerTest(db,config,plan);
    return plan;
  });
  // Withdraw approval after the durable prepare. Neither delivery nor
  // the sender challenge may proceed under the original plan.
  db.exec('SAVEPOINT withdrawn');
  db.prepare("UPDATE campaign_approvals SET invalidated_at=?,invalidation_reason='withdrawn' WHERE revision=?")
    .run(new Date().toISOString(),revision);
  assert.throws(() => ownerTestDelivery(db,config,plan),{status:409});
  assert.throws(() => assertOwnerTestCurrent(db,config,plan),{status:409});
  db.exec('ROLLBACK TO withdrawn; RELEASE withdrawn');
  const delivery = transaction(() => ownerTestDelivery(db,config,plan));
  const prepared = db.prepare(`SELECT j.id, a.attempt_id, j.subject, j.html FROM jobs j
    JOIN maintenance_send_attempts a ON a.job_id=j.id WHERE a.state='prepared'`).get();
  assert.equal(prepared.id,plan.job.id);
  assert.equal(prepared.attempt_id,plan.attempt);
  assert.equal(prepared.subject,'[TESTE INTERNO] '+draft.subject);
  assert.ok(prepared.html.includes(draft.blocks[0].content));
  const proof = [prepared.id,prepared.attempt_id,prepared.subject,prepared.html];
  writeSync(1,'proof='+createHash('sha256').update(JSON.stringify(proof)).digest('hex')+'\n');
  const replay = () => transaction(() => inspectNewOwnerTest(db,config,{...request,operationId:randomUUID()},config));
  assert.throws(replay,{status:409});
  provider.check();
  assert.ok(allowed());
  markOwnerTestStarted(plan,delivery);
  const id = await provider.send(delivery,allowed);
  assert.equal(id,'offline-id');
  transaction(() => finishOwnerTest(db,plan,id,false));
  const receipt = transaction(() => ownerTestReceipt(db,config,plan,id));
  assert.equal(readOwnerTestReceipt(request,receipt).id,plan.job.id);
  assert.throws(replay,{status:409});
  assert.throws(() => markOwnerTestStarted(plan,delivery),{status:503});
  await assert.rejects(provider.send(delivery,allowed));
  assert.deepEqual(db.prepare('SELECT state,provider_id FROM maintenance_send_attempts').all()
    .map(row => [row.state,row.provider_id]),[['accepted',id]]);
  assert.deepEqual(db.prepare('SELECT status,email,provider_id FROM jobs').all()
    .map(row => [row.status,row.email,row.provider_id]),[['accepted',config.ownerEmail,id]]);
});
db.close();
