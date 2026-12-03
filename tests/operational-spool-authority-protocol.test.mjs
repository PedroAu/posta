import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  OPERATIONAL_SPOOL_AUTHORITY_PROTOCOL as protocol,
  OPERATIONAL_SPOOL_AUTHORITY_METHODS as methods,
  captureOperationalSpoolAuthorityRequest as capture,
  buildOperationalSpoolAuthorityResponse as respond,
  captureOperationalSpoolAuthorityResponse as receive,
  operationalSpoolAuthorityRequestSigningBytes as signingBytes,
  isOperationalSpoolAuthorityMutation as mutation,
} from '../server/intake/operational-spool-authority-protocol.mjs';
import { captureOperationalV2AuthorityRequest as captureMain } from '../server/intake/operational-v2-authority-protocol.mjs';
import { buildOperationalSpoolAuthorityTransaction as build, inspectOperationalSpoolAuthoritySnapshot as inspect } from '../server/intake/operational-spool-authority-transaction.mjs';

const identity = Object.freeze({ installationId: 'installation', storeId: 'spool', generationId: 'spool-generation', epochId: 'spool-epoch', rootVersion: '2', generationRecordSha256: 'a'.repeat(64) });
const base = Object.freeze({ operationId: 'operation', operationType: 'intent', expectedVersion: '8', previousCommitment: 'b'.repeat(64), previousPosition: '3' });
function request(method = 'reserve', overrides = {}) {
  const payload = method === 'discoverPrepared' ? {} : method === 'observeHead'
    ? { expectedVersion: '8', previousPosition: '3', previousCommitment: 'b'.repeat(64) }
    : ['confirm', 'finalizeCancellation'].includes(method)
      ? { ...base, position: '4', nextCommitment: 'c'.repeat(64) }
      : method === 'installRecoveryBarrier' ? { ...base, operationType: 'checkpoint' } : { ...base };
  return { protocol, requestId: '00000000-0000-4000-8000-000000000001', identity: { ...identity }, payload, ...overrides };
}
const outcome = (remoteState = 'UNCERTAIN', transport = 'RESPONSE_RECEIVED') => ({ transport, remoteState, clean: false, admission: false, ack: false });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('spool protocol preserves exact request/response binding and never grants ACK', () => {
  for (const method of methods) {
    const req = capture(method, request(method));
    const body = JSON.stringify(req);
    const response = respond(method, req, body, outcome());
    assert.deepEqual(receive(method, req, body, response), response);
    assert.equal(response.requestDigest, sha(body));
    for (const key of ['clean', 'admission', 'ack']) {
      assert.throws(() => respond(method, req, body, { ...outcome(), [key]: true }));
    }
    assert.equal(mutation(method), !['observe', 'observeHead', 'discoverPrepared'].includes(method));
  }
});

test('main and spool wire identities and signature domains cannot be substituted', () => {
  assert.throws(() => captureMain('reserve', request()));
  assert.throws(() => capture('reserve', { ...request(), protocol: 'POSTA_AUTHORITY_RPC_V2' }));
  for (const storeId of ['main', 'dlq', 'spool-extra', '']) {
    assert.throws(() => capture('reserve', request('reserve', { identity: { ...identity, storeId } })));
  }
  const body = JSON.stringify(request());
  const bytes = signingBytes('abcde12345', '/v2/spool-authority/reserve', body);
  assert.deepEqual(JSON.parse(bytes), ['posta/spool-authority-request/v1', 'abcde12345', 'POST', '/v2/spool-authority/reserve', sha(body)]);
  for (const path of ['/v2/authority/reserve', '/v2/spool-authority/send', '/v2/spool-authority/reserve?x=1']) assert.throws(() => signingBytes('abcde12345', path, body));
});

test('only spool mutation types and recovery methods are accepted', () => {
  for (const operationType of ['schema', 'open', 'nonce', 'binding', 'intent', 'conflict', 'quarantine', 'replay-spool', 'checkpoint']) {
    assert.equal(capture('reserve', request('reserve', { payload: { ...base, operationType } })).payload.operationType, operationType);
  }
  for (const operationType of ['auth-session', 'consent-grant', 'schedule-operation', 'schedule-stage', 'schedule-publish', 'provider-completion', 'replay-main']) {
    assert.throws(() => capture('reserve', request('reserve', { payload: { ...base, operationType } })));
  }
  for (const method of ['send', 'observeFinalization', 'observeFinalizationPrepared', '__proto__']) assert.throws(() => capture(method, request()));
});

