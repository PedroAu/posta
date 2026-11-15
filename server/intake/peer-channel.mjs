// The Linux service launcher authenticates the connected Unix socket before
// exec. This transport never dials a path, reconnects or retries a request.
import { Socket } from "node:net";
import { parseStrictJson } from "./strict-json.mjs";
import { SNS_HTTP_ENVELOPE_BYTES } from "./sns-size-limits.mjs";
import { InvalidSnsMessageError } from "../ses-events.mjs";

const served = new WeakMap();
const requestLimit = SNS_HTTP_ENVELOPE_BYTES + 1024;
const unavailable = () => new Error("intake channel unavailable");
const exact = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const validToken = token => typeof token === "string" && token.length > 0 && Buffer.byteLength(token) <= 1024;

function channel(fd, limit, timeoutMs, canRead, onFrame, onClose) {
  if (!Number.isSafeInteger(fd) || fd < 3 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw unavailable();
  const socket = new Socket({ fd, readable: true, writable: true });
  if (socket.remoteFamily || socket.localFamily) { socket.destroy(); throw unavailable(); }
  const header = Buffer.alloc(4);
  let headerUsed = 0, body, used = 0, timer, closed = false;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    socket.destroy();
    onClose();
  }
  function deadline() { if (!timer) timer = setTimeout(close, timeoutMs); }
  function idle() { clearTimeout(timer); timer = undefined; }
  socket.once("error", close);
  socket.once("end", close);
  socket.once("close", close);
  socket.on("data", chunk => {
    if (closed) return;
    try {
      if (!canRead()) throw unavailable();
      if (!headerUsed) deadline();
      const copied = chunk.copy(header, headerUsed, 0, Math.min(4 - headerUsed, chunk.length));
      headerUsed += copied;
      if (headerUsed < 4) return;
      if (!body) {
        const length = header.readUInt32BE();
        if (!length || length > limit) throw unavailable();
        body = Buffer.alloc(length);
      }
      // One request in flight. Additional bytes cannot belong to this frame.
      if (chunk.length - copied > body.length - used) throw unavailable();
      used += chunk.copy(body, used, copied);
      if (used === body.length) {
        const value = parseStrictJson(body, { maxBytes: limit });
        headerUsed = 0; used = 0; body = undefined;
        idle();
        onFrame(value);
      }
    } catch { close(); }
  });
  return {
    close, deadline, idle, get closed() { return closed; }, get partial() { return headerUsed > 0; },
    write(value, max, afterWrite) {
      if (closed) throw unavailable();
      const bytes = Buffer.from(JSON.stringify(value));
      if (!bytes.length || bytes.length > max) throw unavailable();
      const size = Buffer.alloc(4);
      size.writeUInt32BE(bytes.length);
      socket.write(Buffer.concat([size, bytes]), error => { if (error) close(); else afterWrite?.(); });
    },
  };
}

export function createIntakePeerClient(fd, timeoutMs) {
  let pending, sequence = 0, notifyClosed;
  const closed = new Promise(resolve => { notifyClosed = resolve; });
  const wire = channel(fd, 256, timeoutMs, () => Boolean(pending), reply => {
    if (!pending || !exact(reply, ["v","id","status"]) || reply.v !== 1 || reply.id !== sequence) throw unavailable();
    const { resolve, reject, op } = pending;
    if (reply.status === "invalid-sns" && op !== "sns") throw unavailable();
    if (reply.status === "rejected" && op !== "unsubscribe") throw unavailable();
    if (reply.status === "ready" && op !== "ready") throw unavailable();
    if (op === "ready" && !["ready", "unavailable"].includes(reply.status)) throw unavailable();
    if (!["persisted", "duplicate", "unavailable", "invalid-sns", "rejected", "ready"].includes(reply.status)) throw unavailable();
    pending = undefined;
    if (reply.status === "unavailable") { reject(unavailable()); wire.close(); }
    else if (reply.status === "invalid-sns") reject(new InvalidSnsMessageError("invalid SNS envelope"));
    else if (reply.status === "rejected") reject(unavailable());
    else resolve(Object.freeze({ status: reply.status, clean: false, httpAcknowledgementPermitted: false }));
  }, () => { pending?.reject(unavailable()); pending = undefined; notifyClosed(); });
  async function submit(op, data) {
    if (wire.closed || pending || sequence >= Number.MAX_SAFE_INTEGER) throw unavailable();
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending = { resolve, reject, op };
      try { wire.deadline(); wire.write({ v: 1, id, op, data }, requestLimit); }
      catch { wire.close(); }
    });
  }
  return Object.freeze({
    submitUnsubscribe: token => validToken(token) ? submit("unsubscribe", token) : Promise.reject(unavailable()),
    submitSns: envelope => submit("sns", envelope),
    ready: () => submit("ready", {}),
    closed,
    close: wire.close,
  });
}

