// A supervisor must provision and authenticate the private nonblocking pair.
// Neither a configuration hash nor a challenge authenticates an arbitrary peer.
import {createHash, randomBytes} from 'node:crypto';
import {closeSync, constants, fstatSync, readFileSync, readSync, writeSync} from 'node:fs';
import {capturePlainData} from '../plain-data.mjs';
import {captureOwnerSesConfig, captureOwnerSesJob, captureOwnerSesAttemptId} from './owner-ses-contract.mjs';
import {parseStrictJson} from './strict-json.mjs';

const fd = 34;
// V1 peers can exit immediately after a receipt, invalidating the generation.
const protocol = 'POSTA_OWNER_SES_CHANNEL_V2';
const small = 1024, maximum = 5 * 1024 * 1024 + small;
const channels = new WeakMap();
let loaded = false;
const unavailable = () => new Error('owner SES channel unavailable');
const nonce = () => randomBytes(32).toString('hex');
const validNonce = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const validId = value => typeof value === 'string' && /^[\x21-\x7e]{1,200}$/.test(value);
const retryable = error => error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK';
const pause = () => new Promise(resolve => setTimeout(resolve, 2));

function exact(value, fields) {
  const data = capturePlainData(value, fields);
  if (Object.keys(data).length !== fields.length) throw unavailable();
  return data;
}
function canonical(value) {
  if (!value || typeof value !== 'object') return value;
  const data = capturePlainData(value);
  return Object.fromEntries(Object.keys(data).sort().map(key => [key, canonical(data[key])]));
}
function digest(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}
function encode(value, limit) {
  const bytes = Buffer.from(JSON.stringify(canonical(value)) + '\n');
  if (bytes.length > limit) { bytes.fill(0); throw unavailable(); }
  return bytes;
}
function decode(bytes, limit) {
  const value = parseStrictJson(bytes, {maxBytes:limit, maxDepth:3});
  const encoded = encode(value, limit);
  try {
    if (!bytes.equals(encoded)) throw unavailable();
    return value;
  } finally { encoded.fill(0); }
}

function processIdentity(role) {
  const env = process.env;
  if (process.platform !== 'linux' || env.NODE_ENV !== 'production' ||
      env.POSTA_TEST_SLICE !== undefined || env.AWS_LAMBDA_FUNCTION_NAME !== undefined ||
      env.POSTA_INTAKE_ROLE !== role || env.SYSTEMD_EXEC_PID !== String(process.pid) ||
      !/^[a-f0-9]{32}$/.test(env.INVOCATION_ID ?? '') || process.argv.length !== 1 ||
      process.getuid() <= 0 || process.getuid() !== process.geteuid() ||
      process.getgid() <= 0 || process.getgid() !== process.getegid()) throw unavailable();
  return [process.pid, env.INVOCATION_ID, process.getuid(), process.getgid()].join('/');
}
function socket(role) {
  const identity = processIdentity(role);
  const pin = fstatSync(fd, {bigint:true});
  let closed = false;
  function matches() {
    const info = fstatSync(fd, {bigint:true});
    return info.isSocket() && info.dev === pin.dev && info.ino === pin.ino;
  }
  function check() {
    if (closed || identity !== processIdentity(role) || !matches()) throw unavailable();
    const flags = /^flags:\s+([0-7]+)$/m.exec(readFileSync('/proc/self/fdinfo/34', 'ascii'));
    if (!flags || !(parseInt(flags[1], 8) & constants.O_NONBLOCK)) throw unavailable();
  }
  check();
  return {
    check,
    close() {
      if (closed) return;
      closed = true;
      if (matches()) closeSync(fd);
    },
    async write(value, limit) {
      const bytes = encode(value, limit);
      const until = performance.now() + 5000;
      try {
        let offset = 0;
        while (offset < bytes.length) {
          check();
          if (performance.now() >= until) throw unavailable();
          try {
            const count = writeSync(fd, bytes, offset, bytes.length - offset, null);
            if (count <= 0) throw unavailable();
            offset += count;
          } catch (error) {
            if (!retryable(error)) throw error;
            await pause();
          }
        }
      } finally { bytes.fill(0); }
    },
    async read(limit, timeout) {
      const bytes = Buffer.alloc(limit + 1);
      let used = 0, until = performance.now() + timeout;
      try {
        while (performance.now() < until) {
          check();
          try {
            const count = readSync(fd, bytes, used, bytes.length - used, null);
            if (count <= 0 || used + count > limit) throw unavailable();
            if (!used && timeout === Infinity) until = performance.now() + 5000;
            const chunk = bytes.subarray(used, used + count);
            used += count;
            const newline = chunk.indexOf(10);
            if (newline !== -1) {
              if (newline !== count - 1) throw unavailable();
              return decode(bytes.subarray(0, used), limit);
            }
          } catch (error) {
            if (!retryable(error)) throw error;
            await pause();
          }
        }
        throw unavailable();
      } finally { bytes.fill(0); }
    },
  };
}

function install(role, config, transport) {
  const channel = Object.freeze({});
  channels.set(channel, {role, config, configHash:digest(config), transport, used:false, pinned:false, closed:false});
  return channel;
}
function load(role, input) {
  if (loaded) throw unavailable();
  try {
    const config = captureOwnerSesConfig(input);
    const channel = install(role, config, socket(role));
    loaded = true;
    return channel;
  } catch { throw unavailable(); }
}
export const loadOwnerSesCoordinatorChannel = config => load('coordinator', config);
export const loadOwnerSesServiceChannel = config => load('owner-ses', config);
export function closeOwnerSesChannel(channel) {
  const state = channels.get(channel);
  if (!state) throw unavailable();
  if (state.closed) return;
  state.closed = true;
  try { state.transport.close(); } catch { throw unavailable(); }
}
function check(state) {
  if (state.closed) throw unavailable();
  state.transport.check();
}
function available(channel, role) {
  const state = channels.get(channel);
  if (!state || state.role !== role || state.closed || state.used) throw unavailable();
  return state;
}
function assertChannel(channel, config, role) {
  const state = available(channel, role);
  try {
    check(state);
    if (digest(captureOwnerSesConfig(config)) !== state.configHash) throw unavailable();
    return channel;
  } catch { throw unavailable(); }
}

