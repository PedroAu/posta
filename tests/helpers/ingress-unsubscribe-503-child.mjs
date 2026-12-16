// The writer and its only HTTP client die together. No runtime entry point.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { realpathSync, writeSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createExperimentalCooperativeGlobalLock } from '../../server/intake/cooperative-global-lock.mjs';
import {
  createOperationalIngressStagingFixture,
  finishOperationalIngressStagingClosed,
  readOperationalIngressStaging,
  takeOperationalIngressStagedBody,
} from '../../server/intake/operational-ingress-staging-channel.mjs';
import { createOperationalClosedIntakeServer } from '../../server/intake/receiver.mjs';
import { initializeSupervisor, registerNotice, supervisorAllows } from './ingress-consent-supervisor.mjs';
import { resolveFixtureUnsubscribe, seedIngressMain } from './ingress-recovery-main-fixture.mjs';
import { privateIntakeFixture } from './private-intake-fixture.mjs';

assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.platform, 'linux');
assert.match(realpathSync(tmpdir()), /^\/tmp\/posta-503-[a-zA-Z0-9]+$/);
const scenario = process.argv[2];
assert.ok(['manual', 'one-click', 'unconfirmed', 'contended'].includes(scenario));
const seed = privateIntakeFixture({ ordered: true });
const dir = dirname(seed.spoolPath);
const main = new DatabaseSync(join(dir, 'main.sqlite'));
const mainGenesis = seedIngressMain(main, seed);
main.close();
await seed.coordinator.close();
seed.external.close();
const root = initializeSupervisor({ dir, genesis: seed.genesis, mainGenesis });
const lock = createExperimentalCooperativeGlobalLock({ directory: dir });
const f = privateIntakeFixture(
  { ordered: true, resolveToken: resolveFixtureUnsubscribe, withGlobalLock: lock.withGlobalLock },
  root,
);
if (scenario === 'unconfirmed') f.fail('intent');
const receiver = createOperationalIngressStagingFixture(33, 'receiver');
const coordinator = createOperationalIngressStagingFixture(32, 'coordinator');
const server = createOperationalClosedIntakeServer({
  channel: receiver,
  headersTimeoutMs: 3000,
  bodyTimeoutMs: 3000,
});
let posts = 0;
// Fixture supervisor only. Persist refusal before allowing the HTTP listener
// to pass bytes to FD33, even if the coordinator cannot take the lock.
server.prependListener('request', () => {
  assert.equal(++posts, 1);
  registerNotice(root);
});
const socketPath = join(dir, 'receiver.sock');
server.listen(socketPath);
await once(server, 'listening');

async function receive() {
  const stage = await readOperationalIngressStaging(coordinator);
  const { kind, body } = takeOperationalIngressStagedBody(coordinator, stage);
  assert.equal(kind, 'unsubscribe');
  assert.equal(supervisorAllows(root), false);
  const submit = () => f.coordinator.submitUnsubscribe(new TextDecoder('utf-8', { fatal: true }).decode(body));
  if (scenario === 'contended') {
    const other = createExperimentalCooperativeGlobalLock({ directory: dir });
    await other.withGlobalLock(async () => assert.rejects(submit(), /em uso/));
    await other.close();
  } else if (scenario === 'unconfirmed') {
    await assert.rejects(submit());
  } else {
    assert.deepEqual(await submit(), { status: 'persisted', clean: false, httpAcknowledgementPermitted: false });
  }
  await finishOperationalIngressStagingClosed(coordinator, stage);
}

async function postOnce() {
  const automatic = scenario === 'one-click';
  const req = request({
    socketPath,
    method: 'POST',
    agent: false,
    path: '/u/fixture-secret-token' + (automatic ? '/one-click' : ''),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  const response = once(req, 'response');
  req.end(automatic ? 'List-Unsubscribe=One-Click' : '');
  const [res] = await response;
  let text = '';
  res.setEncoding('utf8');
  for await (const chunk of res) text += chunk;
  assert.equal(res.complete, true);
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['cache-control'], 'no-store');
  if (automatic) assert.equal(text, 'Service Unavailable');
  else assert.match(text, /Descadastro não confirmado/);
  assert.doesNotMatch(text, /fixture-secret-token/);
  return res.statusCode;
}

const [, status] = await Promise.all([receive(), postOnce()]);
const proof = JSON.stringify({ root, posts, status });
assert.equal(writeSync(1, proof), Buffer.byteLength(proof));
process.kill(process.pid, 'SIGKILL');
