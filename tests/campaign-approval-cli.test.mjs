import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { run } from '../scripts/campaign-approval-cli.mjs';
import { createApp } from './helpers/app-fixture.mjs';
import { APPROVAL_SCHEMA_SQL } from '../server/migrations/0002-campaign-approval.mjs';

test('CLI encaminha sessão e contrato para API sem aceitar tenant como autoridade', async () => {
  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push({ url: url.href, ...options });
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const session = 'a'.repeat(64);
  await run(['review', 'http://127.0.0.1:1234', 'campaign/1'], { session, tenant: 'forged', purpose: 'Curso', windowStart: '2026-11-03T00:00:00Z', windowEnd: '2026-11-04T00:00:00Z' }, fakeFetch);
  assert.equal(calls[0].url, 'http://127.0.0.1:1234/api/campaigns/campaign%2F1/revisions');
  assert.equal(calls[0].headers.cookie, `posta_session=${session}`);
  assert.equal(JSON.parse(calls[0].body).tenant, undefined);
  assert.equal(calls[0].redirect, 'error');
  await run(['approve', 'http://localhost:1234', 'campaign', 'revision'], { session }, fakeFetch);
  assert.equal(calls[1].method, 'POST');
  await run(['inspect', 'https://example.invalid', 'campaign', 'revision'], { session }, fakeFetch);
  assert.equal(calls[2].method, 'GET');
});

