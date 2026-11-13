import test from 'node:test';
import assert from 'node:assert/strict';
import { createExperimentalWorkerSendClient, serveExperimentalWorkerSendPeer } from '../server/intake/peer-channel.mjs';

test('worker send transport refuses non-test environments before opening a descriptor', () => {
  const old = process.env.NODE_ENV;
  try {
    for (const value of ['production', 'development', undefined]) {
      if (value === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = value;
      assert.throws(() => createExperimentalWorkerSendClient(999999, 1000), /unknown/);
      assert.throws(() => serveExperimentalWorkerSendPeer(999999, { runWorker() {} }, 1000), /unknown/);
    }
  } finally { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; }
});
