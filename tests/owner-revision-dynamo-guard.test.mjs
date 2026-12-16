// Process-local negative probes. Synthetic bindings and an in-memory table only.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildFreshnessCancellationClaim, buildFreshnessCancellationFinalization, buildFreshnessConfirmation,
  buildFreshnessRecoveryBarrier, buildFreshnessReservation, buildFreshnessSnapshot, buildFreshnessTombstone,
  createOwnerRevisionDynamoProtocol, inspectFreshnessSnapshot,
} from '../server/intake/freshness-dynamo-protocol.mjs';
import {
  createFreshnessDynamoClientCore, createOwnerRevisionDynamoClientCore,
} from '../server/intake/freshness-dynamo-client-core.mjs';
import {
  createOperationalV2InspectedDynamoAuthority, createOwnerRevisionDynamoAuthority,
} from '../server/intake/inspected-dynamo-authority.mjs';
import { createOperationalV2AuthorityFixture } from './helpers/operational-v2-authority-fixture.mjs';
import { createOperationalV2FixtureState } from './helpers/operational-v2-fixture-state.mjs';

const identity = Object.freeze({ table:'posta-test', installationId:'lab', storeId:'main', generationId:'g', epochId:'e' });
const base = Object.freeze({ operationId:'a'.repeat(64), operationType:'campaign-revision', expectedVersion:'42',
  previousPosition:'0', previousCommitment:'b'.repeat(64) });
const confirmation = Object.freeze({ ...base, position:'1', nextCommitment:'c'.repeat(64) });

function environment(t, fixture = false) {
  for (const [name, value] of Object.entries({
    NODE_ENV:fixture ? 'test' : 'production',
    AWS_LAMBDA_FUNCTION_NAME:fixture ? undefined : 'synthetic-v2',
    POSTA_TEST_SLICE:'1',
  })) {
    const previous = process.env[name];
    const set = current => {
      if (current === undefined) delete process.env[name];
      else process.env[name] = current;
    };
    t.after(() => set(previous));
    set(value);
  }
}

test('default production CAS refuses revision builders, even with a fixture flag or extra argument', async t => {
  environment(t);
  for (const build of [buildFreshnessReservation, buildFreshnessConfirmation, buildFreshnessCancellationClaim,
    buildFreshnessCancellationFinalization, buildFreshnessRecoveryBarrier, buildFreshnessTombstone,
    buildFreshnessSnapshot, inspectFreshnessSnapshot]) {
    assert.throws(() => build({ ...identity, ...confirmation }, true), /invalid authority request/);
  }
  let calls = 0;
  const client = { async send() { calls++; } };
  const core = createFreshnessDynamoClientCore({ client, identity, timeoutMs:500, permit:true }, true);
  for (const [method, payload] of [['reserve',base],['confirm',confirmation],['observe',base],
    ['observe',confirmation],['claimCancellation',base],['finalizeCancellation',confirmation]]) {
    await assert.rejects(core[method](payload), /invalid authority request/);
  }
  assert.equal(calls, 0);
  core.close();
});

test('owner revision factories reject missing and fabricated grants before any Dynamo call', async t => {
  environment(t);
  const fixture = await createOperationalV2AuthorityFixture();
  const table = createOperationalV2FixtureState(fixture);
  let calls = 0, traps = 0;
  const client = { config:table.client.config, async send(command) { calls++; return table.client.send(command); } };
  const options = { client, timeoutMs:500, bindings:fixture.bindings, verifiedHandover:fixture.verifiedHandover,
    assertDispatchAllowed:() => true };
  const fake = Object.freeze({ ...base, ...identity, grant:true, scopeId:'d'.repeat(64) });
  for (const permit of [undefined, null, true, () => true, fake, Object.freeze(Object.create(null)),
    new Proxy(fake, { get() { traps++; } })]) {
    assert.throws(() => createOwnerRevisionDynamoProtocol(identity, permit));
    assert.throws(() => createOwnerRevisionDynamoClientCore({ client, identity, timeoutMs:500 }, permit));
    assert.throws(() => createOwnerRevisionDynamoAuthority(options, permit));
  }
  assert.throws(() => createOperationalV2InspectedDynamoAuthority({ ...options, permit:fake }));
  assert.equal(traps, 0);
  assert.equal(calls, 0);
  const ordinary = createOperationalV2InspectedDynamoAuthority(options, fake);
  const origin = fixture.verifiedHandover.payload.newGenesis;
  const response = await ordinary.reserve({ ...base, previousCommitment:origin.commitment });
  assert.deepEqual(response, { transport:'UNKNOWN', remoteState:'UNCERTAIN', clean:false, admission:false, ack:false });
  assert.equal(table.ledger(), undefined);
  assert.equal(table.state.state.S, 'CONFIRMED');
  assert.equal(ordinary.status().uncertain, true);
  await ordinary.closeAndWait();
});

test('legacy Linux test slice does not grant access to the scoped CAS', t => {
  environment(t, true);
  if (process.platform === 'linux') {
    const transaction = buildFreshnessReservation({ ...identity, ...base });
    assert.equal(transaction.TransactItems[1].Put.Item.operation_type.S, base.operationType);
  }
  assert.throws(() => createOwnerRevisionDynamoProtocol(identity, undefined));
  assert.throws(() => createOwnerRevisionDynamoProtocol(identity, Object.freeze({ ...base })));
});
