// The writer and the HTTP clients die together. No runtime entry point.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, readFileSync, readdirSync, realpathSync, writeSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createExperimentalCooperativeGlobalLock } from '../../server/intake/cooperative-global-lock.mjs';
import {
  createOperationalIngressStagingFixture,
  finishOperationalIngressStagingClosed,
  observeClosedIngressVeto,
  readOperationalIngressStaging,
  takeOperationalIngressStagedBody,
} from '../../server/intake/operational-ingress-staging-channel.mjs';
import { createOperationalClosedIntakeServer } from '../../server/intake/receiver.mjs';
import { deriveUnsubscribeDeliveryId } from '../../server/intake/unsubscribe-delivery-id.mjs';
import { initializeSupervisor, registerFixtureIngressGap, registerNotice, supervisorAllows } from './ingress-consent-supervisor.mjs';
import { installIngressHttpWait } from './ingress-http-wait.mjs';
import { fixtureReference, resolveFixtureUnsubscribe, seedIngressMain } from './ingress-recovery-main-fixture.mjs';
import { privateIntakeFixture } from './private-intake-fixture.mjs';

assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.platform, 'linux');
assert.match(realpathSync(tmpdir()), /^\/tmp\/posta-503-[a-zA-Z0-9]+$/);
const scenario = process.argv[2];
const markerFault = scenario === 'evidence-marker-failure';
const overflow = scenario === 'evidence-overflow';
const disconnect = scenario === 'evidence-disconnect';
const queueFault = overflow || disconnect;
const serializeRequests = queueFault || scenario === 'evidence-serial-dispatch';
const overlapping = serializeRequests || scenario === 'evidence-busy';
const evidence = markerFault || overlapping || ['evidence-manual', 'evidence-one-click', 'evidence-pair'].includes(scenario);
assert.ok(evidence || ['manual', 'one-click', 'unconfirmed', 'contended'].includes(scenario));
const modes = overflow ? ['manual', 'one-click', 'one-click']
  : overlapping || markerFault || scenario === 'evidence-pair' ? ['manual', 'one-click']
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
let posts = 0, firstResponse, previousProof, gap, failedNotice;
const occurrences = [];
const secondArrived = Promise.withResolvers();
const gapObserved = Promise.withResolvers();
// Fixture supervisor only. Persist refusal before allowing the HTTP listener
// to pass bytes to FD33, even if the coordinator cannot take the lock.
function countPost(req) {
  assert.ok(posts < modes.length && req.url === route(modes[posts]) && req.method === 'POST');
  posts++;
}
function observe(req, res) {
  if (evidence) {
    const mode = req.url.endsWith('/one-click') ? 'one-click' : 'manual';
    if (markerFault && posts === 2) {
      assert.throws(() => ledger.reserveEvidenceNotice(root, mode, evidencePin), (error) => {
        assert.ok(error instanceof AggregateError);
        const [notice, marker] = error.errors;
        assert.equal(notice.code, 'ERR_SQLITE_ERROR');
        // SQLite READONLY (8) and CANTOPEN (14) may carry extended codes.
        assert.ok([8, 14].includes(notice.errcode & 0xff));
        assert.equal(marker.code, 'EACCES');
        assert.equal(marker.path, join(dir, 'unavailable'));
        failedNotice = { sequence: posts, mode, noticeError: notice.code, markerError: marker.code };
        return true;
      });
    } else occurrences.push(ledger.reserveEvidenceNotice(root, mode, evidencePin));
  } else registerNotice(root);
  if (overlapping && posts === 1) firstResponse = res;
  if (overlapping && posts === 2) {
    assert.equal(firstResponse.headersSent, false);
    assert.ok(firstResponse.socket && req.socket !== firstResponse.socket);
    secondArrived.resolve();
  }
}
// Leave the original receiver's dispatch intact for the busy-channel control.
let wait;
if (serializeRequests) {
  wait = installIngressHttpWait(server, {
    observe,
    onGap(reason) {
      registerFixtureIngressGap(root);
      gap = reason;
      gapObserved.resolve(reason);
    },
    maxBodyBytes: 64,
    waitMs: 3000,
  });
  server.prependListener('request', countPost);
} else {
  server.prependListener('request', (req, res) => {
    countPost(req);
    observe(req, res);
  });
}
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
  if (markerFault && sequence === 2) {
    held.assertHeld();
    assert.equal(failedNotice?.sequence, sequence);
    assert.equal(existsSync(join(dir, 'unavailable')), false);
    assert.deepEqual(observeClosedIngressVeto(coordinator), { send: false, persistenceConfirmed: false });
    // Use the receiver's ordinary closed result. The failed notice forbids
    // even an attempted spool admission from this stage.
  } else if (evidence) {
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

async function postOnce(mode, signal) {
  const automatic = mode === 'one-click';
  const body = automatic ? 'List-Unsubscribe=One-Click' : '';
  const req = request({
    socketPath,
    method: 'POST',
    agent: false,
    path: route(mode),
    signal,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(body),
    },
  });
  const response = once(req, 'response');
  req.end(body);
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
  assert.equal(wait.release(), true);
  const [, next] = await Promise.all([staged, second]);
  return [first, next];
}

async function postWithGap(held) {
  let replies;
  const [, first] = await Promise.all([
    receive(held, 1, {
      beforeFinish: async () => {
        previousProof = { evidencePin, noticePin: occurrences[0].signature };
        const abort = new AbortController();
        const second = postOnce('one-click', abort.signal);
        const disconnected = disconnect ? assert.rejects(second, { code: 'ABORT_ERR' }) : undefined;
        await secondArrived.promise;
        assert.equal(firstResponse.headersSent, false);
        assert.equal(occurrences.length, 2);
        if (disconnect) {
          abort.abort();
          await disconnected;
          replies = [null];
        } else {
          const third = postOnce('one-click');
          replies = await Promise.all([second, third]);
        }
        assert.equal(await gapObserved.promise, disconnect ? 'disconnect' : 'capacity');
        assert.equal(supervisorAllows(root), false);
        held.assertHeld();
      },
    }),
    postOnce('manual'),
  ]);
  assert.equal(wait.release(), false);
  return [first, ...replies];
}

async function crash(held) {
  let statuses;
  if (queueFault) statuses = await postWithGap(held);
  else if (overlapping) statuses = await postOverlapping(held);
  else {
    statuses = [];
    // FD32/33 serializes exchanges. Keep one competing lock across both clients.
    for (const [index, mode] of modes.entries()) {
      const failWrites = markerFault && index === 1;
      if (failWrites) chmodSync(dir, 0o500);
      try {
        const [, status] = await Promise.all([receive(held, index + 1), postOnce(mode)]);
        statuses.push(status);
      } finally {
        if (failWrites) chmodSync(dir, 0o700);
      }
    }
  }
  const noticePin = occurrences.at(-1)?.signature;
  const proof = JSON.stringify({ root, posts, statuses, evidencePin, noticePin, previousProof, gap, failedNotice });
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
