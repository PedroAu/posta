// Lot E3: the selected V5 logout entry and its CLI helper. FD7 is a fixture
// here; the packaged runtime proof lives in tests/owner-revision-restart.test.mjs.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { logoutOwnerSession } from '../scripts/campaign-approval-cli.mjs';
import { createOperationalDomainChannelFixture } from '../server/intake/operational-domain-channel.mjs';
import { createOwnerLogoutApplication } from '../server/operational-application.mjs';

const operationId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const token = 'b'.repeat(64);
const path = '/api/auth/logout';
const confirmed = () => ({status:200,result:{ok:true}});

async function listen(t, reply = confirmed) {
  const previous = Object.fromEntries(['NODE_ENV','POSTA_TEST_SLICE','AWS_LAMBDA_FUNCTION_NAME']
    .map(key => [key,process.env[key]]));
  t.after(() => {
    for (const [key,value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.NODE_ENV = 'test';
  process.env.POSTA_TEST_SLICE = '1';
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  const calls = [];
  const channel = createOperationalDomainChannelFixture({
    role:'application',
    async write(request) { calls.push(request); },
    async read() {
      const {protocol,sequence,operationId} = calls.at(-1);
      return {protocol,sequence,operationId,...reply()};
    },
    close() {},
  });
  process.env.NODE_ENV = 'production';
  delete process.env.POSTA_TEST_SLICE;
  const server = createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = 'http://127.0.0.1:' + server.address().port;
  server.on('request',createOwnerLogoutApplication({channel,appUrl:origin}));
  async function request({route = path, data = '{}', includeId = true, includeOrigin = true, cookie = token, headers = {}} = {}) {
    const response = await fetch(origin + route,{
      method:'POST', redirect:'error', signal:AbortSignal.timeout(5000),
      headers:{...(includeOrigin ? {origin} : {}),...(includeId ? {'x-posta-operation-id':operationId} : {}),
        ...(cookie === null ? {} : {cookie:'posta_session=' + cookie}),'content-type':'application/json',...headers},
      body:data,
    });
    assert.equal(response.headers.get('cache-control'),'no-store');
    return {status:response.status,id:response.headers.get('x-posta-operation-id'),
      cookie:response.headers.get('set-cookie'),json:await response.json()};
  }
  return {request,calls,origin};
}

test('selected V5 logout forwards the caller UUID and clears the cookie only after FD7 confirms',async t => {
  const {request,calls} = await listen(t);
  for (const sequence of [1,2]) {
    const response = await request();
    assert.equal(response.status,200);
    assert.deepEqual(response.json,{ok:true});
    assert.equal(response.id,operationId);
    assert.match(response.cookie,/^posta_session=;/);
    const {protocol,...forwarded} = calls.at(-1);
    assert.equal(protocol,'POSTA_DOMAIN_OPERATION_V1');
    assert.deepEqual(forwarded,{sequence,operation:'auth.logout',operationId,session:token,payload:{}});
  }
});

test('selected V5 logout refuses a missing UUID, cookie, origin or body before FD7',async t => {
  const {request,calls} = await listen(t);
  for (const [input,status] of [
    [{includeId:false},400],
    [{headers:{'x-posta-operation-id':'aaaaaaaa-aaaa-3aaa-aaaa-aaaaaaaaaaaa'}},400],
    [{cookie:null},401],
    [{cookie:'c'.repeat(63)},401],
    [{includeOrigin:false},403],
    [{headers:{origin:'https://other.example.invalid'}},403],
    [{data:'{"session":"x"}'},400],
    [{data:'[]'},400],
    [{route:'/api/auth/login'},503],
  ]) {
    const response = await request(input);
    assert.equal(response.status,status,JSON.stringify(input));
    assert.equal(response.cookie,null);
  }
  assert.equal(calls.length,0);
});

test('selected V5 logout keeps the cookie when FD7 refuses or returns an unexpected result',async t => {
  for (const [reply,status] of [
    [() => ({status:503,result:{error:'x'}}),503],
    [() => ({status:409,result:{error:'x'}}),409],
    [() => ({status:200,result:{ok:false}}),503],
  ]) {
    const {request} = await listen(t,reply);
    const response = await request();
    assert.equal(response.status,status);
    assert.equal(response.cookie,null);
  }
});

test('selected V5 logout clears the cookie on a terminal 401 from FD7',async t => {
  const {request,calls} = await listen(t,() => ({status:401,result:{error:'x'}}));
  const response = await request();
  assert.equal(response.status,401);
  assert.equal(response.id,operationId);
  assert.match(response.cookie,/^posta_session=;/);
  assert.equal(calls.length,1);
});

test('CLI logout sends one POST with the session cookie and requires a cleared cookie',async t => {
  const {origin} = await listen(t);
  let calls = 0;
  const result = await logoutOwnerSession(origin,token,operationId,async (target,options) => {
    calls++;
    assert.equal(target.href,origin + path);
    assert.equal(options.method,'POST');
    assert.equal(options.redirect,'error');
    assert.equal(options.cache,'no-store');
    assert.deepEqual(options.headers,{origin,cookie:'posta_session=' + token,
      'content-type':'application/json','x-posta-operation-id':operationId});
    assert.equal(options.body,'{}');
    return fetch(target,options);
  });
  assert.equal(calls,1);
  assert.deepEqual(result,{revoked:true});
});

test('CLI logout refuses invalid input before transport and incomplete replies after it',async () => {
  const refused = {message:'Encerramento recusado ou indisponível. Repita com a mesma operação.'};
  const base = 'https://posta.example.invalid';
  let calls = 0;
  const send = async () => { calls++; return new Response('{"ok":true}'); };
  for (const [url,session,id] of [
    ['http://example.invalid',token,operationId], [base,'B'.repeat(64),operationId], [base,'',operationId],
    [base,token,operationId.toUpperCase()], [base,token,undefined],
  ]) await assert.rejects(logoutOwnerSession(url,session,id,send),refused);
  assert.equal(calls,0);
  const reply = ({status = 200, echo = operationId, cache = 'no-store', cookies = ['posta_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT'],
    body = '{"ok":true}'} = {}) => {
    const headers = new Headers({'content-type':'application/json'});
    if (echo) headers.set('x-posta-operation-id',echo);
    if (cache) headers.set('cache-control',cache);
    for (const value of cookies) headers.append('set-cookie',value);
    return new Response(body,{status,headers});
  };
  assert.deepEqual(await logoutOwnerSession(base,token,operationId,async () => reply()),{revoked:true});
  for (const [status,message] of [[401,'Sessão inválida, expirada ou já encerrada. Não repita.'],
    [409,'O UUID já está vinculado a outro pedido. Não repita.']]) {
    await assert.rejects(logoutOwnerSession(base,token,operationId,async () => reply({status,body:'{"error":"x"}'})),
      error => error.message === message && error.terminal === true && error.httpStatus === status);
  }
  for (const options of [{status:503},{status:500},{echo:null},{cache:null},{cookies:[]},
    {status:401,echo:null},
    {cookies:['posta_session=' + token + '; Path=/']},{body:'{"ok":false}'},{body:'{"ok":true,"x":1}'}]) {
    await assert.rejects(logoutOwnerSession(base,token,operationId,async () => reply(options)),refused);
  }
});
