import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const driver = fileURLToPath(new URL('./helpers/synthetic-continuity-composition-process.mjs', import.meta.url));

test('synthetic clock refuses production, Lambda, non-test slice and other offsets before opening composition', () => {
  const base = { ...process.env, NODE_ENV: 'test', POSTA_TEST_SLICE: '1', POSTA_CONTINUITY_SYNTHETIC_CLOCK_OFFSET_MS: '120000' };
  delete base.AWS_LAMBDA_FUNCTION_NAME;
  const cases = [
    ['production', { NODE_ENV: 'production' }],
    ['non-test slice', { POSTA_TEST_SLICE: '0' }],
    ['Lambda', { AWS_LAMBDA_FUNCTION_NAME: 'qa-fixture' }],
    ['other offset', { POSTA_CONTINUITY_SYNTHETIC_CLOCK_OFFSET_MS: '119999' }],
    ['invalid offset', { POSTA_CONTINUITY_SYNTHETIC_CLOCK_OFFSET_MS: 'NaN' }],
  ];
  for (const [name, change] of cases) {
    const run = spawnSync(process.execPath, [driver, '/definitely-absent-qa-composition', '0'.repeat(64), 'none'],
      { env: { ...base, ...change }, encoding: 'utf8', timeout: 5000 });
    assert.equal(run.status, 1, name);
    assert.match(run.stderr, /fixture clock unavailable/, name);
    assert.doesNotMatch(run.stderr, /ENOENT|sqlite|composition unavailable/, name);
  }
});
