// One ordinary application process per HTTP attempt. No fixture limiter.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {constants, fstatSync, readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {createOwnerLoginApplication} from '../../server/operational-application.mjs';
import {
  closeOperationalDomainChannel, loadOperationalDomainApplicationChannel,
} from '../../server/intake/operational-domain-channel.mjs';

const {expected, forwarded} = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(process.argv.length, 1);
assert.equal(process.env.POSTA_TEST_SLICE, undefined);
assert.equal(process.env.AWS_LAMBDA_FUNCTION_NAME, undefined);
for (const fd of [7, 9]) {
  assert.ok(fstatSync(fd).isSocket());
  const flags = /^flags:\s+([0-7]+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'ascii'));
  assert.ok(flags && (Number.parseInt(flags[1], 8) & constants.O_NONBLOCK));
}

const channel = loadOperationalDomainApplicationChannel();
const server = createServer();
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const appUrl = 'http://127.0.0.1:' + server.address().port;
  server.on('request', createOwnerLoginApplication({channel, appUrl}));
  const operationId = randomUUID();
  const response = await fetch(appUrl + '/api/auth/login', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(8000),
    headers:{
      origin:expected === 403 ? 'https://other.example.invalid' : appUrl, 'content-type':'application/json',
      'x-posta-operation-id':operationId, 'x-forwarded-for':forwarded,
    },
    body:JSON.stringify({email:'owner@example.invalid',password:'synthetic-only'}),
  });
  assert.equal(response.status, expected);
  assert.equal(response.headers.get('x-posta-operation-id'), operationId);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.has('set-cookie'), false);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ['error']);
  assert.equal(typeof body.error, 'string');
  const retry = response.headers.get('retry-after');
  if (expected === 429) {
    assert.match(retry, /^[1-9][0-9]{0,2}$/);
    assert.ok(Number(retry) <= 900);
  } else {
    assert.equal(retry, null);
    if (expected === 403) assert.equal(body.error, 'Origem inválida.');
  }
} finally {
  server.close();
  server.closeAllConnections();
  closeOperationalDomainChannel(channel);
}
