// Synthetic WAL writer only. No operational authority grants are obtained.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {describeCampaignRevisionReceiptRequest,executeCampaignRevisionReceiptInTransaction} from '../../server/campaign-revision-receipts.mjs';
import {operationalScheduleStore} from '../../server/intake/operational-schedule-domain.mjs';
import {authenticateMainCheckpointV2JournalHead,closeFreshnessJournalVerifier,
  createMainCheckpointV2JournalHeadVerifier,deriveFreshnessJournalEntryCommitment} from '../../server/intake/freshness-journal-verifier.mjs';
import {beginMainCheckpointV2Mutation,closeMainCheckpointV2Gateway,finishMainCheckpointV2Mutation,
  openMainCheckpointV2Gateway} from '../../server/intake/main-checkpoint-v2-gateway.mjs';
import {setup,login} from './owner-revision-live.mjs';

export function journalConfig(pair,db) {
  const anchor = JSON.parse(pair.target.anchorBytes);
  const fields = ['installationId','generationId','epochId','storeId','policyVersion','genesis','maxRows','maxBytes','maxJournalEntries'];
  return {...Object.fromEntries(fields.map(k => [k,anchor[k]])),db,integrityKey:pair.target.integrityKey,
    assertFence:pair.assertFence,resourceKind:'main',orderedSpool:false};
}

export async function history(t,apply) {
  const fixture = await setup(t,{revision:true});
  const {pair,connect,revision} = fixture;
  const {cookie,confirm} = await login(fixture);
  await confirm();
  const db = new DatabaseSync(pair.active.path), config = journalConfig(pair,db);
  const verifier = createMainCheckpointV2JournalHeadVerifier(config);
  let gateway,head;
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN IMMEDIATE');
    head = authenticateMainCheckpointV2JournalHead(verifier);
    gateway = openMainCheckpointV2Gateway({...config,expectedRoot:head.snapshot});
    const store = operationalScheduleStore(db);
    const {installationId,storeId,tenantId:tenant,actor,campaign} = pair.selection.archive;
    const review = {action:'review',...revision.window};
    const request = (payload,scope = {}) => ({installationId,storeId,tenant,actor,campaign,operationId:randomUUID(),payload,...scope});
    function append(input,{cancel=false,kind,change,overrideId,skip=false,now=Date.now()} = {}) {
      const {authorityId} = describeCampaignRevisionReceiptRequest(input);
      const operationId = overrideId ?? authorityId;
      const operationType = kind ?? (cancel ? 'cancel-campaign-revision' : 'campaign-revision');
      beginMainCheckpointV2Mutation(gateway,head.snapshot);
      const result = cancel || skip ? null : executeCampaignRevisionReceiptInTransaction(store,input,now);
      change?.(db,store);
      const snapshot = finishMainCheckpointV2Mutation(gateway).commitment;
      const position = String(BigInt(head.position)+1n), version = String(BigInt(head.version)+2n);
      const commitment = deriveFreshnessJournalEntryCommitment(verifier,{
        previousCommitment:head.commitment,operationId,operationType,position,version,snapshot,
      });
      db.prepare('INSERT INTO main.posta_freshness_log VALUES(?,?,?,?,?,?,?)')
        .run(position,version,operationId,operationType,head.commitment,snapshot,commitment);
      db.prepare('UPDATE main.posta_freshness_head SET position=?,version=?,commitment=?,snapshot=? WHERE singleton=1')
        .run(position,version,commitment,snapshot);
      head = {position,version,commitment,snapshot};
      return result;
    }
    apply({request,review,append,revision,cookie,pair});
    assert.equal(authenticateMainCheckpointV2JournalHead(verifier).commitment,head.commitment);
    db.exec('COMMIT');
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    if (gateway) closeMainCheckpointV2Gateway(gateway);
    closeFreshnessJournalVerifier(verifier);
    db.close();
  }

  // Exercise the real closed observation protocol on a synthetic STATE row.
  // No simulated review reserve/confirm here: the write path is independent.
  const client = await connect({mutateRows(_method,rows) {
    const state = rows.find(row => row.Item?.sk.S === 'STATE').Item;
    state.position = {N:head.position};
    state.version = {N:head.version};
    state.commitment = {S:head.commitment};
  }, mutateReply(_method,bytes) {
    // The synthetic backend temporarily changes the test environment.
    // Keep both post-RPC audits outside the fixture profile as well.
    delete process.env.POSTA_TEST_SLICE;
    return bytes;
  }});
  delete process.env.POSTA_TEST_SLICE;
  return {...fixture,cookie,client,head};
}
