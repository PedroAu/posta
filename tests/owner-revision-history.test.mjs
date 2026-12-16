import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {authenticateMainCheckpointV2JournalHead,authenticateOwnerRevisionJournalHead,
  closeFreshnessJournalVerifier,createMainCheckpointV2JournalHeadVerifier,
  deriveFreshnessJournalEntryCommitment} from '../server/intake/freshness-journal-verifier.mjs';
import {createCampaignApprovalOperations} from '../server/campaign-approvals-engine.mjs';
import {parseStoredCampaign} from '../server/campaign-content-contract.mjs';
import {applyOperationalAuthRequest,operationalAuthAuthorityId,operationalLogoutFingerprint} from '../server/intake/operational-auth-domain.mjs';
import {campaignRevisionFixtureEnabled} from '../server/intake/operational-campaign-revision-fixture.mjs';
import {describeCampaignRevisionReceiptRequest,executeCampaignRevisionReceiptInTransaction} from '../server/campaign-revision-receipts.mjs';
import {inspectPinnedOwnerRevision,verifyPinnedOwnerRevisionLive} from '../server/intake/owner-revision-pinned.mjs';
import {readCampaignRevisionInspection} from '../server/campaign-approval-inspection-contract.mjs';
import {inspectRequest,isolateOwnerRevision} from './helpers/owner-revision-live.mjs';
import {history,journalConfig} from './helpers/owner-revision-history.mjs';

const linux = {skip:process.platform !== 'linux' || process.getuid() === 0};
test('closed owner reopens a reviewed and approved WAL history outside the fixture profile',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  let current,approval;
  const {pair,session,client,cookie,calls} = await history(t,({append,request,review,revision}) => {
    const approve = id => request({action:'approve',revision:id});
    assert.equal(append(approve(revision.id)).status,200);
    current = append(request(review)).body;
    approval = append(approve(current.id)).body;
    assert.equal(approval.idempotent,false);
    assert.equal(append(approve(current.id)).body.idempotent,true);
    assert.equal(append(approve(randomUUID())).status,404);
    append(request(review),{cancel:true});
  });
  assert.equal(campaignRevisionFixtureEnabled(),false);
  const result = await inspectPinnedOwnerRevision(session,client,pair,inspectRequest(cookie,current));
  const value = readCampaignRevisionInspection(result,current.id);
  assert.equal(value.current,true);
  assert.equal(value.approval.id,approval.id);
  assert.equal(value.approval.actor,pair.selection.archive.actor);
  assert.deepEqual(calls.map(({method}) => method),['observeHead','observeFinalization']);
  assert.equal(calls[0].request.payload.previousPosition,'7');
  assert.equal(campaignRevisionFixtureEnabled(),false);
  const report = await verifyPinnedOwnerRevisionLive(session,client,pair);
  assert.equal(report.grant,false);
});

test('read authorization is FD6-bound and cannot issue a journal entry or reconfigure the ordinary verifier',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const {pair,session,head} = await history(t,({append,request,review}) => append(request(review)));
  const db = new DatabaseSync(pair.active.path,{readOnly:true});
  const verifier = createMainCheckpointV2JournalHeadVerifier(journalConfig(pair,db));
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    const read = token => authenticateOwnerRevisionJournalHead(verifier,token,pair.selection);
    assert.equal(campaignRevisionFixtureEnabled(),false);
    assert.throws(() => authenticateMainCheckpointV2JournalHead(verifier));
    assert.throws(() => read({...session}));
    assert.equal(read(session).commitment,head.commitment);
    assert.throws(() => authenticateMainCheckpointV2JournalHead(verifier));
    assert.throws(() => deriveFreshnessJournalEntryCommitment(verifier,{
      previousCommitment:head.commitment,operationId:'a'.repeat(64),operationType:'campaign-revision',
      position:'3',version:'48',snapshot:head.snapshot,
    }));
    db.exec('ROLLBACK; PRAGMA query_only=OFF; BEGIN');
    assert.throws(() => read(session));
  } finally {
    closeFreshnessJournalVerifier(verifier);
    db.close();
  }
});

for (const [label,apply] of [
  ['another actor',({append,request,review}) => append(request(review,{actor:'user:other'}))],
  ['another campaign',({append,request,review}) => append(request(review,{campaign:'campaign:other'}))],
  ['a missing receipt',({append,request,review}) => append(request(review),{skip:true})],
  ['a mismatched authority ID',({append,request,review}) => append(request(review),{overrideId:'b'.repeat(64)})],
  ['a temporary foreign table mutation',({append,request,review}) => {
    append(request(review),{change:db => db.exec("UPDATE meta SET value=X'FFFF'")});
    append(request(review),{change:db => db.exec("UPDATE meta SET value=X'FF0001'")});
  }],
  ['a receipt for a cancelled operation',({append,request,review}) => {
    const cancelled = request(review);
    append(cancelled,{cancel:true});
    append(request(review),{change:(_db,store) => executeCampaignRevisionReceiptInTransaction(store,cancelled,Date.now())});
  }],
  ['a receipt committed under an auth entry',({append,request,review}) => {
    append(request(review),{cancel:true});
    append(request(review),{kind:'auth-session'});
  }],
  ['an unrelated cancellation with a non-digest ID',({append,request,review}) =>
    append(request(review),{cancel:true,overrideId:'other'})],
  ['a receipt before login',({append,request,review}) => append(request(review),{now:Date.now()-3600000})],
  ['a rejection after session expiry',({append,request,review,cookie}) =>
    assert.equal(append(request(review),{now:cookie.expiresAt}).status,409)],
  ['a new login with no remaining token for reconstruction',({append,request,review,cookie,pair}) => {
    append(request(review));
    const logout = {operation:'auth.logout',operationId:randomUUID(),session:cookie.token,payload:{}};
    const anchor = JSON.parse(pair.target.anchorBytes);
    const fingerprint = operationalLogoutFingerprint(logout,anchor.authFingerprintKeyId,pair.authFingerprintKey);
    append(request(review),{kind:'auth-session',skip:true,overrideId:operationalAuthAuthorityId(anchor,logout),
      change:db => applyOperationalAuthRequest(db,anchor,logout,null,null,fingerprint)});
  }],
  ['a different request digest with matching generated IDs',({append,request,review}) => {
    const input = request(review);
    const {authorityId} = describeCampaignRevisionReceiptRequest(input);
    append(input,{skip:true,change:(db,store) => {
      const body = createCampaignApprovalOperations(parseStoredCampaign).createCampaignRevisionInTransaction(store,
        {...input,...review,now:Date.now()});
      db.prepare(`INSERT INTO campaign_revision_receipts VALUES(?,?,?,?,?,1,'review',?,?,201,?,NULL,NULL,NULL)`)
        .run(input.tenant,input.actor,input.campaign,input.operationId,authorityId,'a'.repeat(64),body.createdAt,body.id);
    }});
  }],
]) {
  test('closed history rejects '+label+' despite a valid local V2 commitment',linux,async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const {pair,client,session,calls} = await history(t,apply);
    await assert.rejects(verifyPinnedOwnerRevisionLive(session,client,pair),/indisponíveis/);
    assert.equal(calls.length,0);
  });
}
