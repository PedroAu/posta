import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {loginOwnerSession} from '../scripts/campaign-approval-cli.mjs';

const base = 'https://posta.example.invalid';
const operation = 'a2345678-4321-4321-8321-123456789abc';
const input = {email:'owner@example.invalid', password:' senha sintética '};
const token = 'a'.repeat(64);
const cookie = `posta_session=${token}; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Strict`;
const refused = {message:'Autenticação recusada ou indisponível.'};

function reply({cookies = [cookie], echo = operation, cache = 'no-store', status = 200, body = '{"ok":true}'} = {}) {
  const headers = new Headers({'content-type':'application/json; charset=utf-8'});
  if (echo) headers.set('x-posta-operation-id', echo);
  if (cache) headers.set('cache-control', cache);
  for (const value of cookies) headers.append('set-cookie', value);
  return new Response(body, {headers, status});
}

test('login da CLI usa uma única operação, sem sessão anterior, e limita a validade no processo', async () => {
  let calls = 0;
  const start = Date.now();
  const session = await loginOwnerSession(base, input, operation, async (url, options) => {
    calls++;
    assert.equal(url.href, base + '/api/auth/login');
    assert.equal(options.method, 'POST');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(options.headers, {origin:base, 'x-posta-operation-id':operation, 'content-type':'application/json'});
    assert.deepEqual(JSON.parse(options.body), input);
    return reply();
  });
  assert.equal(calls, 1);
  assert.deepEqual(Object.keys(session).sort(), ['expiresAt','token']);
  assert.equal(session.token, token);
  assert.ok(session.expiresAt >= start + 600000 && session.expiresAt <= Date.now() + 600000);
});

test('login HTTP de loopback aceita o formato do Express e respeita o vencimento mais curto', async () => {
  const expires = new Date(Date.now() + 120000).toUTCString();
  const local = cookie.replace('; Secure', '').replace('; HttpOnly', `; Expires=${expires}; HttpOnly`);
  for (const origin of ['http://127.0.0.1:8080', 'http://localhost', 'http://[::1]']) {
    const session = await loginOwnerSession(origin, input, operation, async () => reply({cookies:[local]}));
    assert.deepEqual(session, {token, expiresAt:Date.parse(expires)});
  }
});

test('recusa origens, UUID e credenciais inválidos antes do transporte, sem ler getters', async () => {
  let calls = 0;
  const send = async () => { calls++; return reply(); };
  for (const url of ['http://example.invalid', base + '/path', base + '#hash', base + '?query',
    'https://password@posta.example.invalid', 'file:///']) {
    await assert.rejects(loginOwnerSession(url, input, operation, send), refused);
  }
  for (const id of [undefined, 123, operation.toUpperCase(), operation.replace('-4321-8321', '-1321-8321')]) {
    await assert.rejects(loginOwnerSession(base, input, id, send), refused);
  }
  let reads = 0;
  for (const credentials of [null, [], {}, {email:input.email}, {...input, email:1}, {...input, password:''},
    {...input, password:'x'.repeat(201)}, {...input, email:'x'.repeat(8192)}, {...input, tenant:'outro'},
    {...input, session:token}, {...input, [Symbol('extra')]:1}, Object.defineProperty({...input}, 'hidden', {value:1}),
    {email:input.email, get password() { reads++; return input.password; }}]) {
    await assert.rejects(loginOwnerSession(base, credentials, operation, send), refused);
  }
  assert.equal(calls, 0);
  assert.equal(reads, 0);
});

test('falhas de transporte e respostas incompletas encerram a operação sem retry nem detalhes sensíveis', async () => {
  const cases = [
    () => { throw new Error(input.password + token); },
    () => Object.defineProperty(reply(), 'redirected', {value:true}),
    () => Object.defineProperty(reply(), 'url', {value:base + '/outra'}),
    ...[{status:201}, {status:302}, {status:401}, {status:503}, {echo:null}, {echo:operation.replace('a','b')},
      {echo:`${operation}, ${operation}`}, {cache:null}, {cache:'private'}, {cache:'no-store, public'},
      {body:null}, {body:'{"ok":false}'}, {body:'{"ok":false,"ok":true}'}, {body:'{"ok":true}x'},
      {body:JSON.stringify({ok:true,token})}, {body:' '.repeat(4096) + '{"ok":true}'}].map(options => () => reply(options)),
  ];
  for (const respond of cases) {
    let calls = 0;
    let response;
    await assert.rejects(loginOwnerSession(base, input, operation, async () => {
      calls++;
      response = respond();
      return response;
    }), refused);
    assert.equal(calls, 1);
    if (response?.body) assert.ok(response.bodyUsed);
  }
});

test('exige um único cookie Posta com escopo e duração válidos', async () => {
  const invalid = [
    cookie.replace('posta_session', 'session'), cookie.replace(token, token.toUpperCase()),
    cookie.replace(token, token.slice(1)), cookie + '; Domain=example.invalid',
    cookie.replace('; Secure', ''), cookie.replace('Secure', 'Secure=0'), cookie.replace('; HttpOnly', ''),
    cookie.replace('HttpOnly', 'HttpOnly=false'), cookie.replace('; Path=/', ''), cookie.replace('Path=/', 'Path=/api'),
    cookie.replace('; SameSite=Strict', ''), cookie.replace('Strict', 'Lax'), cookie.replace('; Max-Age=600', ''),
    ...['604801', '0', '-1', '1.5', '001', '1e2'].map(value => cookie.replace('600', value)),
    cookie + '; max-age=600', cookie + '; samesite=Strict', cookie + '; SECURE',
    cookie + '; Expires=invalid', cookie + '; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    cookie + ', another=value',
  ];
  for (const cookies of [[], [cookie, cookie], [cookie, 'another=value'], ...invalid.map(value => [value])]) {
    await assert.rejects(loginOwnerSession(base, input, operation, async () => reply({cookies})), refused);
  }
});

test('login programático não expõe comando público nem imprime sessão', () => {
  const cli = spawnSync(process.execPath, ['scripts/campaign-approval-cli.mjs', 'login', 'invalid'], {
    encoding:'utf8', input:JSON.stringify({...input, session:token}),
  });
  assert.equal(cli.status, 1);
  assert.equal(cli.stdout, '');
  for (const secret of [input.password, input.email, token]) assert.ok(!cli.stderr.includes(secret));
});
