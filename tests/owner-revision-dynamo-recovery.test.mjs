// One live FD6 grant per isolated process. All Dynamo rows are synthetic.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createOwnerRevisionDynamoAuthority } from '../server/intake/inspected-dynamo-authority.mjs';
import {
  beginOwnerRevisionScope, endOwnerRevisionScope, negotiateOwnerRevisionWrite,
} from '../server/intake/operational-owner-revision-scope.mjs';
import { bindOwnerRevisionRequest } from '../server/intake/owner-revision-operation.mjs';
import { createOwnerRevisionRecoveryPermit } from '../server/intake/owner-revision-rpc-scope.mjs';
import { createOperationalV2AuthorityFixture, operationalV2AuthorityFixtureIdentity } from './helpers/operational-v2-authority-fixture.mjs';
import { createOperationalV2FixtureState } from './helpers/operational-v2-fixture-state.mjs';
import { selection as archiveFixture } from './helpers/owner-revision-snapshots.mjs';

const { installationId, storeId, generationId, epochId } = operationalV2AuthorityFixtureIdentity;
const archive = { ...archiveFixture, installationId, storeId, generationId, epochId };
const selection = { archive, activeMainDev:'0', activeMainIno:'8' };
const { operationId, operationUuid, requestDigest } = bindOwnerRevisionRequest(selection, {
  installationId, storeId, tenant:archive.tenantId, actor:archive.actor, campaign:archive.campaign,
  operationId:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', payload:{ action:'approve', revision:'revision:1' },
});
const recovery = { operationId, operationUuid, requestDigest, operationKind:'reconcile-committed' };
const intent = { ...recovery, action:'reconcile' };
const successor = { position:'1', version:'44', commitment:'e'.repeat(64) };

function seededTable(fixture, terminal) {
  let rows;
  createOperationalV2FixtureState(fixture, { persist:initial => { rows = initial; } });
  const state = rows.find(item => item.pk.S === 'INSTALL#'+installationId+'#STORE#main' && item.sk.S === 'STATE');
  const operation = {
    pk:state.pk, sk:{ S:'OP#'+operationId }, protocol:state.protocol,
    installation_id:state.installation_id, store_id:state.store_id, generation_id:state.generation_id, epoch_id:state.epoch_id,
    operation_id:{ S:operationId }, operation_type:{ S:'campaign-revision' }, expected_version:state.version,
    previous_commitment:state.commitment, previous_position:state.position, state:{ S:terminal ? 'CONFIRMED' : 'PREPARED' },
  };
  if (terminal) {
    state.version = { N:successor.version };
    state.position = operation.position = { N:successor.position };
    state.commitment = operation.commitment = { S:successor.commitment };
  } else {
    state.operation_id = operation.operation_id;
    state.state = operation.state;
    state.version = { N:'43' };
  }
  return createOperationalV2FixtureState(fixture, { restore:() => [...rows, operation] });
}