export function serveIntakePeer(fd, coordinator, timeoutMs, assertAdmission = () => {}, waitReady = () => {}, schedule) {
  if (typeof coordinator?.submitUnsubscribe !== "function" || typeof coordinator?.submitSns !== "function" || typeof assertAdmission !== "function" || typeof waitReady !== "function" || (schedule !== undefined && typeof schedule !== "function")) throw unavailable();
  async function submit(action, op, data) {
    if (!schedule) return action();
    let accepting = true, calls = 0, completed = false, expected, work;
    try {
      const result = await schedule(() => {
        if (!accepting || ++calls !== 1) throw unavailable();
        work = Promise.resolve().then(action).then(value => { expected = value; completed = true; return value; });
        void work.catch(() => {});
        return work;
      }, op, data);
      if (calls !== 1 || !completed || result !== expected) throw unavailable();
      return result;
    } finally {
      accepting = false;
      if (work) await work.catch(() => {});
    }
  }
  let pending, sequence = 0, finish, closingAfterReply = false, lastReadyAt = 0;
  const closed = new Promise(resolve => { finish = resolve; });
  const wire = channel(fd, requestLimit, timeoutMs, () => !pending && !closingAfterReply, value => {
    if (pending || !exact(value, ["v","id","op","data"]) || value.v !== 1 ||
        !Number.isSafeInteger(value.id) || value.id !== sequence + 1) throw unavailable();
    if (value.op === "unsubscribe" ? !validToken(value.data) : value.op === "ready" ? !exact(value.data, []) : value.op !== "sns" ||
        !value.data || typeof value.data !== "object" || Array.isArray(value.data)) throw unavailable();
    sequence = value.id;
    wire.deadline();
    pending = Promise.resolve().then(async () => {
      if (wire.closed) return;
      let status;
      try {
        if (value.op === "ready") await waitReady();
        if (wire.closed) return;
        if (assertAdmission() !== undefined) throw unavailable();
        if (value.op === "ready") { status = "ready"; lastReadyAt = Date.now(); }
        else {
          const receipt = await submit(() => {
            if (wire.closed || assertAdmission() !== undefined) throw unavailable();
            return value.op === "unsubscribe" ? coordinator.submitUnsubscribe(value.data) : coordinator.submitSns(value.data);
          }, value.op, value.data);
          if (!["persisted", "duplicate"].includes(receipt?.status) || receipt.clean !== false || receipt.httpAcknowledgementPermitted !== false) throw unavailable();
          status = receipt.status;
        }
      } catch (error) {
        let safelyRejected = false;
        try { safelyRejected = value.op === 'unsubscribe' && coordinator.consumePeerTokenMiss?.(error) === true; } catch { /* Close on uncertain classification. */ }
        status = safelyRejected ? 'rejected' : value.op === "sns" && error instanceof InvalidSnsMessageError ? "invalid-sns" : "unavailable";
      }
      if (!wire.closed) {
        closingAfterReply = status === "unavailable";
        wire.write({ v: 1, id: sequence, status }, 256, closingAfterReply ? wire.close : undefined);
      }
    }).catch(() => wire.close()).finally(() => { pending = undefined; wire.idle(); });
  }, () => { finish(); });
  // A disconnect can occur after commit. Retain ownership until persistence
  // settles, even though no response can now be delivered.
  const drained = closed.then(() => pending);
  const session = Object.freeze({ closed, drained, close() { wire.close(); return drained; } });
  served.set(session, { coordinator, guards: Object.freeze({
    busy() { return wire.partial || Boolean(pending) || closingAfterReply; },
    assertConnected() { if (wire.closed || closingAfterReply) throw unavailable(); },
    assertReady() { if (wire.closed || wire.partial || pending || closingAfterReply) throw unavailable(); },
    assertFresh(now, maxAgeMs) {
      if (!Number.isSafeInteger(now) || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1 ||
          wire.closed || wire.partial || pending || closingAfterReply || !lastReadyAt ||
          lastReadyAt > now || now - lastReadyAt > maxAgeMs) throw unavailable();
    },
  }) });
  return session;
}

// Used inside the trusted spool composition. An unrelated live socket cannot
// vouch for the receiver serving this spool.
export function bindIntakePeerGuards(session, ownedCoordinators) {
  const entry = served.get(session);
  if (!entry || !ownedCoordinators.has(entry.coordinator)) throw unavailable();
  return entry.guards;
}

// Separate worker role, synthetic only. The caller must authenticate the Unix
// peer before passing its descriptor. No payload, callbacks or provider
// credentials cross this channel; the coordinator runs its V2 job checks.
const workerId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const workerUnavailable = () => new Error('worker send outcome unknown');
const workerClients = new WeakSet();
const workerClientStates = new WeakMap();
const workerPeers = new WeakMap();

