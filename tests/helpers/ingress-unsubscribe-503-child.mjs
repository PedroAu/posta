// The writer and the HTTP clients die together. No runtime entry point.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, readdirSync, realpathSync, writeSync } from 'node:fs';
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
import { deriveUnsubscribeDeliveryId } from '../../server/intake/unsubscribe-delivery-id.mjs';
import { initializeSupervisor, registerNotice, supervisorAllows } from './ingress-consent-supervisor.mjs';
import { fixtureReference, resolveFixtureUnsubscribe, seedIngressMain } from './ingress-recovery-main-fixture.mjs';
import { privateIntakeFixture } from './private-intake-fixture.mjs';

assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.platform, 'linux');
assert.match(realpathSync(tmpdir()), /^\/tmp\/posta-503-[a-zA-Z0-9]+$/);
const scenario = process.argv[2];
const serializeRequests = scenario === 'evidence-serial-dispatch';
const overlapping = serializeRequests || scenario === 'evidence-busy';
const evidence = overlapping || ['evidence-manual', 'evidence-one-click', 'evidence-pair'].includes(scenario);
assert.ok(evidence || ['manual', 'one-click', 'unconfirmed', 'contended'].includes(scenario));
const modes = overlapping || scenario === 'evidence-pair' ? ['manual', 'one-click']
  : [scenario.endsWith('one-click') ? 'one-click' : 'manual'];
