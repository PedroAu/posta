// Disposable process identity proof. Never issues a receipt session or grant.
import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {closeSync, fstatSync, readFileSync, readSync, writeSync} from 'node:fs';

const marks = new WeakMap();
let attempted = false;
const unavailable = () => new Error('CLOSED E2 topology unavailable');
const digest = value => /^[0-9a-f]{64}$/.test(value ?? '');
const positive = value => /^[1-9][0-9]{0,19}$/.test(value ?? '');

// The peer may still be idle after an unlock. Recheck our own open
// description at consumption and on every use, without duplicating it.
function checkCustody(custody) {
  const info = readFileSync('/proc/self/fdinfo/24', 'ascii');
  const flags = info.match(/^flags:\s+([0-7]+)$/m);
  const locks = info.split('\n').filter(line => line.startsWith('lock:'));
  const lock = locks[0]?.match(/^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+[0-9a-f]+:[0-9a-f]+:(\d+) 0 EOF$/);
  // Linux O_ACCMODE | O_PATH. A path-only descriptor is not a read lease.
  if (!flags || (Number.parseInt(flags[1], 8) & 0o10000003) !== 0 || locks.length !== 1 ||
      !lock || lock[1] !== String(process.pid) || lock[2] !== String(custody.ino)) throw unavailable();
}

function topologyContext() {
  const env = process.env;
  const pair = env.POSTA_CLOSED_E2_PAIR_SHA256;
  const generation = env.POSTA_CLOSED_E2_FD6_GENERATION;
  const manifest = env.POSTA_CLOSED_E2_FD6_MANIFEST;
  const parentStart = env.POSTA_CLOSED_E2_FD6_PARENT_STARTTIME;
  const child = env.POSTA_CLOSED_E2_FD6_PEER_PID;
  const childStart = env.POSTA_CLOSED_E2_FD6_PEER_STARTTIME;
  const socket = fstatSync(6, {bigint: true});
  const domain = fstatSync(7, {bigint: true});
  const custody = fstatSync(24, {bigint: true});
  checkCustody(custody);
  if (env.POSTA_INTAKE_ROLE !== 'coordinator' || env.SYSTEMD_EXEC_PID !== String(process.pid) ||
      !/^[0-9a-f]{32}$/.test(env.INVOCATION_ID ?? '') || ![pair, generation, manifest].every(digest) ||
      ![parentStart, child, childStart].every(positive) || child === String(process.pid) ||
      !socket.isSocket() || !domain.isSocket() || socket.ino === domain.ino ||
      String(socket.ino) !== env.POSTA_CLOSED_E2_FD6_INO ||
      !custody.isFile() || custody.mode !== 0o100600n || custody.nlink !== 1n || custody.size !== 0n ||
      custody.uid !== BigInt(process.geteuid()) || custody.gid !== BigInt(process.getegid()) ||
      !fstatSync(4).isFile() || !fstatSync(9).isFile()) throw unavailable();
  return ['POSTA_CLOSED_E2_TOPOLOGY_V2', pair, generation, env.INVOCATION_ID, manifest,
    process.pid, parentStart, child, childStart, socket.ino, custody.dev, custody.ino].join(':');
}

function idle() {
  try {
    readSync(6, Buffer.alloc(1), 0, 1, null);
  } catch (error) {
    if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') return;
  }
  throw unavailable();
}

function readHandoff(key) {
  try {
    if (!fstatSync(23).isFIFO() || readSync(23, key, 0, key.length, null) !== key.length ||
        readSync(23, Buffer.alloc(1), 0, 1, null) !== 0) throw unavailable();
  } finally {
    closeSync(23);
  }
}

export async function adoptClosedTopology() {
  if (attempted) throw unavailable();
  attempted = true;
  const key = Buffer.alloc(32);
  const reply = Buffer.alloc(36);
  try {
    readHandoff(key);
    const context = topologyContext();
    idle();
    const nonce = randomBytes(32);
    const mac = label => createHmac('sha256', key).update(label).update(context).update(nonce).digest();
    const request = Buffer.concat([Buffer.from('P6Q1'), nonce, mac('P6Q1')]);
    const deadline = process.hrtime.bigint() + 2_000_000_000n;
    if (writeSync(6, request) !== request.length) throw unavailable();
    let offset = 0;
    while (offset < reply.length) {
      if (process.hrtime.bigint() >= deadline || topologyContext() !== context) throw unavailable();
      try {
        const count = readSync(6, reply, offset, reply.length - offset, null);
        if (!count) throw unavailable();
        offset += count;
      } catch (error) {
        if (error.code !== 'EAGAIN' && error.code !== 'EWOULDBLOCK') throw error;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }
    if (!timingSafeEqual(reply, Buffer.concat([Buffer.from('P6R1'), mac('P6R1')])) ||
        process.hrtime.bigint() >= deadline || topologyContext() !== context) throw unavailable();
    idle();
    const mark = Object.freeze(Object.create(null));
    marks.set(mark, context);
    return mark;
  } catch {
    closeSync(6);
    throw unavailable();
  } finally {
    key.fill(0);
    reply.fill(0);
  }
}

export function consumeClosedTopology(mark) {
  const context = marks.get(mark);
  if (!marks.delete(mark)) throw unavailable();
  const check = () => {
    if (topologyContext() !== context) throw unavailable();
    idle();
  };
  check();
  return check;
}
