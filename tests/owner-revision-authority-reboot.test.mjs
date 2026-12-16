import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import test from 'node:test';
import {verifyPinnedOwnerRevisionSession} from '../server/intake/owner-revision-pinned.mjs';
import {isolateOwnerRevision,login,setup} from './helpers/owner-revision-live.mjs';

const linux = {skip:process.platform !== 'linux' || process.getuid() === 0};

test('owner authority reopens prepared and confirmed records through fresh V2 adapters',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const restart = {};
  const fixture = await setup(t,{restart});
  const {pair,session,dispatch,client} = fixture;
  const {read,recover,authority,recordsPath} = restart;
  const records = () => JSON.parse(readFileSync(recordsPath,'utf8'));
  assert.equal(statSync(recordsPath).mode & 0o777,0o600);
  const initial = records();
  const {cookie,commitment} = await login(fixture);
  const pending = records();
  assert.equal(pending.length,initial.length+1);
  const state = pending.find(item => item.sk.S === 'STATE');
  const ledger = pending.find(item => item.sk.S === 'OP#'+state.operation_id.S);
  assert.equal(state.state.S,'PREPARED');
  assert.equal(ledger.state.S,'PREPARED');
  assert.equal(ledger.operation_type.S,'auth-session');

  const reader = await restart.reboot();
  assert.equal(client.status().closed,true);
  assert.notEqual(reader,client);
  assert.notEqual(restart.read,read);
  assert.notEqual(restart.recover,recover);
  assert.deepEqual(restart.authority,authority);
  await assert.rejects(recover('discoverPrepared',{}));
  assert.deepEqual(records(),pending);
  const found = await restart.recover('discoverPrepared',{});
  assert.equal(found.remoteState,'PREPARED');
  assert.equal(found.operation.operationId,ledger.operation_id.S);
  assert.equal((await dispatch('observe',found.operation)).remoteState,'PREPARED');
  const confirmation = {...found.operation,position:'1',nextCommitment:commitment};
  assert.equal((await restart.recover('observeFinalizationPrepared',confirmation)).remoteState,'PREPARED');
  await assert.rejects(restart.recover('reserve',found.operation));
  await assert.rejects(restart.recover('confirm',{...confirmation,operationType:'nonce'}));
  assert.throws(() => dispatch('discoverPrepared',{}));
  assert.deepEqual(records(),pending);
  assert.equal((await restart.recover('confirm',confirmation)).transport,'RESPONSE_RECEIVED');

  const confirmed = records();
  assert.equal(confirmed.length,pending.length);
  for (const key of ['STATE',ledger.sk.S]) {
    const item = confirmed.find(row => row.sk.S === key);
    assert.equal(item.state.S,'CONFIRMED');
    assert.equal(item.commitment.S,commitment);
    assert.equal(item.position.N,'1');
  }
  const final = await restart.reboot();
  assert.equal(reader.status().closed,true);
  assert.equal((await dispatch('observe',confirmation)).remoteState,'CONFIRMED');
  assert.equal((await restart.recover('observe',confirmation)).remoteState,'CONFIRMED');
  const answer = await verifyPinnedOwnerRevisionSession(session,final,pair,{
    operation:'auth.inspect',operationId:randomUUID(),session:cookie.token,payload:{},
  });
  assert.equal(answer.ownerSessionVerified,true);
  assert.equal(answer.headVersion,'44');
  assert.deepEqual(records(),confirmed);

  // Storage loss must not silently return to genesis or the in-memory map.
  unlinkSync(recordsPath);
  await assert.rejects(restart.reboot(),{code:'ENOENT'});
  assert.equal(final.status().closed,true);
  await assert.rejects(restart.recover('observe',confirmation));
});

test('a surviving PREPARED state cannot recover its missing operation from the old adapter',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const restart = {};
  const fixture = await setup(t,{restart});
  await login(fixture);
  const {recordsPath} = restart;
  const items = JSON.parse(readFileSync(recordsPath,'utf8'));
  const state = items.find(item => item.sk.S === 'STATE');
  assert.equal(state.state.S,'PREPARED');
  const missing = items.filter(item => item.sk.S !== 'OP#'+state.operation_id.S);
  assert.equal(missing.length,items.length-1);
  writeFileSync(recordsPath,JSON.stringify(missing));
  await restart.reboot();
  const observed = await restart.recover('discoverPrepared',{});
  assert.equal(observed.remoteState,'UNCERTAIN');
  assert.equal(observed.operation,undefined);
  assert.deepEqual(JSON.parse(readFileSync(recordsPath,'utf8')),missing);
});
