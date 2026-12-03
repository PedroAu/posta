import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {seedOperationalScheduleFixture} from './helpers/operational-schedule-seed.mjs';
import {CAMPAIGN_REVISION_COMPACT_SQL} from '../server/campaign-revision-compact-schema.mjs';
import {backfillCampaignRevisionCompact} from '../server/intake/campaign-revision-compact-backfill.mjs';
import {computeMainCommitment} from '../server/intake/main-checkpoint.mjs';
import {prepareMainCheckpointV2Migration,openMainCheckpointV2Gateway,closeMainCheckpointV2Gateway,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation,captureMainCheckpointV2ReadRoots} from '../server/intake/main-checkpoint-v2-gateway.mjs';
function fixture(){
 const db=new DatabaseSync(':memory:');db.exec('PRAGMA recursive_triggers=ON');const now=Date.now(),seed=seedOperationalScheduleFixture(db,{now,contacts:3});db.exec(CAMPAIGN_REVISION_COMPACT_SQL+'; BEGIN');
 const source={db,installationId:'installation',storeId:'main',generationId:'old',epochId:'epoch',policyVersion:'policy',integrityKey:Buffer.alloc(32,8),maxRows:100000,maxBytes:100000000,assertFence:()=>true},target={...source,generationId:'new'};
 const built=prepareMainCheckpointV2Migration({source,target,expectedSourceCommitment:computeMainCommitment(source).commitment}),gateway=openMainCheckpointV2Gateway({...target,expectedRoot:built.root});db.exec('COMMIT');
 let root=built.root;
 return {db,gateway,args:{tenant:'tenant',campaign:seed.campaign,revision:seed.request.revision,now},mutate(callback){db.exec('BEGIN');try{const proof={gateway,receipt:captureMainCheckpointV2ReadRoots(gateway,{expectedGlobalRoot:root})};beginMainCheckpointV2Mutation(gateway,root);const result=callback(proof),next=finishMainCheckpointV2Mutation(gateway).commitment;db.exec('COMMIT');root=next;return result;}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}},close(){closeMainCheckpointV2Gateway(gateway);db.close();}};
}
test('compact closed-copy backfill is gateway bound, persisted atomically and idempotent',()=>{
 const f=fixture();try{
  assert.equal(f.mutate(proof=>backfillCampaignRevisionCompact(f.db,f.args,proof)).idempotent,false);
  assert.equal(f.mutate(proof=>backfillCampaignRevisionCompact(f.db,f.args,proof)).idempotent,true);
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_revision_compact').get().n,1);
  f.mutate(()=>f.db.exec("UPDATE contacts SET name='Changed' WHERE id='c'"));
  assert.notEqual(f.db.prepare('SELECT invalidated_at FROM campaign_revision_compact').get().invalidated_at,null);
  assert.throws(()=>f.mutate(proof=>backfillCampaignRevisionCompact(f.db,f.args,proof)));
 }finally{f.close();}
});
test('compact backfill rejects a different DB even with an original receipt',()=>{
 const f=fixture(),other=fixture();try{assert.throws(()=>f.mutate(proof=>backfillCampaignRevisionCompact(other.db,other.args,proof)));assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_revision_compact').get().n,0);}finally{f.close();other.close();}
});
test('failed compact preparation rolls back projection and preserves the legacy payload',()=>{
 const f=fixture();try{
  const original=f.db.prepare('SELECT payload FROM campaign_revisions WHERE id=?').get(f.args.revision).payload;
  assert.throws(()=>f.mutate(proof=>{backfillCampaignRevisionCompact(f.db,f.args,proof);throw new Error('contained interruption');}),/contained interruption/);
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_revision_compact').get().n,0);
  assert.equal(f.db.prepare('SELECT payload FROM campaign_revisions WHERE id=?').get(f.args.revision).payload,original);
 }finally{f.close();}
});
test('settings change invalidates the persisted compact projection in the same captured transaction',()=>{
 const f=fixture();try{
  f.mutate(proof=>backfillCampaignRevisionCompact(f.db,f.args,proof));
  f.mutate(()=>f.db.prepare('UPDATE tenants SET settings=? WHERE id=?').run(JSON.stringify({company:'Other',address:'Rua Outra, 500'}),'tenant'));
  const row=f.db.prepare('SELECT invalidated_at,invalidation_reason FROM campaign_revision_compact').get();
  assert.notEqual(row.invalidated_at,null);assert.equal(row.invalidation_reason,'settings_changed');
 }finally{f.close();}
});
