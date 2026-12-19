// The operational sender has no authenticated coverage provider yet. Never
// let the SDK substitute its default HTTP transport for a missing provider.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, readFileSync, readSync, writeSync } from 'node:fs';

const fixtures = new WeakMap();
const unavailable = () => new Error('owner SES first write unavailable');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const mac = (key, value) => createHmac('sha256', key).update(JSON.stringify(value)).digest('hex');
const inFixture = () => process.platform === 'linux' && process.env.NODE_ENV === 'test' &&
  process.env.POSTA_TEST_SLICE === '1' && process.env.AWS_LAMBDA_FUNCTION_NAME === undefined;
const hexDigest = /^[a-f0-9]{64}$/;
const noData = error => error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK';

function socketIdentity(fd) {
  const stat = fstatSync(fd, { bigint: true });
  if (!stat.isSocket()) throw unavailable();
  return stat.dev + ':' + stat.ino;
}

function pinnedSocket(fd) {
  if (!Number.isSafeInteger(fd) || fd <= 2) throw unavailable();
  const flags = /^flags:\s+([0-7]+)$/m.exec(readFileSync('/proc/self/fdinfo/' + fd, 'ascii'));
  if (!flags || !(Number.parseInt(flags[1], 8) & constants.O_NONBLOCK)) throw unavailable();
  const identity = socketIdentity(fd);
  const inode = identity.split(':')[1];
  const unix = readFileSync('/proc/net/unix', 'ascii').split('\n').some(line => {
    const fields = line.trim().split(/\s+/);
    return fields[4] === '0005' && fields[5] === '03' && fields[6] === inode;
  });
  if (!unix) throw unavailable();
  return identity;
}

// A lab-only seam for two inherited nonblocking Unix sockets. The fixture
// runner supplies the sockets, shared key, expected head and a held fence.
export function createOwnerSesLocalFirstWrite({ controlFd, outputFd, key, head, assertFence }) {
  if (!inFixture() || !Buffer.isBuffer(key) || key.length !== 32 ||
      typeof head !== 'string' || !hexDigest.test(head) ||
      typeof assertFence !== 'function' || controlFd === outputFd) throw unavailable();
  const control = pinnedSocket(controlFd), output = pinnedSocket(outputFd);
  if (control === output) throw unavailable();
  const fixture = Object.freeze(Object.create(null));
  fixtures.set(fixture, { controlFd, outputFd, key: Buffer.from(key), head, assertFence, control, output });
  return fixture;
}

// 0.2.1 lote E2, lab only. The SDK side never owns the TLS transport: it
// hands one serialized request to the separate writer process, which holds
// the arbitration lock, the TLS session and the only outbound socket. The
// veto is decided there, immediately before its single sendmsg.
export function createOwnerSesWriterHandoff({ handoffFd, assertFence }) {
  if (!inFixture() || typeof assertFence !== 'function') throw unavailable();
  const handoff = pinnedSocket(handoffFd);
  const fixture = Object.freeze(Object.create(null));
  fixtures.set(fixture, { kind: 'writer', handoffFd, handoff, assertFence });
  return fixture;
}

function closeHandoff(state) {
  try { if (socketIdentity(state.handoffFd) === state.handoff) closeSync(state.handoffFd); } catch { /* Already lost. */ }
}

function handOff(state, request, options, region, assertHandoff) {
  let bytes, wire;
  try {
    options?.abortSignal?.throwIfAborted();
    if (!inFixture() || state.assertFence() !== true || socketIdentity(state.handoffFd) !== state.handoff) throw unavailable();
    const identity = assertHandoff();
    bytes = serializeRequest(request, region);
    const header = JSON.stringify({ protocol: 'POSTA_OWNER_SES_WRITER_HANDOFF_V1', ...identity, requestSha256: digest(bytes) });
    wire = Buffer.concat([Buffer.from(header + '\n', 'utf8'), bytes]);
    // One frame, once. The writer refuses any second frame before its lock.
    if (writeSync(state.handoffFd, wire) !== wire.length) throw unavailable();
  } finally {
    bytes?.fill(0);
    wire?.fill(0);
    closeHandoff(state);
  }
  // A handoff is not a write, and a write is never an SES receipt.
  throw unavailable();
}

