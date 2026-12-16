import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {closeFreshnessJournalVerifier,createMainCheckpointV2JournalHeadVerifier,
  deriveFreshnessJournalEntryCommitment} from '../server/intake/freshness-journal-verifier.mjs';
import {operationalAuthAuthorityId} from '../server/intake/operational-auth-domain.mjs';
import {journalConfig} from './helpers/owner-revision-history.mjs';
import {isolateOwnerRevision,setup} from './helpers/owner-revision-live.mjs';

const linux = {skip:process.platform !== 'linux' || process.getuid() === 0};

// This test exercises the authority adapters only. Derive the cancellation
// commitment over the unchanged genesis snapshot without writing MAIN.
async function reserve(t) {
  const restart = {};
  const {pair,dispatch} = await setup(t,{restart});
  const anchor = JSON.parse(pair.target.anchorBytes);
  const {genesis} = anchor;
  const operationId = operationalAuthAuthorityId(anchor,{operation:'auth.login',operationId:randomUUID()});
  const op = {operationId,operationType:'auth-session',expectedVersion:genesis.version,
    previousPosition:genesis.position,previousCommitment:genesis.commitment};
  const db = new DatabaseSync(pair.active.path,{readOnly:true});
  const verifier = createMainCheckpointV2JournalHeadVerifier(journalConfig(pair,db));
  let nextCommitment;
  const position = String(BigInt(genesis.position)+1n), version = String(BigInt(genesis.version)+2n);
  try {
    nextCommitment = deriveFreshnessJournalEntryCommitment(verifier,{
      operationId,operationType:'cancel-auth-session',previousCommitment:genesis.commitment,
      position,version,snapshot:genesis.snapshot,
    });
  } finally { closeFreshnessJournalVerifier(verifier); db.close(); }
  assert.equal((await dispatch('reserve',op)).transport,'RESPONSE_RECEIVED');
  assert.equal((await dispatch('observe',op)).remoteState,'PREPARED');
  await restart.reboot();
  const rows = () => JSON.parse(readFileSync(restart.recordsPath,'utf8'));
  const final = {...op,position,nextCommitment};
  return {restart,dispatch,op,final,rows,version};
}

test('owner authority reloads the cancellation claim and finalizes only its reserved login',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const {restart,dispatch,op,final,rows,version} = await reserve(t);
  const {cancel} = restart;
  const initial = rows();
  const prepared = await cancel('discoverPrepared',{});
  assert.equal(prepared.remoteState,'PREPARED');
  assert.deepEqual(prepared.operation,op);
  await assert.rejects(cancel('discoverPrepared',op));
  await assert.rejects(cancel('claimCancellation',{...op,operationType:'nonce'}));
  await assert.rejects(cancel('finalizeCancellation',{...final,operationType:'campaign-revision'}));
  await assert.rejects(cancel('confirm',final));
  await assert.rejects(cancel('reserve',op));
  await assert.rejects(restart.recover('claimCancellation',op));
  assert.throws(() => dispatch('claimCancellation',op));
  assert.deepEqual(rows(),initial);

  assert.equal((await cancel('claimCancellation',op)).transport,'RESPONSE_RECEIVED');
  assert.equal((await cancel('observe',op)).remoteState,'CANCELLING');
  const claimed = rows();
  for (const key of ['STATE','OP#'+op.operationId]) {
    assert.equal(claimed.find(row => row.sk.S === key).state.S,'CANCELLING');
  }
  await restart.reboot();
  await assert.rejects(cancel('finalizeCancellation',final));
  const found = await restart.cancel('discoverPrepared',{});
  assert.equal(found.remoteState,'CANCELLING');
  assert.deepEqual(found.operation,op);
  assert.equal((await restart.cancel('observe',final)).remoteState,'CANCELLING');
  assert.deepEqual(rows(),claimed);

  // A delayed confirmation cannot overtake a durable cancellation claim.
  assert.equal((await restart.recover('confirm',final)).transport,'UNKNOWN');
  assert.deepEqual(rows(),claimed);
  await restart.reboot();
  assert.equal((await restart.cancel('finalizeCancellation',final)).transport,'RESPONSE_RECEIVED');
  assert.equal((await restart.cancel('observe',final)).remoteState,'CANCELLED');
  const terminal = rows();
  assert.equal(terminal.length,initial.length);
  const state = terminal.find(row => row.sk.S === 'STATE');
  assert.equal(state.state.S,'CONFIRMED');
  assert.equal(state.version.N,version);
  assert.equal(state.operation_id,undefined);
  const ledger = terminal.find(row => row.sk.S === 'OP#'+op.operationId);
  assert.equal(ledger.state.S,'CANCELLED');
  for (const item of [state,ledger]) {
    assert.equal(item.position.N,final.position);
    assert.equal(item.commitment.S,final.nextCommitment);
  }
  const reader = await restart.reboot();
  assert.equal((await restart.cancel('observe',final)).remoteState,'CANCELLED');
  const head = {previousPosition:final.position,expectedVersion:version,previousCommitment:final.nextCommitment};
  assert.equal((await reader.observeHead(head)).remoteState,'CONFIRMED');
  assert.equal((await reader.observeFinalization(head)).remoteState,'CONFIRMED');
  assert.deepEqual(rows(),terminal);
});

test('owner authority refuses a divergent predecessor or ledger without a partial cancellation',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const {restart,op,final,rows} = await reserve(t);
  const prepared = rows();
  const wrong = {...op,previousCommitment:'0'.repeat(64)};
  assert.notEqual(wrong.previousCommitment,op.previousCommitment);
  assert.equal((await restart.cancel('observe',wrong)).remoteState,'UNCERTAIN');
  assert.equal((await restart.cancel('claimCancellation',wrong)).transport,'UNKNOWN');
  assert.deepEqual(rows(),prepared);
  await restart.reboot();
  assert.equal((await restart.cancel('claimCancellation',op)).transport,'RESPONSE_RECEIVED');
  const divergent = rows();
  divergent.find(row => row.sk.S === 'OP#'+op.operationId).previous_commitment.S = wrong.previousCommitment;
  writeFileSync(restart.recordsPath,JSON.stringify(divergent));
  await restart.reboot();
  const discovery = await restart.cancel('discoverPrepared',{});
  assert.equal(discovery.remoteState,'UNCERTAIN');
  assert.equal(discovery.operation,undefined);
  assert.equal((await restart.cancel('observe',final)).remoteState,'UNCERTAIN');
  assert.equal((await restart.cancel('finalizeCancellation',final)).transport,'UNKNOWN');
  assert.deepEqual(rows(),divergent);
});
