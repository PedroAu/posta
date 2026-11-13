import test from 'node:test';
import assert from 'node:assert/strict';
import { createExperimentalUnifiedRuntime } from '../server/intake/experimental-unified-runtime.mjs';

test('same-process harness refuses every non-test environment before evaluating configuration', async () => {
  const old = process.env.NODE_ENV;
  try {
    for (const value of ['production', 'development', undefined]) {
      if (value === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = value;
      const config = { get mainDb() { throw new Error('configuration accessed'); } };
      await assert.rejects(createExperimentalUnifiedRuntime(config), /unavailable/);
    }
  } finally { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; }
});
