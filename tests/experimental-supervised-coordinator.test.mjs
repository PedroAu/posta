import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { runExperimentalSupervisedCoordinator } from '../server/intake/experimental-supervised-coordinator.mjs';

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
