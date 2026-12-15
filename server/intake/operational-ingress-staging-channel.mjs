// Dedicated closed staging only. The fixed FD must be created/distributed by
// the pinned supervisor variant; a socket by itself does not attest its peer.
// No public persistence, signature, fence or acknowledgement capability exists
// here. Completed bodies remain private to the coordinator composition.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fstatSync, readSync, writeSync } from 'node:fs';
import { capturePlainData } from '../plain-data.mjs';
import { parseStrictJson } from './strict-json.mjs';
import { SNS_HTTP_ENVELOPE_BYTES } from './sns-size-limits.mjs';

export const OPERATIONAL_INGRESS_FD = 32;
export const OPERATIONAL_INGRESS_PROTOCOL = 'POSTA_OPERATIONAL_INGRESS_V1';
export const OPERATIONAL_INGRESS_CHUNK_BYTES = 16384;
const FRAME_BYTES = 24576;
const FRAME_TIMEOUT_MS = 5000;
const STREAM_TIMEOUT_MS = 30000;
const MAX_REQUESTS = 65536;
const channels = new WeakMap();
const stages = new WeakMap();
const loaded = new Set();
const unavailable = () => new Error('operational ingress staging unavailable');
const delay = () => new Promise(resolve => setTimeout(resolve, 2));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
function exact(value, fields) {
  const result = capturePlainData(value, fields);
  if (Object.keys(result).length !== fields.length) throw unavailable();
  return result;
}
export function encodeOperationalIngressFrame(value) {
  const raw = Buffer.from(`${JSON.stringify(canonical(value))}\n`);
  if (!raw.length || raw.length > FRAME_BYTES) throw unavailable();
  return raw;
}
export function decodeOperationalIngressFrame(raw) {
  if (!Buffer.isBuffer(raw)) throw unavailable();
  const value = parseStrictJson(raw, { maxBytes: FRAME_BYTES, maxDepth: 3 });
  if (!encodeOperationalIngressFrame(value).equals(raw)) throw unavailable();
  return value;
}
function limit(kind) {
  if (kind === 'sns') return SNS_HTTP_ENVELOPE_BYTES;
  if (kind === 'unsubscribe') return 1024;
  throw unavailable();
}
function request(value, op, fields) {
  const captured = exact(value, ['protocol','op','requestId', ...fields]);
  if (captured.protocol !== OPERATIONAL_INGRESS_PROTOCOL || captured.op !== op ||
      typeof captured.requestId !== 'string' || !/^[a-f0-9]{32}$/.test(captured.requestId)) throw unavailable();
  return captured;
}
function assertChannel(channel, role) {
  const state = channels.get(channel);
  if (!state || state.closed || state.role !== role) throw unavailable();
  const info = fstatSync(state.fd, { bigint: true });
  if (!info.isSocket() || info.dev !== state.dev || info.ino !== state.ino) throw unavailable();
  return state;
}
function frame(state, op, requestId, fields = {}) {
  return { protocol: OPERATIONAL_INGRESS_PROTOCOL, op, requestId, ...fields };
}
function discard(state) {
  clearTimeout(state.timer);
  state.timer = null;
  state.body?.fill(0);
  state.body = null;
  if (state.stage) stages.delete(state.stage);
  state.stage = null;
}
export function closeOperationalIngressChannel(channel) {
  const state = channels.get(channel);
  if (!state) throw unavailable();
  if (!state.closed) {
    state.closed = true;
    discard(state);
    closeSync(state.fd);
  }
}
async function readFrame(channel, role, deadline, idle = false) {
  const pending = Buffer.alloc(FRAME_BYTES + 1);
  let used = 0;
  let until = idle ? Infinity : Math.min(deadline, performance.now() + FRAME_TIMEOUT_MS);
  try {
    for (;;) {
      const state = assertChannel(channel, role);
      if (performance.now() >= until) throw unavailable();
      try {
        const count = readSync(state.fd, pending, used, pending.length - used, null);
        if (count <= 0) throw unavailable();
        if (used === 0 && idle) {
          // Latch before parsing or replying, including a fragmented begin.
          state.observedIngress = true;
          until = performance.now() + FRAME_TIMEOUT_MS;
        }
        used += count;
        if (used > FRAME_BYTES) throw unavailable();
        const newline = pending.indexOf(10, 0);
        if (newline >= 0 && newline < used) {
          // Backpressure means no next frame may arrive before its response.
          if (newline !== used - 1) throw unavailable();
          return decodeOperationalIngressFrame(pending.subarray(0, used));
        }
      } catch (error) { if (!['EAGAIN','EWOULDBLOCK'].includes(error.code)) throw error; }
      await delay();
    }
  } finally { pending.fill(0); }
}
async function writeFrame(channel, role, value, deadline) {
  const raw = encodeOperationalIngressFrame(value);
  const until = Math.min(deadline, performance.now() + FRAME_TIMEOUT_MS);
  let offset = 0;
  try {
    while (offset < raw.length) {
      const state = assertChannel(channel, role);
      if (performance.now() >= until) throw unavailable();
      try {
        const count = writeSync(state.fd, raw, offset, raw.length - offset);
        if (count <= 0) throw unavailable();
        offset += count;
      } catch (error) { if (!['EAGAIN','EWOULDBLOCK'].includes(error.code)) throw error; }
      if (offset < raw.length) await delay();
    }
  } finally { raw.fill(0); }
}
function create(fd, role) {
  if (!['coordinator','receiver'].includes(role) || !Number.isSafeInteger(fd) || fd < 3) throw unavailable();
  const info = fstatSync(fd, { bigint: true });
  if (!info.isSocket()) throw unavailable();
  const channel = Object.freeze(Object.create(null));
  channels.set(channel, { fd, role, dev: info.dev, ino: info.ino, closed: false, busy: false,
    observedIngress: false, body: null, stage: null, timer: null, requestId: null, deadline: null, seen: new Set() });
  return channel;
}
function load(role) {
  if (loaded.has(role) || process.platform !== 'linux' || process.env.NODE_ENV !== 'production' ||
      process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.POSTA_INTAKE_ROLE !== role ||
      process.env.SYSTEMD_EXEC_PID !== String(process.pid) || !/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? '') ||
      process.argv.length !== 1 || process.getuid() <= 0 || process.getuid() !== process.geteuid() || process.getgid() !== process.getegid()) throw unavailable();
  const channel = create(OPERATIONAL_INGRESS_FD, role);
  loaded.add(role);
  return channel;
}
export const loadOperationalClosedIngressCoordinatorChannel = () => load('coordinator');
export const loadOperationalClosedIngressReceiverChannel = () => load('receiver');
// Explicitly isolated seam. Production entry cannot select descriptors/options.
export function createOperationalIngressStagingFixture(fd, role) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw unavailable();
  return create(fd, role);
}
export async function submitOperationalIngressStaging(channel, kind, body) {
  const state = assertChannel(channel, 'receiver');
  if (state.busy || !(body instanceof Uint8Array) || !body.byteLength || body.byteLength > limit(kind)) throw unavailable();
  state.busy = true;
  const bytes = Buffer.from(body);
  const requestId = randomBytes(16).toString('hex');
  const deadline = performance.now() + STREAM_TIMEOUT_MS;
  try {
    const continuation = async offset => {
      const reply = request(await readFrame(channel, 'receiver', deadline), 'continue', ['nextOffset']);
      if (reply.requestId !== requestId || reply.nextOffset !== offset) throw unavailable();
    };
    await writeFrame(channel, 'receiver', frame(state, 'begin', requestId, { kind, totalBytes: bytes.length, digest: sha(bytes) }), deadline);
    await continuation(0);
    for (let offset = 0; offset < bytes.length; offset += OPERATIONAL_INGRESS_CHUNK_BYTES) {
      const chunk = bytes.subarray(offset, offset + OPERATIONAL_INGRESS_CHUNK_BYTES);
      await writeFrame(channel, 'receiver', frame(state, 'chunk', requestId, { offset, data: chunk.toString('base64url') }), deadline);
      await continuation(offset + chunk.length);
    }
    await writeFrame(channel, 'receiver', frame(state, 'end', requestId), deadline);
    const reply = request(await readFrame(channel, 'receiver', deadline), 'result', ['staged','httpStatus','ack','deletePermitted','send']);
    if (reply.requestId !== requestId || reply.staged !== true || reply.httpStatus !== 503 || reply.ack !== false || reply.deletePermitted !== false || reply.send !== false) throw unavailable();
    return Object.freeze({ staged: true, httpStatus: 503, ack: false, deletePermitted: false, send: false });
  } catch {
    closeOperationalIngressChannel(channel);
    throw unavailable();
  } finally { bytes.fill(0); state.busy = false; }
}
// Negative evidence only. Null means this channel has observed no bytes yet.
// Never infer permission from null: earlier processes, pending receiver input
// and durable barriers require separate checks under the installation fence.
// A 503 or discarded stage cannot prove reconciliation. No reset in this profile.
export function observeClosedIngressVeto(channel) {
  const state = assertChannel(channel, 'coordinator');
  return state.observedIngress ? Object.freeze({ send: false, persistenceConfirmed: false }) : null;
}
export async function readOperationalIngressStaging(channel) {
  const state = assertChannel(channel, 'coordinator');
  if (state.busy || state.stage) throw unavailable();
  state.busy = true;
  try {
    const begin = request(await readFrame(channel, 'coordinator', Infinity, true), 'begin', ['kind','totalBytes','digest']);
    if (!Number.isSafeInteger(begin.totalBytes) || begin.totalBytes < 1 || begin.totalBytes > limit(begin.kind) ||
        typeof begin.digest !== 'string' || !/^[a-f0-9]{64}$/.test(begin.digest) || state.seen.has(begin.requestId) || state.seen.size >= MAX_REQUESTS) throw unavailable();
    state.seen.add(begin.requestId);
    const deadline = performance.now() + STREAM_TIMEOUT_MS;
    state.deadline = deadline;
    state.requestId = begin.requestId;
    state.body = Buffer.alloc(begin.totalBytes);
    state.timer = setTimeout(() => {
      try { closeOperationalIngressChannel(channel); } catch { /* Already failed closed. */ }
    }, STREAM_TIMEOUT_MS);
    state.timer.unref();
    await writeFrame(channel, 'coordinator', frame(state, 'continue', begin.requestId, { nextOffset: 0 }), deadline);
    let offset = 0;
    while (offset < begin.totalBytes) {
      const part = request(await readFrame(channel, 'coordinator', deadline), 'chunk', ['offset','data']);
      if (part.requestId !== begin.requestId || part.offset !== offset || typeof part.data !== 'string' ||
          !/^[A-Za-z0-9_-]+$/.test(part.data) || part.data.length > Math.ceil(OPERATIONAL_INGRESS_CHUNK_BYTES * 4 / 3)) throw unavailable();
      const bytes = Buffer.from(part.data, 'base64url');
      try {
        if (!bytes.length || bytes.length > OPERATIONAL_INGRESS_CHUNK_BYTES || offset + bytes.length > begin.totalBytes || bytes.toString('base64url') !== part.data) throw unavailable();
        bytes.copy(state.body, offset); offset += bytes.length;
      } finally { bytes.fill(0); }
      await writeFrame(channel, 'coordinator', frame(state, 'continue', begin.requestId, { nextOffset: offset }), deadline);
    }
    const end = request(await readFrame(channel, 'coordinator', deadline), 'end', []);
    if (end.requestId !== begin.requestId || sha(state.body) !== begin.digest || performance.now() >= deadline) throw unavailable();
    const stage = Object.freeze(Object.create(null));
    state.stage = stage;
    stages.set(stage, { channel, kind: begin.kind, taken: false });
    return stage;
  } catch {
    closeOperationalIngressChannel(channel);
    throw unavailable();
  }
}
// Private composition handoff: it proves only complete bytes from this stream.
// It is not token/SNS validation, persistence, authority or a business fence.
export function takeOperationalIngressStagedBody(channel, stage) {
  const state = assertChannel(channel, 'coordinator');
  const record = stages.get(stage);
  if (!record || record.channel !== channel || state.stage !== stage || record.taken || performance.now() >= state.deadline) throw unavailable();
  record.taken = true;
  return Object.freeze({ kind: record.kind, body: state.body });
}
export async function finishOperationalIngressStagingClosed(channel, stage) {
  const state = assertChannel(channel, 'coordinator');
  const record = stages.get(stage);
  if (!record || record.channel !== channel || state.stage !== stage || !record.taken) throw unavailable();
  try {
    await writeFrame(channel, 'coordinator', frame(state, 'result', state.requestId,
      { staged: true, httpStatus: 503, ack: false, deletePermitted: false, send: false }), state.deadline);
  } catch {
    closeOperationalIngressChannel(channel);
    throw unavailable();
  } finally { discard(state); state.busy = false; }
}