export function createExperimentalWorkerSendClient(fd, timeoutMs) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw workerUnavailable();
  let pending, sequence = 0, finish;
  const closed = new Promise(resolve => { finish = resolve; });
  const wire = channel(fd, 256, timeoutMs, () => Boolean(pending), reply => {
    if (!pending || !exact(reply, ['v', 'id', 'status']) || reply.v !== 1 || reply.id !== sequence ||
        (pending.op === 'health' ? reply.status !== 'healthy' : !['accepted', 'uncertain', 'unknown'].includes(reply.status))) throw workerUnavailable();
    const { resolve, reject, op } = pending;
    pending = undefined;
    if (reply.status === 'unknown') { reject(workerUnavailable()); wire.close(); }
    else {
      resolve(Object.freeze(op === 'health' ? { status: 'healthy', workPermitted: false } : { status: reply.status, deliveryConfirmed: false }));
      if (reply.status === 'uncertain') wire.close();
    }
  }, () => { pending?.reject(workerUnavailable()); pending = undefined; finish(); });
  function submit(op, value) {
    if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || wire.closed || pending || sequence >= Number.MAX_SAFE_INTEGER) throw workerUnavailable();
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending = { resolve, reject, op };
      try { wire.deadline(); wire.write(value(id), 512); }
      catch { wire.close(); }
    });
  }
  const client = Object.freeze({
    async dispatch(tenant, jobId) {
      if (!workerId(tenant) || !workerId(jobId)) throw workerUnavailable();
      return submit('dispatch', id => ({ v: 1, id, op: 'dispatch', tenant, jobId }));
    },
    health: () => submit('health', id => ({ v: 1, id, op: 'health' })),
    closed,
    close: wire.close,
  });
  workerClients.add(client);
  workerClientStates.set(client, Object.freeze({ busy: () => Boolean(pending), closed: () => wire.closed }));
  return client;
}

export function assertExperimentalWorkerSendClient(client) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || !workerClients.has(client)) throw workerUnavailable();
}

export async function runExperimentalWorkerHeartbeat(client, { signal, intervalMs, onHealthy } = {}) {
  const state = workerClientStates.get(client);
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || !state || !(signal instanceof AbortSignal) || signal.aborted ||
      !Number.isSafeInteger(intervalMs) || intervalMs < 10 || intervalMs > 5000 || (onHealthy !== undefined && typeof onHealthy !== 'function')) throw workerUnavailable();
  let announced = false;
  const abort = () => client.close();
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (!signal.aborted) {
      if (state.closed()) throw workerUnavailable();
      if (!state.busy()) {
        try {
          const result = await client.health();
          if (result?.status !== 'healthy' || result.workPermitted !== false) throw workerUnavailable();
        } catch (error) { if (!signal.aborted) throw error; break; }
        if (!announced && onHealthy) {
          const notification = onHealthy();
          if (notification !== undefined) {
            void Promise.resolve(notification).catch(() => {});
            throw workerUnavailable();
          }
        }
        announced = true;
      }
      await new Promise(resolve => {
        const timer = setTimeout(done, intervalMs);
        function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
        signal.addEventListener('abort', done, { once: true });
      });
    }
    return Object.freeze({ stopped: true, workPermitted: false });
  } finally { signal.removeEventListener('abort', abort); }
}

export function serveExperimentalWorkerSendPeer(fd, runtime, timeoutMs, assertAdmission = () => {}) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof runtime?.runWorker !== 'function' || typeof assertAdmission !== 'function') throw workerUnavailable();
  let pending, sequence = 0, finish, closingAfterReply = false, lastHealthyAt = 0;
  const closed = new Promise(resolve => { finish = resolve; });
  const wire = channel(fd, 512, timeoutMs, () => !pending && !closingAfterReply, value => {
    const health = exact(value, ['v', 'id', 'op']) && value.op === 'health';
    const dispatch = exact(value, ['v', 'id', 'op', 'tenant', 'jobId']) && value.op === 'dispatch' && workerId(value.tenant) && workerId(value.jobId);
    if ((!health && !dispatch) || value.v !== 1 || !Number.isSafeInteger(value.id) || value.id !== sequence + 1) throw workerUnavailable();
    sequence = value.id;
    wire.deadline();
    pending = Promise.resolve().then(async () => {
      if (wire.closed || process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw workerUnavailable();
      let status;
      try {
        if (assertAdmission() !== undefined) throw workerUnavailable();
        if (health) { lastHealthyAt = Date.now(); status = 'healthy'; }
        else {
          const result = await runtime.runWorker({ tenant: value.tenant, jobId: value.jobId });
          if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || !result || !['accepted', 'uncertain'].includes(result.status)) throw workerUnavailable();
          status = result.status;
        }
      } catch { status = 'unknown'; }
      if (!wire.closed) {
        closingAfterReply = !['accepted', 'healthy'].includes(status);
        wire.write({ v: 1, id: sequence, status }, 256, closingAfterReply ? wire.close : undefined);
      }
    }).catch(() => wire.close()).finally(() => { pending = undefined; wire.idle(); });
  }, finish);
  const drained = closed.then(() => pending);
  const session = Object.freeze({ closed, drained, close() { wire.close(); return drained; } });
  workerPeers.set(session, Object.freeze({
    assertFresh(now, maxAgeMs) {
      if (!Number.isSafeInteger(now) || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1 ||
          wire.closed || wire.partial || pending || closingAfterReply || !lastHealthyAt ||
          lastHealthyAt > now || now - lastHealthyAt > maxAgeMs) throw workerUnavailable();
    },
  }));
  return session;
}

export function bindExperimentalWorkerPeerGuards(session) {
  const guards = workerPeers.get(session);
  if (!guards) throw workerUnavailable();
  return guards;
}
