import test from 'node:test';
import assert from 'node:assert/strict';
import { loadProtectedDlqPublicFiles } from '../server/intake/protected-dlq-source.mjs';

test('protected host source is unavailable outside Linux', { skip: process.platform === 'linux' }, () => {
  assert.throws(() => loadProtectedDlqPublicFiles(), /protected mediator source unavailable/);
});
