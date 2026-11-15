// Separate-process session read, synthetic only. The caller must authenticate
// the already connected Unix peer and hold the real owner boundary. This file
// grants no production admission and never retries a lost response.
import { Socket } from 'node:net';
import { parseStrictJson } from './strict-json.mjs';

const unavailable = () => new Error('session channel unavailable');
const allowed = () => process.env.NODE_ENV === 'test' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const validToken = token => typeof token === 'string' && (token === '' || /^[a-f0-9]{64}$/.test(token));
const clients = new WeakSet();

function channel(fd, timeoutMs, onFrame, onClose) {
  if (!allowed() || !Number.isSafeInteger(fd) || fd < 3 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw unavailable();
  const socket = new Socket({ fd, readable: true, writable: true });
  if (socket.remoteFamily || socket.localFamily) { socket.destroy(); throw unavailable(); }
  let header = Buffer.alloc(4), headerUsed = 0, body, used = 0, timer, closed = false;
  function close() { if (!closed) { closed = true; clearTimeout(timer); socket.destroy(); onClose(); } }
  // A request's deadline is absolute: partial frames never extend it.
  function deadline() { if (timer === undefined) timer = setTimeout(close, timeoutMs); }
  function idle() { clearTimeout(timer); timer = undefined; }
  socket.once('error', close); socket.once('end', close); socket.once('close', close);
  socket.on('data', chunk => {
    if (closed) return;
    try {
      if (!allowed()) throw unavailable();
      if (!headerUsed) deadline();
      const copied = chunk.copy(header, headerUsed, 0, Math.min(4 - headerUsed, chunk.length));
      headerUsed += copied;
      if (headerUsed < 4) return;
      if (!body) { const length = header.readUInt32BE(); if (!length || length > 8192) throw unavailable(); body = Buffer.alloc(length); }
      if (chunk.length - copied > body.length - used) throw unavailable();
      used += chunk.copy(body, used, copied);
      if (used === body.length) {
        const value = parseStrictJson(body, { maxBytes: 8192 });
        header = Buffer.alloc(4); headerUsed = 0; body = undefined; used = 0;
        idle(); onFrame(value);
      }
    } catch { close(); }
  });
  return { close, deadline, idle, get closed() { return closed; }, write(value) {
    if (closed || !allowed()) throw unavailable();
    const bytes = Buffer.from(JSON.stringify(value));
    if (!bytes.length || bytes.length > 8192) throw unavailable();
    const prefix = Buffer.alloc(4); prefix.writeUInt32BE(bytes.length);
    socket.write(Buffer.concat([prefix, bytes]), error => { if (error) close(); });
  } };
}

const validUser = user => user === null || (exact(user, ['id', 'name', 'email', 'tenant', 'demo', 'workspace']) &&
  ['id', 'name', 'email', 'tenant', 'workspace'].every(key => typeof user[key] === 'string' && Buffer.byteLength(user[key]) <= 1024) && typeof user.demo === 'boolean');

export function createExperimentalSessionPeerClient(fd, timeoutMs = 10000) {
  if (!allowed()) throw unavailable();
  let pending, sequence = 0, finish;
  const closed = new Promise(resolve => { finish = resolve; });
  const wire = channel(fd, timeoutMs, reply => {
    if (!pending || !exact(reply, ['v', 'id', 'status', 'user']) || reply.v !== 1 || reply.id !== sequence ||
        !['ok', 'unavailable'].includes(reply.status) || !validUser(reply.user) || (reply.status !== 'ok' && reply.user !== null)) throw unavailable();
    const { resolve, reject } = pending; pending = undefined;
    if (reply.status !== 'ok') { reject(unavailable()); wire.close(); }
    else resolve(reply.user);
  }, () => { pending?.reject(unavailable()); pending = undefined; finish(); });
  const client = Object.freeze({
    resolveSession(token) {
      if (!allowed() || wire.closed || pending || !validToken(token) || sequence >= Number.MAX_SAFE_INTEGER) return Promise.reject(unavailable());
      const id = ++sequence;
      return new Promise((resolve, reject) => { pending = { resolve, reject }; try { wire.deadline(); wire.write({ v: 1, id, op: 'resolveSession', token }); } catch { wire.close(); } });
    }, closed, close: wire.close,
  });
  clients.add(client);
  return client;
}

export function assertExperimentalSessionPeerClient(client) {
  if (!allowed() || !clients.has(client)) throw unavailable();
}

export function serveExperimentalSessionPeer(fd, resolveSession, assertAdmission, timeoutMs = 10000) {
  if (!allowed() || typeof resolveSession !== 'function' || typeof assertAdmission !== 'function') throw unavailable();
  let pending, sequence = 0, finish;
  const closed = new Promise(resolve => { finish = resolve; });
  const wire = channel(fd, timeoutMs, request => {
    if (pending || !exact(request, ['v', 'id', 'op', 'token']) || request.v !== 1 || request.id !== sequence + 1 ||
        !Number.isSafeInteger(request.id) || request.op !== 'resolveSession' || !validToken(request.token)) throw unavailable();
    sequence = request.id; wire.deadline();
    pending = Promise.resolve().then(() => {
      if (wire.closed || !allowed() || assertAdmission() !== undefined) throw unavailable();
      const user = resolveSession(request.token);
      if (!validUser(user) || !allowed() || assertAdmission() !== undefined) throw unavailable();
      if (!wire.closed) wire.write({ v: 1, id: sequence, status: 'ok', user });
    }).catch(() => { if (!wire.closed) { try { wire.write({ v: 1, id: sequence, status: 'unavailable', user: null }); } catch {} finally { wire.close(); } } })
      .finally(() => { pending = undefined; wire.idle(); });
  }, finish);
  const drained = closed.then(() => pending);
  return Object.freeze({ closed, drained, close() { wire.close(); return drained; } });
}
