import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { seedOperationalScheduleFixture } from './helpers/operational-schedule-seed.mjs';
import { rebuildCampaignRevisionCompactProjection } from '../server/campaign-revision-compact.mjs';
function fixture(count=3){const db=new DatabaseSync(':memory:');const now=Date.now(),seed=seedOperationalScheduleFixture(db,{now,contacts:count});return {db,args:{tenant:'tenant',campaign:seed.campaign,revision:seed.request.revision,now}};}
test('compact offline projection preserves legacy approval identity without copying its audience',()=>{
 const {db,args}=fixture();try{
  const before=db.prepare('SELECT payload FROM campaign_revisions WHERE id=?').get(args.revision).payload;
  db.exec('BEGIN');const value=rebuildCampaignRevisionCompactProjection(db,args);db.exec('COMMIT');
  assert.equal(value.eligibleCount,3);assert.equal(value.activationPermitted,false);assert.equal(value.gatewayBound,false);
  assert.equal(value.content.audienceEmails,undefined);assert.equal(value.audience,undefined);
  assert.equal(db.prepare('SELECT payload FROM campaign_revisions WHERE id=?').get(args.revision).payload,before);
 }finally{db.close();}
});
test('compact offline projection refuses invalidated audience and a foreign approval identity',()=>{
 for(const change of ['contact','tenant']){const {db,args}=fixture();try{
  if(change==='contact')db.exec("UPDATE contacts SET name='Changed' WHERE id=(SELECT id FROM contacts LIMIT 1)");else args.tenant='other';
  db.exec('BEGIN');assert.throws(()=>rebuildCampaignRevisionCompactProjection(db,args));db.exec('ROLLBACK');
 }finally{db.close();}}
});
test('compact offline projection requires its contained transaction and remains bounded as audience grows',()=>{
 const small=fixture(1),large=fixture(129);try{
  assert.throws(()=>rebuildCampaignRevisionCompactProjection(small.db,small.args));
  const results=[small,large].map(f=>{f.db.exec('BEGIN');const value=rebuildCampaignRevisionCompactProjection(f.db,f.args);f.db.exec('ROLLBACK');return value;});
  assert.equal(results[1].eligibleCount,129);
  assert.ok(Buffer.byteLength(JSON.stringify(results[1]))-Buffer.byteLength(JSON.stringify(results[0]))<100);
 }finally{small.db.close();large.db.close();}
});
test('compact fixed-list projection preserves 15000 approved recipients without embedding the list', async()=>{
 const {createCampaignRevision,approveCampaignRevision}=await import('../server/campaign-approvals.mjs');
 const {operationalScheduleStore}=await import('../server/intake/operational-schedule-domain.mjs');
 const {db,args}=fixture(15000);try{
  const entity=db.prepare('SELECT data FROM entities WHERE id=?').get(args.campaign);
  const campaign={...JSON.parse(entity.data),audienceMode:'fixed',audienceName:'Fixture15000',segment:'',audienceEmails:db.prepare('SELECT email FROM contacts ORDER BY id').all().map(row=>row.email)};
  db.prepare('UPDATE entities SET data=? WHERE id=?').run(JSON.stringify(campaign),args.campaign);
  const store=operationalScheduleStore(db),request={...args,actor:'actor',purpose:'Cursos',windowStart:new Date(args.now+60000).toISOString(),windowEnd:new Date(args.now+3600000).toISOString()};
  args.revision=createCampaignRevision(store,request).id;approveCampaignRevision(store,{...request,revision:args.revision});
  db.exec('BEGIN');const result=rebuildCampaignRevisionCompactProjection(db,args);db.exec('ROLLBACK');
  assert.equal(result.eligibleCount,15000);assert.equal(result.requestedCount,15000);assert.equal(result.excludedCount,0);
  assert.equal(result.audienceMode,'fixed');assert.match(result.fixedListCommitment,/^[0-9a-f]{64}$/);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<4096);
 }finally{db.close();}
});
