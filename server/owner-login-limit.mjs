// The selected application owns one login attempt. The private peer owns
// the counter across application generations. Never retry an uncertain charge.
import {createHash,randomBytes} from 'node:crypto';
import {fstatSync} from 'node:fs';
import {isIP,Socket} from 'node:net';
import {ipKeyGenerator,MemoryStore} from 'express-rate-limit';

const protocol = 'POSTA_LOGIN_LIMIT_V1';
const fixtures = new WeakSet();
let claimed = false;
const unavailable = () => new Error('Autenticação indisponível.');

export function createOwnerLoginLimitFixture() {
  if (process.env.NODE_ENV !== 'test' || process.env.POSTA_TEST_SLICE !== '1' ||
      process.env.AWS_LAMBDA_FUNCTION_NAME) throw unavailable();
  const handle = Object.freeze({});
  fixtures.add(handle);
  return handle;
}

function claim() {
  if (claimed || process.platform !== 'linux' || process.argv.length !== 1 ||
      process.env.NODE_ENV !== 'production' || process.env.POSTA_TEST_SLICE !== undefined ||
      process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.POSTA_INTAKE_ROLE !== 'application' ||
      process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
      !/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? '') ||
      process.getuid() <= 0 || process.getgid() <= 0 || process.getuid() !== process.geteuid() ||
      process.getgid() !== process.getegid()) throw unavailable();
  const domain = fstatSync(7), limit = fstatSync(9);
  if (!domain.isSocket() || !limit.isSocket() || (domain.dev === limit.dev && domain.ino === limit.ino))
    throw unavailable();
  claimed = true;
  return new Socket({fd:9,readable:true,writable:true});
}

async function increment(key) {
  const digest = createHash('sha256').update('posta/login-limit/ip/v1\0').update(key).digest('hex');
  const nonce = randomBytes(16).toString('hex');
  const socket = claim();
  const deadline = setTimeout(() => socket.destroy(unavailable()),5000);
  try {
    const chunks = [];
    let length = 0;
    socket.write(protocol+' '+nonce+' '+digest+'\n');
    for await (const bytes of socket) {
      length += bytes.length;
      if (length > 96) throw unavailable();
      chunks.push(bytes);
    }
    const frame = Buffer.concat(chunks).toString('latin1');
    const match = /^POSTA_LOGIN_LIMIT_V1 ([a-f0-9]{32}) ([1-9]|[12][0-9]|3[01]) ([1-9][0-9]{12})\n$/.exec(frame);
    if (!match || match[1] !== nonce) throw unavailable();
    const reset = Number(match[3]), now = Date.now();
    if (reset <= now || reset > now+900000) throw unavailable();
    return {totalHits:Number(match[2]),resetTime:new Date(reset)};
  } finally {
    clearTimeout(deadline);
    socket.destroy();
  }
}

export function ownerLoginLimitOptions(fixture) {
  if (fixture !== undefined && !fixtures.delete(fixture)) throw unavailable();
  const reject = () => { throw unavailable(); };
  return {
    // Preserve the existing direct-peer IPv4 and IPv6 /56 semantics.
    // A forwarded header alone does not establish a trusted proxy chain.
    keyGenerator(request) {
      const address = request.socket.remoteAddress;
      if (!isIP(address)) throw unavailable();
      return ipKeyGenerator(address);
    },
    passOnStoreError:false,
    store:fixture ? new MemoryStore() : {increment,decrement:reject,resetKey:reject},
  };
}
