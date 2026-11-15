import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { notifyExperimentalPeerWatchdog, runExperimentalSupervisedCoordinator } from '../server/intake/experimental-supervised-coordinator.mjs';

const fixture = new URL('./helpers/supervised-coordinator-child.mjs', import.meta.url);
test('a real synthetic coordinator process shuts down without admission or ACK', { timeout: 15000 }, async () => {
  const child = fork(fixture, [], { env: { PATH: process.env.PATH, NODE_ENV: 'test' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const messages = [];
  child.on('message', message => { messages.push(message); if (message.event === 'fixture-poll') child.kill('SIGTERM'); });
  try {
    const [code, signal] = await once(child, 'exit');
    assert.equal(signal, null, stderr); assert.equal(code, 0, stderr);
    assert.deepEqual(messages.find(message => message.event === 'fixture-stopped'), { event: 'fixture-stopped', stopped: true, admission: false, ack: false });
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});
test('runtime refuses production and already stopped signals before opening any resource', async () => {
  const old = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    await assert.rejects(runExperimentalSupervisedCoordinator({}, { signal: new AbortController().signal }), /unavailable/);
    process.env.NODE_ENV = 'test';
    const c = new AbortController(); c.abort();
    await assert.rejects(runExperimentalSupervisedCoordinator({}, { signal: c.signal }), /unavailable/);
  } finally { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; }
});

test('worker channel configuration refuses shared or missing descriptors before startup', async () => {
  const signal = new AbortController().signal;
  const options = { enableWorker: true, onFailure() {} };
  await assert.rejects(runExperimentalSupervisedCoordinator(options, { signal, peerFd: 3, workerFd: 3, workerOptions: {} }), /unavailable/);
  await assert.rejects(runExperimentalSupervisedCoordinator(options, { signal, workerFd: 4, workerOptions: {} }), /unavailable/);
  await assert.rejects(runExperimentalSupervisedCoordinator(options, { signal, peerFd: 3, workerFd: 4 }), /unavailable/);
  await assert.rejects(runExperimentalSupervisedCoordinator(options, { signal, peerFd: 3, workerFd: 4, workerOptions: {}, onWatchdog() {}, watchdogIntervalMs: 100 }), /unavailable/);
  await assert.rejects(runExperimentalSupervisedCoordinator(options, { signal, peerFd: 3, workerFd: 4, workerOptions: {}, onWatchdog() {}, watchdogIntervalMs: 100, watchdogMaxAgeMs: 50 }), /unavailable/);
});

test('watchdog notification requires both fresh authenticated peer proofs', () => {
  const old = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  try {
    let checked = 0, notified = 0;
    const root = { assertPeerFresh(now, maxAgeMs) { checked++; assert.equal(now, 1000); assert.equal(maxAgeMs, 500); } };
    notifyExperimentalPeerWatchdog(root, () => { notified++; }, 1000, 500);
    assert.equal(checked, 1); assert.equal(notified, 1);
    assert.throws(() => notifyExperimentalPeerWatchdog({ assertPeerFresh() { throw new Error('stale'); } }, () => { notified++; }, 1000, 500), /stale/);
    assert.equal(notified, 1);
    assert.throws(() => notifyExperimentalPeerWatchdog(root, async () => {}, 1000, 500), /unavailable/);
  } finally { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; }
});

test('a polling failure terminates the synthetic process without a success result', { timeout: 15000 }, async () => {
  const child = fork(fixture, [], { env: { PATH: process.env.PATH, NODE_ENV: 'test', FIXTURE_FAIL: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const messages = [];
  child.on('message', message => messages.push(message));
  try {
    const [code] = await once(child, 'exit');
    assert.notEqual(code, 0);
    assert.equal(messages.some(message => message.event === 'fixture-stopped'), false);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});

test('uncertain receiver close never produces a success result', { timeout: 15000 }, async () => {
  const child = fork(fixture, [], { env: { PATH: process.env.PATH, NODE_ENV: 'test', FIXTURE_CLOSE_UNCERTAIN: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const messages = [];
  child.on('message', message => { messages.push(message); if (message.event === 'fixture-poll') child.kill('SIGTERM'); });
  try {
    const [code] = await once(child, 'exit');
    assert.notEqual(code, 0);
    assert.equal(messages.some(message => message.event === 'fixture-stopped'), false);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});
test('a rejected asynchronous readiness notification fails closed without an unhandled rejection', { timeout: 15000 }, async () => {
  const child = fork(fixture, [], { env: { PATH: process.env.PATH, NODE_ENV: 'test', FIXTURE_REJECT_READY: '1' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  const messages = [];
  child.stderr.on('data', data => { stderr += data; });
  child.on('message', message => messages.push(message));
  try {
    const [code] = await once(child, 'exit');
    assert.notEqual(code, 0);
    assert.match(stderr, /supervised coordinator unavailable/);
    assert.doesNotMatch(stderr, /synthetic ready rejection/);
    assert.equal(messages.some(message => message.event === 'fixture-stopped'), false);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});
test('cancellation during startup starts receiver closure before startup completes', { timeout: 15000 }, async () => {
  const child = fork(fixture, [], { env: { PATH: process.env.PATH, NODE_ENV: 'test', FIXTURE_BLOCK_START: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const messages = [];
  child.on('message', message => { messages.push(message); if (message.event === 'fixture-start-waiting') child.kill('SIGTERM'); });
  try {
    const [code] = await once(child, 'exit');
    assert.notEqual(code, 0);
    assert.equal(messages.some(message => message.event === 'fixture-close-started'), true);
    assert.equal(messages.some(message => message.event === 'fixture-stopped'), false);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});

test('shutdown starts root drain even if one peer fails or remains pending', async () => {
  const { drainExperimentalCoordinator } = await import('../server/intake/experimental-supervised-coordinator.mjs');
  let release;
  let rootStarted = false;
  let peerStarted = false;
  let settled = false;
  const held = new Promise(resolve => { release = resolve; });
  const closing = drainExperimentalCoordinator({
    workerPeer: { close: async () => { throw new Error('synthetic close failure'); } },
    peer: { close: async () => { peerStarted = true; await held; } },
    root: { stop: async () => { rootStarted = true; return { stopped: true, uncertain: false, clean: false, admission: false, ack: false }; } },
  }).then(() => { settled = true; }, error => { settled = true; throw error; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rootStarted, true);
  assert.equal(peerStarted, true);
  assert.equal(settled, false);
  release();
  await assert.rejects(closing, /shutdown unavailable/);
});

test('process shutdown waits for an active receive and never calls it clean', { timeout: 15000 }, async () => {
  const child = fork(fixture, [], { env: { PATH: process.env.PATH, NODE_ENV: 'test', FIXTURE_HOLD_RECEIVE: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const messages = [];
  let releaseTimer, aliveBeforeRelease = false;
  child.on('message', message => {
    messages.push(message);
    if (message.event === 'fixture-poll') child.kill('SIGTERM');
    if (message.event === 'fixture-receive-close') {
      releaseTimer = setTimeout(() => {
        aliveBeforeRelease = child.exitCode === null && child.signalCode === null && child.connected;
        if (aliveBeforeRelease) child.send({ event: 'fixture-release-receive' });
      }, 150);
    }
  });
  try {
    const [code] = await once(child, 'exit');
    assert.notEqual(code, 0);
    assert.equal(messages.some(message => message.event === 'fixture-receive-close'), true);
    assert.equal(aliveBeforeRelease, true);
    assert.equal(messages.some(message => message.event === 'fixture-stopped'), false);
  } finally {
    clearTimeout(releaseTimer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('shutdown rejects uncertain or incomplete root drain results', async () => {
  const { drainExperimentalCoordinator } = await import('../server/intake/experimental-supervised-coordinator.mjs');
  const clear = { stopped: true, uncertain: false, clean: false, admission: false, ack: false };
  for (const result of [undefined, { ...clear, uncertain: true }, { ...clear, ack: true }, { ...clear, stopped: false }]) {
    await assert.rejects(drainExperimentalCoordinator({ root: { stop: async () => result } }), /shutdown unavailable/);
  }
  await drainExperimentalCoordinator({ root: { stop: async () => clear } });
});

test('operation failure and uncertain shutdown remain visible together', { timeout: 15000 }, async () => {
  const child = fork(fixture, [], { env: { PATH: process.env.PATH, NODE_ENV: 'test', FIXTURE_FAIL: '1', FIXTURE_CLOSE_UNCERTAIN: '1' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  try {
    const [code] = await once(child, 'exit');
    assert.notEqual(code, 0);
    assert.match(stderr, /AggregateError: supervised coordinator and shutdown unavailable/);
    assert.match(stderr, /supervised coordinator shutdown unavailable/);
    assert.match(stderr, /supervised coordinator unavailable/);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});
