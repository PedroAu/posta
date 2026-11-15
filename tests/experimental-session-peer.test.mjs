import test from 'node:test';
import assert from 'node:assert/strict';
import { createExperimentalSessionPeerClient, serveExperimentalSessionPeer } from '../server/intake/experimental-session-peer.mjs';
import { createExperimentalSessionOnlyApp } from '../server/intake/experimental-session-app.mjs';
import { findSessionUser } from '../server/session-identity.mjs';

test('missing or malformed tokens never query the session table; legacy text remains readable', () => {
  let queries = 0;
  const db = { prepare() { queries++; return { get: token => ({ token }) }; } };
  for (const token of [undefined, null, '', ' ', '\u0000', 'a\nb', 0]) {
    assert.equal(findSessionUser(db, token, 1), undefined);
  }
  assert.equal(queries, 0);
  assert.deepEqual(findSessionUser(db, 'session-fixture', 1), { token: 'session-fixture' });
  assert.equal(queries, 1);
});

test('session IPC refuses production, Lambda and unbranded clients before opening descriptors', () => {
  const nodeEnv = process.env.NODE_ENV, lambda = process.env.AWS_LAMBDA_FUNCTION_NAME;
  try {
    process.env.NODE_ENV = 'production'; delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    assert.throws(() => createExperimentalSessionPeerClient(3), /unavailable/);
    assert.throws(() => serveExperimentalSessionPeer(3, () => null, () => {}), /unavailable/);
    process.env.NODE_ENV = 'test'; process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic';
    assert.throws(() => createExperimentalSessionPeerClient(3), /unavailable/);
    assert.throws(() => createExperimentalSessionOnlyApp({ resolveSession() {} }), /unavailable/);
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    assert.throws(() => createExperimentalSessionOnlyApp({ resolveSession() {} }), /unavailable/);
  } finally {
    if (nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnv;
    if (lambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME; else process.env.AWS_LAMBDA_FUNCTION_NAME = lambda;
  }
});