function serializeRequest(request, region) {
  const host = 'email.' + region + '.amazonaws.com';
  const path = '/v2/email/outbound-emails';
  if (request.protocol !== 'https:' || request.hostname !== host || request.path !== path ||
      request.method !== 'POST' || (request.port !== undefined && request.port !== 443) ||
      Object.keys(request.query ?? {}).length !== 0 ||
      (typeof request.body !== 'string' && !(request.body instanceof Uint8Array))) throw unavailable();
  const body = typeof request.body === 'string' ? Buffer.from(request.body) : Buffer.copyBytesFrom(request.body);
  try {
    const entries = Object.entries(request.headers);
    if (!entries.every(([name, value]) => /^[a-z0-9-]+$/.test(name) &&
        typeof value === 'string' && /^[\x20-\x7e]+$/.test(value)) ||
        request.headers.host !== host || request.headers['content-length'] !== String(body.length) ||
        Object.hasOwn(request.headers, 'transfer-encoding') || Object.hasOwn(request.headers, 'connection') ||
        !body.length || body.length > 8192) throw unavailable();
    const headers = entries.map(([name, value]) => name + ': ' + value);
    const prefix = ['POST ' + path + ' HTTP/1.1', ...headers, 'Connection: close', '', ''].join('\r\n');
    const bytes = Buffer.concat([Buffer.from(prefix, 'ascii'), body]);
    if (bytes.length > 16384) {
      bytes.fill(0);
      throw unavailable();
    }
    return bytes;
  } finally { body.fill(0); }
}

async function readObservation(state, deadline, check) {
  const response = Buffer.alloc(2049);
  try {
    while (performance.now() < deadline) {
      check();
      try {
        const count = readSync(state.controlFd, response);
        if (count === 0 || count === response.length) throw unavailable();
        return response.subarray(0, count).toString('utf8');
      } catch (error) {
        if (!noData(error)) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    throw unavailable();
  } finally { response.fill(0); }
}

function closeFixture(state) {
  state.key.fill(0);
  for (const [fd, identity] of [[state.outputFd, state.output], [state.controlFd, state.control]]) {
    try { if (socketIdentity(fd) === identity) closeSync(fd); } catch { /* Already lost. */ }
  }
}

export function createOwnerSesFirstWriteHandler(region, assertHandoff, fixture) {
  const state = fixtures.get(fixture);
  if (fixture !== undefined && (!inFixture() || !state)) throw unavailable();
  fixtures.delete(fixture);
  let used = false;
  return Object.freeze({
    async handle(request, options) {
      if (used || !state) throw unavailable();
      used = true;
      if (state.kind === 'writer') return handOff(state, request, options, region, assertHandoff);
      let bytes;
      try {
        function check() {
          options?.abortSignal?.throwIfAborted();
          if (!inFixture() || state.assertFence() !== true ||
              socketIdentity(state.controlFd) !== state.control || socketIdentity(state.outputFd) !== state.output) throw unavailable();
          return assertHandoff();
        }
        const identity = check();
        bytes = serializeRequest(request, region);
        const challenge = {
          ...identity, nonce: randomBytes(32).toString('hex'),
          requestSha256: digest(bytes), head: state.head,
        };
        const wire = Buffer.from(JSON.stringify(challenge));
        const deadline = performance.now() + 1500;
        if (writeSync(state.controlFd, wire) !== wire.length) throw unavailable();
        const response = await readObservation(state, deadline, check);
        const expected = { ...challenge, coverage: 'complete', pending: false, veto: false };
        const authorized = Buffer.from(JSON.stringify({ ...expected, mac: mac(state.key, expected) }));
        const received = Buffer.from(response);
        if (received.length !== authorized.length || !timingSafeEqual(received, authorized)) throw unavailable();
        if (check() !== identity || performance.now() >= deadline) throw unavailable();
        // No await after the last check. EOF or any unexpected control frame
        // revokes this write. EAGAIN only establishes liveness at this instant.
        try {
          readSync(state.controlFd, Buffer.alloc(1));
          throw unavailable();
        } catch (error) {
          if (!noData(error)) throw error;
        }
        if (writeSync(state.outputFd, bytes) !== bytes.length) throw unavailable();
        // A local write is never an SES receipt.
        throw unavailable();
      } finally {
        bytes?.fill(0);
        closeFixture(state);
      }
    },
    destroy() {
      if (state && !used) {
        used = true;
        if (state.kind === 'writer') closeHandoff(state);
        else closeFixture(state);
      }
    },
  });
}
