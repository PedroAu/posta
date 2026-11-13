import test from 'node:test';
import assert from 'node:assert/strict';
import { planUnsubscribeScope } from '../server/intake/unsubscribe-scope-plan.mjs';

test('escopo do pedido preserva concessão que ocorreu depois da captura', () => {
  const old = { epochId: 'old', purposeId: 'marketing', active: true };
  const newer = { epochId: 'new', purposeId: 'marketing', active: true };
  const plan = planUnsubscribeScope([old], [{ ...old, active: false }, newer]);
  assert.deepEqual(plan.revoke, []);
  assert.deepEqual(plan.laterActive, [{ epochId: 'new', purposeId: 'marketing' }]);
});

test('link antigo usado após reinscrição inclui a inscrição já existente na captura', () => {
  const captured = [{ epochId: 'old', purposeId: 'marketing', active: false }, { epochId: 'new', purposeId: 'marketing', active: true }];
  const plan = planUnsubscribeScope(captured, captured);
  assert.deepEqual(plan.revoke, [{ epochId: 'new', purposeId: 'marketing' }]);
  assert.deepEqual(plan.laterActive, []);
});

test('histórico ausente, reativação de época ou entrada ambígua falham fechados', () => {
  const revoked = { epochId: 'old', purposeId: 'marketing', active: false };
  assert.throws(() => planUnsubscribeScope([revoked], []), /unavailable/);
  assert.throws(() => planUnsubscribeScope([revoked], [{ ...revoked, active: true }]), /unavailable/);
  assert.throws(() => planUnsubscribeScope([revoked, revoked], [revoked]), /unavailable/);
  const overlapping = [{ epochId: 'old', purposeId: 'marketing', active: true }, { epochId: 'new', purposeId: 'marketing', active: true }];
  assert.throws(() => planUnsubscribeScope(overlapping, overlapping), /unavailable/);
  assert.throws(() => planUnsubscribeScope([{ ...overlapping[0], active: false }], overlapping), /unavailable/);
  assert.throws(() => planUnsubscribeScope([{ get epochId() { throw new Error('must not run'); }, purposeId: 'x', active: true }], []), /unavailable/);
});
