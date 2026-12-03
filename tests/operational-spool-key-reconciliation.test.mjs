import assert from 'node:assert/strict';
import test from 'node:test';
import { createSpoolKeyReservationFixture as fixture } from './helpers/spool-key-reservation-fixture.mjs';
import { buildOperationalSpoolKeyReservation as build, inspectOperationalSpoolKeyReservation as exactObservation } from '../server/intake/operational-spool-key-reservation.mjs';
import { reconcileOperationalSpoolKeyReservation as reconcile } from '../server/intake/operational-spool-key-reconciliation.mjs';

function scenario() {
  const first = fixture(); const a = build(first.input);
  const second = fixture({ pair: first.pair, installationId: 'installation-b', operationId: '00000000-0000-4000-8000-000000000002', globalHead: a.nextGlobalHead });
  const b = build(second.input); const rows = new Map();
  for (const row of [...a.expectedItems, ...b.expectedItems]) rows.set(`${row.pk.S}\0${row.sk.S}`, row);
  return { first, a, second, b, history: { initialGlobalHead: first.input.globalHead, currentGlobalHead: b.nextGlobalHead, items: [...rows.values()] } };
}
test('exact old OP reconciles against a complete newer head, without granting authority', () => {
  const { first, a, history } = scenario();
  const current = new Map(history.items.map(item => [`${item.pk.S}\0${item.sk.S}`, item]));
  const oldRead = { $metadata: { httpStatusCode: 200 }, Responses: a.expectedItems.map(item => ({ Item: current.get(`${item.pk.S}\0${item.sk.S}`) })) };
  assert.equal(exactObservation(first.input, oldRead).reservationObserved, false);
  const result = reconcile(first.input, history);
  assert.equal(result.reservationObserved, true); assert.equal(result.historicalInclusion, true);
  for (const name of ['authorityCurrent','materialUnique','materialWritePermitted','continuity','epochFresh','admission','ack','send']) assert.equal(result[name], false);
});
test('changed intent, omitted OP/material and forged current head never reconcile', () => {
  const { first, a, history } = scenario();
  assert.equal(reconcile({ ...first.input, operationId: '00000000-0000-4000-8000-000000000009' }, history).reservationObserved, false);
  assert.equal(reconcile({ ...first.input, globalHead: a.nextGlobalHead }, history).reservationObserved, false);
  for (const prefix of ['OP#','MATERIAL#']) {
    const found = history.items.find(item => item.sk.S.startsWith(prefix));
    assert.equal(reconcile(first.input, { ...history, items: history.items.filter(item => item !== found) }).reservationObserved, false);
  }
  assert.equal(reconcile(first.input, { ...history, currentGlobalHead: { ...history.currentGlobalHead, digest: 'f'.repeat(64) } }).reservationObserved, false);
});
test('history is captured without invoking accessors, proxies or array prototype callbacks', () => {
  const { first, history } = scenario();
  let invoked = 0;
  const hostile = Object.create(Array.prototype);
  hostile.map = () => { invoked++; throw new Error('must not execute'); };
  Object.setPrototypeOf(history.items, hostile);
  assert.equal(reconcile(first.input, history).historicalInclusion, true);
  assert.equal(invoked, 0);
  const accessor = [...history.items];
  Object.defineProperty(accessor, '0', { get() { invoked++; return history.items[0]; }, enumerable: true });
  assert.throws(() => reconcile(first.input, { ...history, items: accessor }));
  assert.throws(() => reconcile(first.input, { ...history, items: new Proxy(history.items, {}) }));
  assert.equal(invoked, 0);
});
