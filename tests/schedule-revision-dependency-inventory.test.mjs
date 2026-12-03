import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectScheduleRevisionDependencies} from '../scripts/inspect-schedule-revision-dependencies.mjs';

test('canonical 0017 inventory retains historical FK and purpose dependencies without granting admission',async()=>{
 const evidence=await inspectScheduleRevisionDependencies();
 assert.equal(evidence.admission,false);assert.equal(evidence.completeRuntimeReadset,false);
 assert.ok(evidence.foreignKeys.some(row=>row.child==='campaign_job_approvals'&&row.table==='campaign_revisions'&&row.from==='revision'&&row.to==='id'));
 for(const phase of ['initial','batch']){
  const statement=evidence.statements.find(row=>row.phase===phase&&row.name==='approval');
  assert.ok(statement.accesses.some(row=>row.table==='campaign_revisions'));
  assert.ok(statement.triggerPrograms.includes('approval_job_membership'));
  assert.ok(statement.accesses.some(row=>row.table==='campaign_queue_intent_counts'));
 }
 const purpose=evidence.statements.find(row=>row.phase==='initial'&&row.name==='purpose');
 assert.ok(purpose.accesses.some(row=>row.table==='campaign_revisions'));
 assert.ok(purpose.triggerPrograms.includes('intake_revision_purpose_insert_guard'));
 assert.ok(evidence.revisionReferences.some(row=>row.name==='intake_revision_purpose_insert_guard'&&row.sql.includes("json_extract(r.payload,'$.window.purpose')")));
 assert.ok(evidence.foreignKeys.some(row=>row.child==='campaign_revision_compact'&&row.table==='campaign_revisions'));
});
