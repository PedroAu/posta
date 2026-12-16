import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import {createOwnerLoginLimitFixture} from '../server/owner-login-limit.mjs';
import { createOperationalDomainChannelFixture } from '../server/intake/operational-domain-channel.mjs';
import {
  createOperationalApplication, createOwnerLoginApplication, createOwnerRevisionWriteApplication, createRevisionInspectionApplication,
} from '../server/operational-application.mjs';

const operationId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const token = 'b'.repeat(64);
const path = '/api/auth/login';
const credentials = {email:'owner@example.invalid',password:'synthetic-password'};
const body = JSON.stringify(credentials);
const allowed = () => ({status:200,result:{ok:true,cookie:{token,expiresAt:Date.now()+120000}}});
const refused = () => ({status:401,result:{error:'recusa sintética'}});

function fixture(t, reply) {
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
  const limitFixture = createOwnerLoginLimitFixture();
  process.env.NODE_ENV = 'production';
  delete process.env.POSTA_TEST_SLICE;
  return {channel,calls,limitFixture};
}

async function listen(t, {factory = createOwnerLoginApplication, reply = allowed, appUrl} = {}) {
  const {channel,calls,limitFixture} = fixture(t,reply);
  const server = createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const origin = appUrl ?? endpoint;
  server.on('request',factory({channel,appUrl:origin,limitFixture}));
  async function request({method = 'POST', route = path, data = body, includeId = true, includeOrigin = true, headers = {}} = {}) {
    const response = await fetch(endpoint + route,{
      method, redirect:'error', signal:AbortSignal.timeout(5000),
      headers:{...(includeOrigin ? {origin} : {}),...(includeId ? {'x-posta-operation-id':operationId} : {}),
        'content-type':'application/json',...headers},
      ...(method === 'POST' ? {body:data} : {}),
    });
    assert.equal(response.headers.get('cache-control'),'no-store');
    const result = {status:response.status,id:response.headers.get('x-posta-operation-id'),
      cookie:response.headers.get('set-cookie'),json:await response.json()};
    return result;
  }
  return {request,calls};
}

test('selected login forwards the same UUID on retries and keeps the session only in a secure cookie',async t => {
  const {request,calls} = await listen(t,{appUrl:'https://posta.example.invalid'});
  for (const expectedSequence of [1,2]) {
    const response = await request();
    assert.deepEqual(response.json,{ok:true});
    assert.equal(response.status,200);
    assert.equal(response.id,operationId);
    assert.match(response.cookie,new RegExp('^posta_session=' + token + ';'));
    assert.match(response.cookie,/; Path=\//);
    assert.match(response.cookie,/; HttpOnly/);
    assert.match(response.cookie,/; Secure/);
    assert.match(response.cookie,/; SameSite=Strict/);
    const {protocol,...forwarded} = calls.at(-1);
    assert.equal(protocol,'POSTA_DOMAIN_OPERATION_V1');
    assert.deepEqual(forwarded,{sequence:expectedSequence,operation:'auth.login',operationId,session:'',payload:credentials});
  }
  assert.equal(calls.length,2);
});

test('selected login rejects wrong origin, cookies, invalid UUID and malformed JSON before FD7',async t => {
  const {request,calls} = await listen(t);
  for (const [input,status,echo] of [
    [{includeOrigin:false},403,operationId],
    [{headers:{origin:'https://other.example.invalid','x-posta-request':'1'}},403,operationId],
    [{headers:{cookie:'absent=any'}},400,operationId],
    [{headers:{'x-posta-operation-id':'invalid'}},400,null],
    [{headers:{'x-posta-operation-id':'aaaaaaaa-aaaa-3aaa-aaaa-aaaaaaaaaaaa'}},400,null],
    [{headers:{'x-posta-operation-id':['aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa','bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb']}},400,null],
    [{data:'{"email":"owner@example.invalid","password":"one","password":"two"}'},400,operationId],
    [{data:JSON.stringify({...credentials,password:123})},400,operationId],
    [{data:JSON.stringify({...credentials,actor:'admin'})},400,operationId],
    [{data:JSON.stringify({...credentials,password:'x'.repeat(8200)})},413,operationId],
  ]) {
    const response = await request(input);
    assert.equal(response.status,status);
    assert.equal(response.id,echo);
    assert.equal(response.cookie,null);
  }
  const missing = await request({includeId:false});
  assert.equal(missing.status,400);
  assert.equal(missing.id,null);
  assert.deepEqual(calls,[]);
  const compatible = await request({includeOrigin:false,headers:{'x-posta-request':'1'}});
  assert.equal(compatible.status,200);
  assert.equal(calls.length,1);
});

test('selected login keeps all other paths closed',async t => {
  const {request,calls} = await listen(t);
  for (const input of [
    {method:'GET'}, {method:'OPTIONS'}, {route:path+'/'}, {route:'/api/auth/LOGIN'},
    {route:'/api/auth/logout'}, {route:'/api/auth/register'}, {route:'/api/campaigns/campaign/send-test'},
  ]) {
    const response = await request(input);
    assert.equal(response.status,503);
    assert.equal(response.cookie,null);
  }
  assert.deepEqual(calls,[]);
});

test('selected login counts failed attempts and never issues a cookie for a refusal',async t => {
  const {request,calls} = await listen(t,{reply:refused});
  for (let count = 0; count < 30; count++) {
    const response = await request();
    assert.equal(response.status,401);
    assert.equal(response.cookie,null);
    assert.equal(response.id,operationId);
  }
  const response = await request();
  assert.equal(response.status,429);
  assert.equal(response.id,operationId);
  assert.equal(response.cookie,null);
  assert.equal(calls.length,30);
});

test('selected login rejects confirmation with an expired cookie or extra fields',async t => {
  const results = [
    {ok:true,cookie:{token,expiresAt:0}},
    {...allowed().result,private:'unexpected'},
    {ok:true,cookie:{...allowed().result.cookie,private:'unexpected'}},
  ];
  const {request} = await listen(t,{reply:() => ({status:200,result:results.shift()})});
  for (let count = 0; count < 3; count++) {
    const response = await request();
    assert.equal(response.status,503);
    assert.equal(response.id,operationId);
    assert.equal(response.cookie,null);
  }
});

test('regular and inspection login preserve generated UUIDs and their existing session handling',async t => {
  for (const factory of [createOperationalApplication,createRevisionInspectionApplication]) {
    const {request,calls} = await listen(t,{factory,reply:refused});
    const response = await request({includeId:false,headers:{cookie:'posta_session='+token}});
    assert.equal(response.status,401);
    assert.equal(calls[0].session,token);
    assert.notEqual(response.id,operationId);
    assert.match(response.id,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.equal(calls[0].operationId,response.id);
  }
});

test('selected login and revision require HTTPS for every non-loopback origin', () => {
  for (const factory of [createOwnerLoginApplication, createOwnerRevisionWriteApplication]) {
    for (const appUrl of ['http://posta.example.invalid','http://localhost.example.invalid','http://192.0.2.1',
      'https://user@posta.example.invalid','https://posta.example.invalid/extra']) {
      assert.throws(() => factory({appUrl}), /configuration unavailable/);
    }
    for (const appUrl of ['https://posta.example.invalid','http://127.0.0.1','http://localhost:8080','http://[::1]']) {
      assert.equal(typeof factory({appUrl}),'function');
    }
  }
});
