import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createOperationalDomainChannelFixture } from '../server/intake/operational-domain-channel.mjs';
import {
  createOperationalApplication, createOwnerRevisionWriteApplication, createRevisionInspectionApplication,
} from '../server/operational-application.mjs';

const operationId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const path = '/api/campaigns/campaign/revision-operations/' + operationId;
const inspectPath = '/api/campaigns/campaign/revisions/revision';
const approve = '{"action":"approve","revision":"revision"}';
const cookie = 'posta_session=' + 'a'.repeat(64);

function fixture(t) {
  const previous = Object.fromEntries(['NODE_ENV', 'POSTA_TEST_SLICE', 'AWS_LAMBDA_FUNCTION_NAME']
    .map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.NODE_ENV = 'test';
  process.env.POSTA_TEST_SLICE = '1';
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  let last;
  const calls = [];
  const channel = createOperationalDomainChannelFixture({
    role: 'application',
    async write(frame) {
      calls.push(frame);
      last = frame;
    },
    async read() {
      const {protocol, sequence, operationId} = last;
      return {protocol, sequence, operationId, status:401, result:{error:'Operação indisponível.'}};
    },
    close() {},
  });
  process.env.NODE_ENV = 'production';
  delete process.env.POSTA_TEST_SLICE;
  return {channel, calls};
}

async function listen(t, factory, channel) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  server.on('request', factory({channel, appUrl:origin}));
  return origin;
}

async function request(origin, method, route, body, headers = {}) {
  const response = await fetch(origin + route, {
    method, redirect:'error', signal:AbortSignal.timeout(5000),
    headers:{...(body ? {'content-type':'application/json'} : {}), ...headers},
    ...(body ? {body} : {}),
  });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const status = response.status;
  await response.arrayBuffer();
  return status;
}

test('selected owner adapter refuses other routes and methods before FD7', async t => {
  const {channel, calls} = fixture(t);
  const origin = await listen(t, createOwnerRevisionWriteApplication, channel);
  const headers = {origin, cookie};
  for (const [method, route] of [
    ['GET', path], ['OPTIONS', path], ['GET', inspectPath], ['POST', '/api/auth/login'],
    ['POST', '/api/campaigns/campaign/send-test'], ['POST', '/api/campaigns/campaign/schedule-operations/' + operationId],
    ['POST', '/u/token/one-click'], ['POST', path + '/'], ['POST', path.replace('/campaigns/', '/Campaigns/')],
  ]) assert.equal(await request(origin, method, route, method === 'POST' ? approve : undefined, headers), 503);
  assert.deepEqual(calls, []);
});

test('selected owner adapter rejects invalid origin, session and JSON before FD7', async t => {
  const {channel, calls} = fixture(t);
  const origin = await listen(t, createOwnerRevisionWriteApplication, channel);
  assert.equal(await request(origin, 'POST', path, approve, {origin:'https://other.example.invalid', cookie, 'x-posta-request':'1'}), 403);
  assert.equal(await request(origin, 'POST', path, approve, {cookie}), 403);
  assert.equal(await request(origin, 'POST', path, approve, {origin}), 401);
  assert.equal(await request(origin, 'POST', path, approve, {origin, cookie:cookie + '; ' + cookie}), 400);
  assert.equal(await request(origin, 'POST', path, '{"action":"approve","action":"review"}', {origin, cookie}), 400);
  assert.equal(await request(origin, 'POST', path, JSON.stringify({revision:'x'.repeat(8192)}), {origin, cookie}), 413);
  assert.deepEqual(calls, []);
});

test('regular and inspection profiles keep POST closed and inspection still reaches FD7', async t => {
  const {channel, calls} = fixture(t);
  const ordinary = await listen(t, createOperationalApplication, channel);
  assert.equal(await request(ordinary, 'POST', path, approve, {origin:ordinary, cookie}), 503);

  process.env.NODE_ENV = 'test';
  process.env.POSTA_TEST_SLICE = '1';
  const inspection = await listen(t, createRevisionInspectionApplication, channel);
  assert.equal(await request(inspection, 'POST', path, approve, {origin:inspection, cookie}), 503);
  assert.deepEqual(calls, []);
  assert.equal(await request(inspection, 'GET', inspectPath, undefined, {cookie}), 401);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].operation, 'campaign.revision.inspect');
});