test('malformed, accessor, proxy, extra and overflow inputs are refused without reads', () => {
  let reads = 0;
  const evil = { get protocol() { reads++; return protocol; } };
  assert.throws(() => capture('reserve', evil));
  assert.equal(reads, 0);
  assert.throws(() => capture('reserve', request('reserve', { requestId: { toString() { reads++; return '00000000-0000-4000-8000-000000000001'; } } })));
  assert.throws(() => capture('observe', request('observe', { payload: new Proxy(base, { getOwnPropertyDescriptor() { reads++; throw new Error('trap'); } }) })));
  assert.equal(reads, 0);
  assert.throws(() => capture('reserve', new Proxy(request(), {})));
  for (const req of [request('reserve', { extra: true }), request('reserve', { payload: { ...base, table: 'foreign' } }), request('reserve', { payload: { ...base, expectedVersion: '18446744073709551616' } }), request('reserve', { payload: { ...base, previousPosition: '01' } }), request('reserve', { identity: { ...identity, installationId: 'bad#STORE#main' } })]) assert.throws(() => capture('reserve', req));
});

test('response replay, identity drift, nonmatching body and invalid state do not become evidence', () => {
  const req = request(); const body = JSON.stringify(req); const response = respond('reserve', req, body, outcome());
  for (const candidate of [{ ...response, requestId: '00000000-0000-4000-8000-000000000002' }, { ...response, requestDigest: 'd'.repeat(64) }, { ...response, identity: { ...identity, generationId: 'other' } }, { ...response, result: outcome('CONFIRMED') }]) assert.throws(() => receive('reserve', req, body, candidate));
  assert.throws(() => respond('reserve', req, JSON.stringify({ ...req, payload: { ...base, operationId: 'other' } }), outcome()));
  assert.throws(() => respond('reserve', req, body.replace('"protocol":', '"protocol":"duplicate","protocol":'), outcome()));
  assert.throws(() => respond('observe', request('observe'), JSON.stringify(request('observe')), outcome('PREPARED', 'UNKNOWN')));
});

test('pure Dynamo builders use spool namespace exclusively and preserve exact transition conditions', () => {
  for (const method of methods) {
    const transaction = build(method, { table: 'fixture-table', request: request(method) });
    for (const item of transaction.TransactItems) {
      const operation = Object.values(item)[0];
      const key = operation.Key ?? operation.Item;
      assert.equal(key.pk.S, 'INSTALL#installation#STORE#spool');
      assert.equal(operation.TableName, 'fixture-table');
      if (operation.ExpressionAttributeValues?.[':store']) assert.equal(operation.ExpressionAttributeValues[':store'].S, 'spool');
    }
  }
  const reservation = build('reserve', { table: 'fixture-table', request: request() });
  assert.match(reservation.TransactItems[0].Update.ConditionExpression, /generation_id = :generation AND epoch_id = :epoch/);
  assert.equal(reservation.TransactItems[1].Put.Item.operation_type.S, 'intent');
  assert.throws(() => build('confirm', { table: 'fixture-table', request: request('confirm', { payload: { ...base, position: '5', nextCommitment: 'c'.repeat(64) } }) }));
  assert.throws(() => build('installRecoveryBarrier', { table: 'fixture-table', request: request() }));
  assert.throws(() => build('reserve', { table: 'fixture-table', request: request(), storeId: 'main' }));
});

test('joint spool STATE/OP observation rejects cross-store, generation and head substitution', () => {
  const transaction = build('reserve', { table: 'fixture-table', request: request() });
  const ledger = transaction.TransactItems[1].Put.Item;
  const state = { pk: ledger.pk, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: identity.installationId }, store_id: { S: 'spool' }, generation_id: { S: identity.generationId }, epoch_id: { S: identity.epochId }, version: { N: '9' }, position: { N: '3' }, commitment: { S: base.previousCommitment }, state: { S: 'PREPARED' }, operation_id: { S: base.operationId } };
  const snapshot = { Responses: [{ Item: state }, { Item: ledger }] };
  const options = { table: 'fixture-table', request: request('observe') };
  assert.deepEqual(inspect('observe', options, snapshot), { remoteState: 'PREPARED', clean: false, admission: false, ack: false });
  for (const [key, value] of [['store_id', { S: 'main' }], ['generation_id', { S: 'main-generation' }], ['version', { N: '10' }], ['pk', { S: 'INSTALL#installation#STORE#main' }]]) {
    assert.equal(inspect('observe', options, { Responses: [{ Item: { ...state, [key]: value } }, { Item: ledger }] }).remoteState, 'UNCERTAIN');
  }
  assert.equal(inspect('observe', options, { Responses: [{ Item: state }] }).remoteState, 'UNCERTAIN');
});