const token = evidence ? randomBytes(32).toString('hex') : 'fixture-secret-token';
const route = (mode) => '/u/' + token + (mode === 'one-click' ? '/one-click' : '');
const seed = privateIntakeFixture({ ordered: true });
const dir = dirname(seed.spoolPath);
const main = new DatabaseSync(join(dir, 'main.sqlite'));
const mainGenesis = seedIngressMain(main, seed);
main.close();
await seed.coordinator.close();
seed.external.close();
const root = initializeSupervisor({ dir, genesis: seed.genesis, mainGenesis });
const lock = createExperimentalCooperativeGlobalLock({ directory: dir });
let evidencePin, ledger;
let resolver = resolveFixtureUnsubscribe;
if (evidence) {
  ledger = await import('./ingress-503-evidence.mjs');
  await lock.withGlobalLock(async (capability) => {
    capability.assertHeld();
    const reference = fixtureReference();
    const { installationId, tenantId, consentSnapshot } = JSON.parse(reference);
    const deliveryId = deriveUnsubscribeDeliveryId({
      key: randomBytes(32),
      installationId,
      tenantId,
      token,
      consentEpochs: consentSnapshot,
    });
    const entry = { deliveryId, reference };
    ledger.prepareEvidence(root, token, entry);
    resolver = (candidate) => {
      assert.ok(candidate === token);
      return entry;
    };
    capability.assertHeld();
  });
}
const f = privateIntakeFixture(
  { ordered: true, resolveToken: resolver, withGlobalLock: lock.withGlobalLock },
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
let posts = 0, firstResponse, dispatchSecond;
const occurrences = [];
const secondArrived = Promise.withResolvers();
if (serializeRequests) {
  // Lab-only, one waiting request. The request stream stays with Node and
  // Express performs its own validation when the first exchange is complete.
  const [dispatch, extra] = server.listeners('request');
  assert.equal(extra, undefined);
  server.off('request', dispatch);
  server.on('request', (req, res) => {
    if (posts === 1) dispatch(req, res);
    else {
      assert.equal(dispatchSecond, undefined);
      dispatchSecond = () => dispatch(req, res);
    }
  });
}
// Fixture supervisor only. Persist refusal before allowing the HTTP listener
// to pass bytes to FD33, even if the coordinator cannot take the lock.
server.prependListener('request', (req, res) => {
  assert.ok(posts < modes.length && req.url === route(modes[posts]) && req.method === 'POST');
  posts++;
  if (evidence) {
    const mode = req.url.endsWith('/one-click') ? 'one-click' : 'manual';
    occurrences.push(ledger.reserveEvidenceNotice(root, mode, evidencePin));
  } else registerNotice(root);
  if (overlapping && posts === 1) firstResponse = res;
  if (overlapping && posts === 2) {
    assert.equal(firstResponse.headersSent, false);
    assert.ok(firstResponse.socket && req.socket !== firstResponse.socket);
    secondArrived.resolve();
  }
});
const socketPath = join(dir, 'receiver.sock');
server.listen(socketPath);
await once(server, 'listening');

async function receive(held, sequence, { beforeCapture, beforeFinish } = {}) {
  const stage = await readOperationalIngressStaging(coordinator);
  const { kind, body } = takeOperationalIngressStagedBody(coordinator, stage);
  assert.equal(kind, 'unsubscribe');
  assert.equal(supervisorAllows(root), false);
  const received = new TextDecoder('utf-8', { fatal: true }).decode(body);
  const submit = () => f.coordinator.submitUnsubscribe(received);
  if (evidence) {
    held.assertHeld();
    const occurrence = occurrences[sequence - 1];
    assert.equal(occurrence.seq, sequence);
    assert.equal(occurrence.mode, modes[sequence - 1]);
    await beforeCapture?.();
    held.assertHeld();
    evidencePin = ledger.captureEvidence(root, received, occurrence);
    assert.match(evidencePin, /^[a-f0-9]{64}$/);
    await assert.rejects(submit(), /em uso/);
    held.assertHeld();
  } else if (scenario === 'contended') {
    const other = createExperimentalCooperativeGlobalLock({ directory: dir });
    await other.withGlobalLock(async () => assert.rejects(submit(), /em uso/));
    await other.close();
  } else if (scenario === 'unconfirmed') {
    await assert.rejects(submit());
  } else {
    assert.deepEqual(await submit(), { status: 'persisted', clean: false, httpAcknowledgementPermitted: false });
  }
  await beforeFinish?.();
  await finishOperationalIngressStagingClosed(coordinator, stage);
}

async function postOnce(mode) {
  const automatic = mode === 'one-click';
  const req = request({
    socketPath,
    method: 'POST',
    agent: false,
    path: route(mode),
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
  assert.equal(text.includes(token), false);
  return res.statusCode;
}

async function postOverlapping(held) {
  let second;
  // Both clients arrive while FD33 still awaits the first result.
  // With serial dispatch, both notices exist before the first capture.
  const [, first] = await Promise.all([
    receive(held, 1, serializeRequests ? {
      beforeCapture: async () => {
        second = postOnce('one-click');
        await Promise.race([secondArrived.promise, second]);
        assert.equal(typeof dispatchSecond, 'function');
        assert.equal(evidencePin, undefined);
        assert.deepEqual(occurrences.map(({ seq, mode }) => ({ seq, mode })), [
          { seq: 1, mode: 'manual' },
          { seq: 2, mode: 'one-click' },
        ]);
        const notices = new DatabaseSync(join(dir, 'notice.sqlite'), { readOnly: true });
        try {
          assert.equal(notices.prepare('SELECT count(*) n FROM evidence_notice').get().n, 2);
          assert.equal(notices.prepare('SELECT count(*) n FROM evidence_capture').get().n, 0);
          assert.equal(supervisorAllows(root), false);
        } finally {
          notices.close();
        }
      },
    } : {
      beforeFinish: async () => {
        second = postOnce('one-click');
        assert.equal(await second, 503);
        assert.equal(firstResponse.headersSent, false);
      },
    }),
    postOnce('manual'),
  ]);
  if (!serializeRequests) return [first, await second];
  const staged = receive(held, 2);
  dispatchSecond();
  const [, next] = await Promise.all([staged, second]);
  return [first, next];
}

async function crash(held) {
  let statuses;
  if (overlapping) statuses = await postOverlapping(held);
  else {
    statuses = [];
    // FD32/33 serializes exchanges. Keep one competing lock across both clients.
    for (const [index, mode] of modes.entries()) {
      const [, status] = await Promise.all([receive(held, index + 1), postOnce(mode)]);
      statuses.push(status);
    }
  }
  const noticePin = occurrences.at(-1)?.signature;
  const proof = JSON.stringify({ root, posts, statuses, evidencePin, noticePin });
  if (evidence) {
    held.assertHeld();
    assert.equal(proof.includes(token), false);
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      const bytes = readFileSync(join(dir, file.name));
      assert.equal(bytes.includes(token), false);
      assert.equal(bytes.includes(Buffer.from(token, 'hex')), false);
      if (file.name.startsWith('notice.sqlite')) assert.equal(bytes.includes('person@example.invalid'), false);
    }
  }
  assert.equal(writeSync(1, proof), Buffer.byteLength(proof));
  process.kill(process.pid, 'SIGKILL');
}

// Keep a real competing flock across the POST, capture, refusal and SIGKILL.
if (evidence) await createExperimentalCooperativeGlobalLock({ directory: dir }).withGlobalLock(crash);
else await crash();