async function exercise(terminal) {
  const bytes = Buffer.alloc(4097);
  const session = await negotiateOwnerRevisionWrite(JSON.parse(bytes.subarray(0, readSync(8, bytes))));
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic-revision-recovery';
  const fixture = await createOperationalV2AuthorityFixture();
  const { bindings, verifiedHandover } = fixture;
  const { version, position, commitment } = verifiedHandover.payload.newGenesis;
  const base = { operationId, operationType:'campaign-revision', expectedVersion:version,
    previousPosition:position, previousCommitment:commitment };
  const full = { ...base, position:successor.position, nextCommitment:successor.commitment };
  const scope = await beginOwnerRevisionScope(session, selection, intent);
  const permit = createOwnerRevisionRecoveryPermit(session, scope, selection, intent, { version, position, commitment }, successor, terminal);
  const table = seededTable(fixture, terminal);
  const calls = [];
  function open(mutate, config = table.client.config) {
    const client = { config, async send(command) {
      calls.push(command);
      const response = await table.client.send(command);
      if (response.Responses) mutate?.(response.Responses);
      return response;
    } };
    return createOwnerRevisionDynamoAuthority({ client, bindings, verifiedHandover, timeoutMs:2000,
      assertDispatchAllowed:() => session.check() }, permit);
  }

  const invalid = [
    ['discoverPrepared', { operationId }], ['confirm', base], ['observe', { ...full, operationId:'f'.repeat(64) }],
    ['observeFinalizationPrepared', { ...full, nextCommitment:'0'.repeat(64) }],
  ];
  if (terminal) invalid.push(['discoverPrepared', {}], ['observe', base], ['confirm', full], ['observeFinalizationPrepared', full]);
  for (const [method, payload] of invalid) {
    const probe = open();
    assert.equal((await probe[method](payload)).transport, 'UNKNOWN');
    assert.equal(calls.length, 0);
    await probe.closeAndWait();
  }

  if (!terminal) {
    const wrong = open(rows => { rows[1].Item.operation_id.S = 'wrong-id'; });
    const found = await wrong.discoverPrepared({});
    assert.equal(found.remoteState, 'UNCERTAIN');
    assert.equal(found.operation, undefined);
    await wrong.closeAndWait();
    for (const index of [0, 1, 2, 3, 4, 5, 6]) {
      const stale = open(rows => { rows[index] = {}; });
      assert.equal((await stale.observeFinalizationPrepared(full)).remoteState, 'UNCERTAIN');
      await stale.closeAndWait();
    }
  }
  calls.length = 0;
  const authority = open();
  for (const name of ['reserve', 'claimCancellation', 'finalizeCancellation', 'installRecoveryBarrier',
    'observeHead', 'observeFinalization']) assert.equal(Object.hasOwn(authority, name), false);
  if (!terminal) {
    const found = await authority.discoverPrepared({});
    assert.deepEqual(found.operation, base);
    assert.equal(found.remoteState, 'PREPARED');
    assert.equal((await authority.observe(base)).remoteState, 'PREPARED');
    assert.equal((await authority.observeFinalizationPrepared(full)).remoteState, 'PREPARED');
    assert.equal((await authority.confirm(full)).transport, 'RESPONSE_RECEIVED');
  }
  const observed = await authority.observe(full);
  assert.deepEqual(observed, { transport:'RESPONSE_RECEIVED', remoteState:'CONFIRMED', clean:false, admission:false, ack:false });
  const transactions = calls.filter(command => command.input.TransactItems);
  assert.deepEqual(transactions.map(c => c.input.TransactItems.length), terminal ? [4] : [4, 4, 7, 4, 4]);
  assert.equal(calls.filter(c => c.constructor.name === 'TransactWriteItemsCommand').length, terminal ? 0 : 1);
  assert.equal(table.ledger().state.S, 'CONFIRMED');
  assert.equal(table.state.commitment.S, successor.commitment);
  // End the grant after the preflight has completed, while the guard
  // awaits the retry policy immediately before the actual transaction.
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let checks = 0;
  const delayed = open(undefined, { async retryStrategy() {
    if (++checks === 2) {
      entered.resolve();
      await release.promise;
    }
    return table.client.config.retryStrategy();
  } });
  const pending = delayed.observe(full);
  await entered.promise;
  await endOwnerRevisionScope(session, scope, selection, intent);
  const count = calls.length;
  assert.equal(calls.at(-1).constructor.name, 'DescribeTableCommand');
  release.resolve();
  assert.equal((await pending).transport, 'UNKNOWN');
  await delayed.closeAndWait();
  assert.equal((await authority.observe(full)).transport, 'UNKNOWN');
  assert.equal(calls.length, count);
  await authority.closeAndWait();
}

if (process.argv[2]?.startsWith('grant-recovery-dynamo-')) {
  await exercise(process.argv[2].endsWith('terminal'));
  process.stdout.write('closed\n');
} else {
  for (const mode of ['prepared', 'terminal']) {
    test('committed revision with FD6 and scoped Dynamo recovery '+mode, {
      skip:process.platform !== 'linux' || process.getuid() === 0,
    }, () => {
      const launcher = fileURLToPath(new URL('./helpers/owner-revision-restart.py', import.meta.url));
      const run = spawnSync('python3', ['-I', '-B', launcher, process.execPath, '--no-warnings',
        fileURLToPath(import.meta.url), 'grant-recovery-dynamo-'+mode], {
        env:{ PATH:process.env.PATH, NODE_ENV:'test', INVOCATION_ID:randomBytes(16).toString('hex') },
        input:JSON.stringify([selection, recovery]), timeout:20000, encoding:'utf8',
      });
      assert.ifError(run.error);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, 'closed\n');
    });
  }
}
