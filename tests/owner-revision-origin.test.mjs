import assert from 'node:assert/strict';
import { closeSync, readSync } from 'node:fs';
import test from 'node:test';
import { verifyClosedOwnerRevisionOrigin as verify } from '../server/intake/owner-revision-origin.mjs';
import { createOwnerRevisionOrigin, isolateOwnerRevision } from './helpers/owner-revision-origin.mjs';

test('closed owner genesis requires fresh independent head and finalization', {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
  if (isolateOwnerRevision(t, import.meta.url)) return;
  const {pair, session, client, calls, responses, connect} = await createOwnerRevisionOrigin(t);
  await assert.rejects(verify({...session}, client, pair));
  await assert.rejects(verify(session, {...client}, pair));
  await assert.rejects(verify(session, client, {...pair, verifiedHandover:{...pair.verifiedHandover}}));
  await assert.rejects(verify(session, client, {...pair, assertFence:() => false}));
  assert.equal(calls.length, 0);

  const report = await verify(session, client, pair);
  assert.deepEqual(report, {catalogueVerified:true, genesisOnly:true, authorityCurrent:false,
    grant:false, admission:false, ack:false, send:false, authorityHeadObserved:true, finalizationObserved:true});
  assert.deepEqual(calls.map(call => call.method), ['observeHead','observeFinalization']);
  const genesis = pair.verifiedHandover.payload.newGenesis;
  for (const {request} of calls) assert.deepEqual({...request.payload}, {
    expectedVersion:genesis.version, previousPosition:genesis.position, previousCommitment:genesis.commitment,
  });
  await assert.rejects(verify(session, client, {...pair, report}));
  for (const [phase, saved] of [['observeHead',responses[0]], ['observeFinalization',responses[1]]]) {
    const replay = await connect({mutateReply:(method, bytes) => phase === method ? saved : bytes});
    await assert.rejects(verify(session, replay, pair));
    assert.equal(replay.status().channelBroken, true);
    assert.equal(calls.at(-1).method, phase);
  }
  assert.equal(new Set(calls.map(call => call.request.requestId)).size, calls.length);

  // Change the synthetic independent state actually read by the V2 backend.
  // Corrupt finalization after a matching head as well as the first observation.
  for (const [method, key, field, value] of [
    ['observeHead', 'STATE', 'state', {S:'PREPARED'}],
    ['observeHead', 'STATE', 'commitment', {S:'0'.repeat(64)}],
    ['observeFinalization', 'STATE', 'position', {N:'1'}],
    ['observeFinalization', 'STATE', 'version', {N:'44'}],
    ['observeFinalization', 'RECEIPT', 'declaration_digest', {S:'0'.repeat(64)}],
  ]) {
    let changed = false;
    const divergent = await connect({mutateRows(current, rows) {
      if (current !== method) return;
      const item = rows.find(row => row.Item?.sk.S === key).Item;
      item[field] = value;
      if (value.S === 'PREPARED') {
        item.operation_id = {S:'pending-operation'};
        item.version = {N:String(BigInt(genesis.version) + 1n)};
      }
      changed = true;
    }});
    await assert.rejects(verify(session, divergent, pair));
    assert.equal(changed, true, field);
    assert.equal(calls.at(-1).method, method);
    assert.equal(divergent.status().uncertain, true);
    const count = calls.length;
    await assert.rejects(verify(session, divergent, pair));
    assert.equal(calls.length, count);
  }

  const changed = await connect({mutateReply(method, bytes) {
    if (method === 'observeHead') {
      // Simulate a local writer even though the head appears unchanged.
      pair.target.db.exec('PRAGMA query_only=OFF; UPDATE posta_freshness_head SET position=position; PRAGMA query_only=ON');
    }
    return bytes;
  }});
  await assert.rejects(verify(session, changed, pair));
  assert.equal(calls.at(-1).method, 'observeHead');
  const lost = await connect({mutateReply(method, bytes) {
    if (method === 'observeFinalization') closeSync(7);
    return bytes;
  }});
  await assert.rejects(verify(session, lost, pair));
  assert.equal(calls.at(-1).method, 'observeFinalization');
  assert.throws(session.check);
  await assert.rejects(verify(session, client, pair));
  assert.throws(() => readSync(35, Buffer.alloc(1)), {code:'EAGAIN'});
  assert.equal(pair.source.db.isTransaction, false);
  assert.equal(pair.target.db.isTransaction, false);
});
