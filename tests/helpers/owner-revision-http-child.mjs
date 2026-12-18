// The parent maps its application endpoint (FD27) onto the real loader's
// FD7. A child owns one HTTP request; a fresh pair starts a new FD7 sequence.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { constants, fstatSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { loginOwnerSession, logoutOwnerSession, run } from '../../scripts/campaign-approval-cli.mjs';
import { campaignRevisionWriteOperation, captureCampaignRevisionWritePayload } from '../../server/campaign-revision-write-contract.mjs';
import { createRevisionInspectionApplication, createOwnerLoginApplication, createOwnerLogoutApplication, createOwnerRevisionWriteApplication } from '../../server/operational-application.mjs';
import { capturePlainData } from '../../server/plain-data.mjs';
import {
  closeOperationalDomainChannel,
  loadOperationalDomainApplicationChannel,
} from '../../server/intake/operational-domain-channel.mjs';

assert.equal(process.platform, 'linux');
assert.equal(process.env.NODE_ENV, 'production');
assert.equal(process.env.POSTA_TEST_SLICE, undefined);
assert.equal(process.env.AWS_LAMBDA_FUNCTION_NAME, undefined);
assert.equal(typeof process.send, 'function');
assert.ok(fstatSync(7).isSocket());
const flags = /^flags:\s+([0-7]+)$/m.exec(readFileSync('/proc/self/fdinfo/7', 'ascii'));
assert.ok(flags && (Number.parseInt(flags[1], 8) & constants.O_NONBLOCK));
// The launch harness chooses an entry before accepting any HTTP data.
const login = process.argv[2] === 'login';
const inspect = process.argv[2] === 'inspection';
const logout = process.argv[2] === 'logout';
assert.ok(login || inspect || logout || process.argv[2] === 'revision');
process.argv.splice(1);
process.env.POSTA_INTAKE_ROLE = 'application';
process.env.SYSTEMD_EXEC_PID = String(process.pid);
process.env.INVOCATION_ID = randomBytes(16).toString('hex');

function exact(value, fields) {
  const result = capturePlainData(value, fields);
  if (!fields.every(field => Object.hasOwn(result, field))) throw new Error('invalid fixture request');
  return result;
}

async function loginViaCli(origin, input) {
  const {request} = exact(input,['request']);
  const {operation,operationId,session,payload} = exact(request,['operation','operationId','session','payload']);
  assert.equal(operation,'auth.login');
  assert.equal(session,'');
  let status,hasCookie,retryAfter,attempts = 0;
  try {
    const cookie = await loginOwnerSession(origin,payload,operationId,async (target,options) => {
      assert.equal(++attempts,1);
      assert.equal(new URL(target).href,origin+'/api/auth/login');
      const response = await fetch(target,options);
      assert.equal(response.headers.get('cache-control'),'no-store');
      assert.equal(response.headers.get('x-posta-operation-id'),operationId);
      hasCookie = response.headers.has('set-cookie');
      retryAfter = response.headers.get('retry-after');
      const body = await response.clone().json();
      if (response.ok) assert.deepEqual(body,{ok:true});
      else assert.ok(!hasCookie && Object.keys(body).length === 1 && typeof body.error === 'string');
      status = response.status;
      return response;
    });
    assert.ok(status === 200 && hasCookie && cookie.expiresAt > Date.now());
    // Only private harness IPC gets the cookie. No public CLI command
    // prints a bearer token and the HTTP response body contains none.
    return {status,cookie};
  } catch {
    // 429 is the persistent limiter's refusal, with its retry deadline.
    assert.ok([429,503].includes(status) && hasCookie === false && attempts === 1);
    if (status === 503) {
      assert.equal(retryAfter,null);
      return {status};
    }
    assert.match(retryAfter,/^[1-9][0-9]{0,2}$/);
    assert.ok(Number(retryAfter) <= 900);
    return {status,retryAfter:Number(retryAfter)};
  }
}

// V5 logout through the CLI helper: one POST with the caller's UUID.
async function logoutViaCli(origin, input) {
  const {request} = exact(input,['request']);
  const {operation,operationId,session,payload} = exact(request,['operation','operationId','session','payload']);
  assert.equal(operation,'auth.logout');
  assert.deepEqual(payload,{});
  let status;
  try {
    const result = await logoutOwnerSession(origin,session,operationId,async (target,options) => {
      assert.equal(status,undefined);
      assert.equal(new URL(target).href,origin+'/api/auth/logout');
      const response = await fetch(target,options);
      assert.equal(response.headers.get('cache-control'),'no-store');
      status = response.status;
      return response;
    });
    assert.deepEqual(result,{revoked:true});
    return {status};
  } catch {
    assert.ok(status !== 200);
    return {status};
  }
}

async function inspectViaCli(origin, {request}) {
  let status;
  const body = await run(['inspect',origin,request.payload.campaign,request.payload.revision],
    {session:request.session},async (target,options) => {
      assert.equal(options.method,'GET');
      assert.equal(target.origin,origin);
      assert.equal(status,undefined);
      const response = await fetch(target,options);
      assert.equal(response.headers.get('cache-control'),'no-store');
      status = response.status;
      return response;
    });
  return {status,result:{inspection:JSON.stringify(body)}};
}

async function writeViaCli(origin, input) {
  let args, sessionInput;
  try {
    const {request} = exact(input, ['request']);
    const {operation, operationId, session, payload} = exact(request, ['operation', 'operationId', 'session', 'payload']);
    assert.equal(operation, campaignRevisionWriteOperation);
    const {campaign, request: raw} = exact(payload, ['campaign', 'request']);
    const {action, ...body} = captureCampaignRevisionWritePayload(raw);
    args = [action, origin, campaign, ...(action === 'approve' ? [body.revision] : []), '--operation', operationId];
    sessionInput = {session, ...(action === 'review' ? body : {})};
  } catch {
    return {status:400, body:{error:'Pedido inválido.'}};
  }

  let status, refusal;
  try {
    const body = await run(args, sessionInput, async (target, options) => {
      assert.equal(target.origin, origin);
      const response = await fetch(target, options);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      status = response.status;
      if (status >= 400) refusal = await response.clone().json();
      return response;
    });
    return {status, body};
  } catch (error) {
    // Preserve the actual rejection body without retrying the operation.
    if (refusal && (status === error.httpStatus || status === 503)) return {status, body:refusal};
    return {status:503, body:{error:'Operação indisponível.'}};
  }
}

const incoming = once(process, 'message');
const channel = loadOperationalDomainApplicationChannel();
const server = createServer();
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const application = login ? createOwnerLoginApplication : inspect ? createRevisionInspectionApplication :
    logout ? createOwnerLogoutApplication : createOwnerRevisionWriteApplication;
  server.on('request', application({channel, appUrl:origin}));
  const [input] = await incoming;
  const result = await (login ? loginViaCli : inspect ? inspectViaCli : logout ? logoutViaCli : writeViaCli)(origin, input);
  await new Promise((resolve, reject) => process.send(result, error => error ? reject(error) : resolve()));
} finally {
  server.close();
  server.closeAllConnections();
  closeOperationalDomainChannel(channel);
  if (process.connected) process.disconnect();
}