export const assertOwnerSesCoordinatorChannel = (channel, config) => assertChannel(channel, config, 'coordinator');
export const assertOwnerSesServiceChannel = (channel, config) => assertChannel(channel, config, 'owner-ses');

// The same channel remains pinned after handing off its single request.
export function assertOwnerSesServiceHandoff(channel, config) {
  const state = channels.get(channel);
  if (state?.role !== 'owner-ses' || !state.used || !state.pinned ||
      digest(captureOwnerSesConfig(config)) !== state.configHash) throw unavailable();
  check(state);
  return true;
}

// Burn the capability before the first asynchronous step, including on failure.
// The service challenge binds even an identical job to this particular pair.
export async function requestOwnerSesDelivery(channel, job, attemptId, beforeHandoff) {
  const state = available(channel, 'coordinator');
  state.used = true;
  try {
    check(state);
    const captured = captureOwnerSesJob(job, state.config);
    const attempt = captureOwnerSesAttemptId(attemptId);
    const hello = exact(await state.transport.read(small, 5000), ['protocol','configHash','challenge']);
    check(state);
    if (hello.protocol !== protocol || hello.configHash !== state.configHash || !validNonce(hello.challenge)) throw unavailable();
    const request = {...hello, requestId:nonce(), attemptId:attempt, job:captured};
    const requestHash = digest(request);
    let allowed;
    try { allowed = beforeHandoff?.(); }
    catch { /* Treat an exception as a refusal without sending its details. */ }
    if (allowed instanceof Promise) allowed.catch(() => {});
    check(state);
    state.pinned = true;
    if (allowed !== true) {
      await state.transport.write({...hello, refused:true}, small);
      throw unavailable();
    }
    await state.transport.write({...request,requestHash}, maximum);
    const reply = exact(await state.transport.read(small, 15000), ['protocol','requestHash','providerId']);
    check(state);
    if (reply.protocol !== protocol || reply.requestHash !== requestHash || !validId(reply.providerId)) throw unavailable();
    return reply.providerId;
  } catch { throw unavailable(); }
  finally { if (!state.pinned) closeOwnerSesChannel(channel); }
}

export async function runOwnerSesServiceLoop(channel, send) {
  const state = available(channel, 'owner-ses');
  state.used = true;
  try {
    check(state);
    if (typeof send !== 'function') throw unavailable();
    const hello = Object.freeze({protocol, configHash:state.configHash, challenge:nonce()});
    await state.transport.write(hello, small);
    const frame = await state.transport.read(maximum, Infinity);
    if (frame?.refused === true) {
      const refusal = exact(frame, ['protocol','configHash','challenge','refused']);
      if (Object.keys(hello).some(key => refusal[key] !== hello[key])) throw unavailable();
      check(state);
      state.pinned = true;
      throw unavailable();
    }
    const {requestHash, ...request} = exact(frame,
      ['protocol','configHash','challenge','requestId','attemptId','job','requestHash']);
    if (Object.keys(hello).some(key => request[key] !== hello[key]) || !validNonce(request.requestId)) throw unavailable();
    const attempt = captureOwnerSesAttemptId(request.attemptId);
    const job = captureOwnerSesJob(request.job, state.config);
    if (requestHash !== digest(request)) throw unavailable();
    check(state);
    state.pinned = true;
    let providerId = null;
    try {
      const result = await send(job, attempt);
      if (validId(result)) providerId = result;
    } catch { /* Only a correlated uncertainty may cross the channel. */ }
    check(state);
    await state.transport.write({protocol, requestHash, providerId}, small);
    if (!providerId) throw unavailable();
  } catch { throw unavailable(); }
  finally { if (!state.pinned) closeOwnerSesChannel(channel); }
}

// After a correlated refusal or handoff, keep both spent endpoints pinned
// until the supervisor stops the generation. The coordinator still owns the journal.
// This wait owns no SDK clients and never reads another request.
export async function waitForOwnerSesShutdown(channel, signal) {
  const state = channels.get(channel);
  if (!state || state.role !== 'owner-ses') throw unavailable();
  if (!state.pinned || signal.aborted) return;
  check(state);
  await new Promise((resolve,reject) => {
    function stop() {
      clearInterval(timer);
      signal.removeEventListener('abort',stop);
      resolve();
    }
    const timer = setInterval(() => {
      try { check(state); }
      catch { reject(unavailable()); stop(); }
    },1000);
    signal.addEventListener('abort',stop,{once:true});
  });
}

export function createOwnerSesChannelFixture(input) {
  if (process.env.NODE_ENV !== 'test' || process.env.POSTA_TEST_SLICE !== '1' ||
      process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined) throw unavailable();
  const {role,config,read,write,close} = exact(input, ['role','config','read','write','close']);
  if (!['coordinator','owner-ses'].includes(role) || [read,write,close].some(fn => typeof fn !== 'function')) throw unavailable();
  function transfer(value, limit) {
    const bytes = encode(value, limit);
    try { return decode(bytes, limit); } finally { bytes.fill(0); }
  }
  return install(role, captureOwnerSesConfig(config), {
    check() {}, close,
    async read(limit, timeout) { return transfer(await read(limit, timeout), limit); },
    async write(value, limit) { await write(transfer(value, limit), limit); },
  });
}