test('CLI autentica na API real e revoga sessão temporária mesmo quando operação falha', async () => {
  const reservation = createNetServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const instance = createApp({ dbPath: ':memory:', env: { NODE_ENV: 'test', SEND_ENABLED: 'false', APP_URL: origin } });
  instance.store.db.exec(APPROVAL_SCHEMA_SQL);
  const server = instance.app.listen(port, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const password = 'senha-sintetica-12345';
  try {
    const registered = await fetch(`${origin}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ name: 'Operador', company: 'Empresa', email: 'cli@example.invalid', password }) });
    assert.equal(registered.status, 201);
    const before = instance.store.db.prepare('SELECT count(*) AS n FROM sessions').get().n;
    await assert.rejects(run(['inspect', origin, 'missing', 'missing'], { email: 'cli@example.invalid', password }), /HTTP 404/);
    assert.equal(instance.store.db.prepare('SELECT count(*) AS n FROM sessions').get().n, before);
    await assert.rejects(run(['inspect', origin, 'missing', 'missing'], { email: 'cli@example.invalid', password: 'incorrect' }), /Autenticação recusada/);
    assert.equal(instance.store.db.prepare('SELECT count(*) AS n FROM sessions').get().n, before);
  } finally {
    await new Promise(resolve => server.close(resolve));
    instance.store.db.close();
  }
});

test('CLI recusa origens inseguras, credenciais em URL, sessão inválida e falha HTTP', async () => {
  const session = 'a'.repeat(64);
  const failFetch = async () => ({ ok: false, status: 403, json: async () => ({ error: 'private' }) });
  await assert.rejects(run(['inspect', 'http://example.invalid', 'a', 'b'], { session }), /origem HTTPS/);
  await assert.rejects(run(['inspect', 'https://user:password@example.invalid', 'a', 'b'], { session }), /origem HTTPS/);
  await assert.rejects(run(['inspect', 'https://example.invalid', 'a', 'b'], { session: 'invalid' }), /Sessão inválida/);
  await assert.rejects(run(['inspect', 'https://example.invalid', 'a', 'b'], { session }, failFetch), /HTTP 403/);
});

test('CLI fala com servidor local e não segue redirecionamento', async () => {
  const session = 'a'.repeat(64);
  const server = createServer((request, response) => {
    if (request.url.includes('/redirect/')) {
      response.writeHead(302, { location: 'http://example.invalid/' }).end();
      return;
    }
    assert.equal(request.headers.cookie, `posta_session=${session}`);
    assert.equal(request.headers.origin, `http://127.0.0.1:${server.address().port}`);
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.deepEqual(await run(['inspect', origin, 'campaign', 'revision'], { session }), { ok: true });
    await assert.rejects(run(['inspect', origin, 'redirect', 'revision'], { session }));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CLI operacional repete somente quando solicitado e mantém caminho, UUID e pedido canônico', async () => {
  const operationId = '12345678-1234-4234-8234-123456789abc';
  const args = ['review', 'http://127.0.0.1:1234', 'campaign', '--operation', operationId];
  const input = {
    session: 'a'.repeat(64), tenant: 'foreign', purpose: ' Curso ',
    windowStart: '2026-11-03T07:00:00-03:00', windowEnd: '2026-11-03T11:00:00-03:00',
  };
  const calls = [];
  const result = {
    id: '12345678-4321-4321-8321-123456789abc', createdAt: '2026-11-03T00:00:00.000Z',
    versionHash: 'b'.repeat(64), audienceHash: 'c'.repeat(64),
    window: {purpose: ' Curso ', windowStart: '2026-11-03T10:00:00.000Z', windowEnd: '2026-11-03T14:00:00.000Z'},
    checks: [{label: 'Assunto preenchido', ok: true}], counts: {requested: 1, eligible: 1, excluded: 0},
  };
  const fetcher = async (url, options) => {
    calls.push({path: url.pathname, body: JSON.parse(options.body), redirect: options.redirect});
    if (calls.length === 1) throw new TypeError('lost response');
    return {ok: true, status: 201, json: async () => result};
  };
  await assert.rejects(run(args, input, fetcher), {uncertain: true});
  assert.equal(calls.length, 1);
  assert.deepEqual(await run(args, input, fetcher), result);
  assert.deepEqual(calls, Array(2).fill({
    path: `/api/campaigns/campaign/revision-operations/${operationId}`,
    body: {action: 'review', ...result.window}, redirect: 'error',
  }));
});

test('CLI operacional diferencia 503 incerto de 409 com conflito ou cancelamento terminal', async () => {
  const operationId = '12345678-1234-4234-8234-123456789abc';
  const args = ['approve', 'http://127.0.0.1:1234', 'campaign', 'revision', '--operation', operationId];
  const input = {session: 'a'.repeat(64)};
  for (const [status, body, expected] of [
    [503, {error: 'Operação indisponível.'}, {uncertain: true}],
    [404, {error: 'Revisão não encontrada.'}, {httpStatus: 404}],
    [409, {error: 'Chave vinculada a outro pedido.', reason: 'request_conflict'}, {httpStatus: 409, reason: 'request_conflict'}],
    [409, {error: 'Operação cancelada na recuperação.', reason: 'recovered_cancellation'}, {httpStatus: 409, reason: 'recovered_cancellation'}],
    [409, {reason: 'recovered_cancellation'}, {uncertain: true}],
    [409, {error: 'Operação cancelada na recuperação.', reason: ['recovered_cancellation']}, {uncertain: true}],
    [409, {error: 'Incompatível', reason: 'request_conflict'}, {uncertain: true}],
    [404, {error: 'Incompatível'}, {uncertain: true}],
  ]) {
    const calls = [];
    const fetcher = async (url, options) => {
      calls.push(url.pathname);
      assert.deepEqual(JSON.parse(options.body), {action: 'approve', revision: 'revision'});
      return {ok: false, status, json: async () => body};
    };
    await assert.rejects(run(args, input, fetcher), expected);
    assert.deepEqual(calls, [`/api/campaigns/campaign/revision-operations/${operationId}`]);
  }
  const invalid = async () => assert.fail('invalid CLI input must not reach HTTP');
  await assert.rejects(run([...args.slice(0, -1), 'not-a-uuid'], input, invalid), /UUID v4/);
  await assert.rejects(run(['inspect', ...args.slice(1)], input, invalid), /UUID v4/);
});
