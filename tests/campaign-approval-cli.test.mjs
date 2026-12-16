import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { run } from '../scripts/campaign-approval-cli.mjs';
import {campaignRevisionInspectionMaximum} from '../server/campaign-approval-inspection-contract.mjs';
import { createApp } from './helpers/app-fixture.mjs';
import { APPROVAL_SCHEMA_SQL } from '../server/migrations/0002-campaign-approval.mjs';

const inspection = (id = 'revision') => ({
  id, versionHash: 'b'.repeat(64), audienceHash: 'c'.repeat(64),
  window: {purpose: 'Curso', windowStart: '2026-11-03T00:00:00.000Z', windowEnd: '2026-11-04T00:00:00.000Z'},
  content: {name: 'Campanha', subject: 'Assunto', preheader: '', senderName: 'Operador',
    senderEmail: '', replyTo: '', audienceMode: 'segment', audienceName: '', segment: '', blocks: []},
  footer: {company: 'Empresa', address: 'Endereço'}, checks: [],
  counts: {requested: 1, eligible: 1, excluded: 0}, invalidatedAt: null,
  invalidationReason: null, approval: null, current: true, windowState: 'active',
});

const approval = {id: 'approval', revision: 'revision', actor: 'owner', approvedAt: '2026-11-03T00:00:00.000Z', idempotent: false};

test('CLI encaminha sessão e contrato para API sem aceitar tenant como autoridade', async () => {
  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push({ url: url.href, ...options });
    if (options.method === 'GET') return Response.json(inspection());
    if (url.pathname.endsWith('/approve')) return Response.json(approval);
    const {versionHash, audienceHash, window, checks, counts} = inspection();
    return Response.json({id: '12345678-4321-4321-8321-123456789abc', createdAt: approval.approvedAt,
      versionHash, audienceHash, window, checks, counts}, {status: 201});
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
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(inspection()));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.deepEqual(await run(['inspect', origin, 'campaign', 'revision'], { session }), inspection());
    await assert.rejects(run(['inspect', origin, 'redirect', 'revision'], { session }));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CLI inspect valida a projeção da API, revisão e status antes de exibir JSON', async () => {
  const args = ['inspect', 'https://example.invalid', 'campaign', 'revision'];
  const input = {session: 'a'.repeat(64)};
  const response = (body, status = 200) => async () => Response.json(body, {status});
  assert.deepEqual(await run(args, input, response(inspection())), inspection());
  await assert.rejects(run(args, input, response({...inspection(), audience: {requested: ['private@example.invalid']}})));
  await assert.rejects(run(args, input, response(inspection('other-revision'))));
  await assert.rejects(run(args, input, response(inspection(), 201)), /Resposta de inspeção inválida/);
  await assert.rejects(run(args, input, async () => new Response('{"id":"other",' + JSON.stringify(inspection()).slice(1))), /invalid JSON/);
});

test('CLI inspect cancela o stream acima do teto mesmo sem Content-Length', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.alloc(campaignRevisionInspectionMaximum, 32));
      controller.enqueue(Buffer.from("x"));
    },
    cancel() { cancelled = true; },
  });
  await assert.rejects(run(['inspect', 'https://example.invalid', 'campaign', 'revision'],
    {session: 'a'.repeat(64)}, async () => new Response(body)), /muito grande/);
  assert.equal(cancelled, true);
});

test('CLI inspect revoga sessão temporária se a projeção recebida é inválida', async () => {
  const session = 'd'.repeat(64);
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({path: url.pathname, method: options.method, cookie: options.headers.cookie});
    if (url.pathname === '/api/auth/login') return {ok: true, headers: {getSetCookie: () => [`posta_session=${session}; HttpOnly`]}};
    if (url.pathname === '/api/auth/logout') return {ok: true};
    return Response.json({...inspection(), content: {...inspection().content,
      audienceEmails: ['private@example.invalid']}});
  };
  await assert.rejects(run(['inspect', 'https://example.invalid', 'campaign', 'revision'],
    {email: 'owner@example.invalid', password: 'synthetic'}, fetcher));
  assert.deepEqual(calls.map(call => call.path), [
    '/api/auth/login', '/api/campaigns/campaign/revisions/revision', '/api/auth/logout',
  ]);
  assert.equal(calls[2].cookie, `posta_session=${session}`);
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
    return Response.json(result, {status: 201, headers: {'X-Posta-Operation-Id': operationId}});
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
      return Response.json(body, {status, headers: {'X-Posta-Operation-Id': operationId}});
    };
    await assert.rejects(run(args, input, fetcher), expected);
    assert.deepEqual(calls, [`/api/campaigns/campaign/revision-operations/${operationId}`]);
  }
  const invalid = async () => assert.fail('invalid CLI input must not reach HTTP');
  await assert.rejects(run([...args.slice(0, -1), 'not-a-uuid'], input, invalid), /UUID v4/);
  await assert.rejects(run(['inspect', ...args.slice(1)], input, invalid), /UUID v4/);
});

test('CLI exige o UUID exato em sucessos e recusas finais, mas permite recusa antes da operação', async () => {
  const id = '12345678-1234-4234-8234-123456789abc';
  const args = ['approve', 'https://example.invalid', 'campaign', 'revision', '--operation', id];
  const input = {session: 'a'.repeat(64)};
  for (const [status, body] of [[200, approval], [404, {error: 'Revisão não encontrada.'}],
    [409, {error: 'Chave vinculada a outro pedido.', reason: 'request_conflict'}]]) {
    for (const echoed of [null, id.toUpperCase(), id.slice(0, -1) + '1', id + ', ' + id]) {
      const headers = echoed === null ? {} : {'X-Posta-Operation-Id': echoed};
      const response = Response.json(body, {status, headers});
      await assert.rejects(run(args, input, async () => response), {uncertain: true});
      assert.equal(response.bodyUsed, true);
    }
  }
  await assert.rejects(run(args, input, async () => new Response(null, {status: 401})), {httpStatus: 401});
  assert.deepEqual(await run(args, input, async () => Response.json(approval, {
    headers: {'X-Posta-Operation-Id': id},
  })), approval);
});

test('CLI recusa confirmação indevida, campos extras, JSON ambíguo e excesso de bytes e revoga a sessão', async () => {
  const id = '12345678-1234-4234-8234-123456789abc';
  const args = ['approve', 'https://example.invalid', 'campaign', 'revision'];
  const input = {email: 'owner@example.invalid', password: 'synthetic'};
  for (const operational of [false, true]) {
    const headers = operational ? {'X-Posta-Operation-Id': id} : {};
    for (const response of [
      Response.json({...approval, revision: 'other'}, {headers}),
      Response.json({...approval, private: 'private@example.invalid'}, {headers}),
      Response.json(approval, {status: 201, headers}),
      new Response('{"actor":"other",' + JSON.stringify(approval).slice(1), {headers}),
      new Response(' '.repeat(16384) + JSON.stringify(approval), {headers}),
    ]) {
      const calls = [];
      const fetcher = async url => {
        calls.push(url.pathname);
        if (url.pathname === '/api/auth/login') return new Response(null, {headers: {'set-cookie': 'posta_session=' + 'a'.repeat(64)}});
        if (url.pathname === '/api/auth/logout') return new Response(null);
        return response;
      };
      await assert.rejects(run(operational ? [...args, '--operation', id] : args, input, fetcher),
        error => Boolean(error.uncertain) === operational && !error.message.includes('private@'));
      assert.deepEqual(calls, ['/api/auth/login', operational ? '/api/campaigns/campaign/revision-operations/' + id :
        '/api/campaigns/campaign/revisions/revision/approve', '/api/auth/logout']);
    }
  }
});

test('test-status performs one scoped read, even when the result is uncertain', async () => {
  const operationId = '11111111-1111-4111-8111-111111111111';
  const id = '22222222-2222-4222-8222-222222222222';
  const argv = ['test-status','https://posta.example.invalid','campaign',operationId];
  const input = {session:'a'.repeat(64)};
  const status = {operationId,id,campaign:'campaign',attemptState:'accepted',feedback:null,resendAllowed:false};
  const requests = [];
  const request = (reply) => run(argv,input,async (url,options) => {
    requests.push({url,options});
    return reply();
  });
  assert.deepEqual(await request(()=>Response.json(status)),status);
  for (const reply of [
    ()=>{ throw new Error('private'); },
    ...[302,401,404,503].map(code=>()=>new Response('private',{status:code})),
    ()=>new Response('x'.repeat(4097)),
    ...[{operationId:id},{campaign:'other'},{resendAllowed:true},{email:'private'},
      {attemptState:'uncertain',feedback:'delivered'}].map(change=>()=>Response.json({...status,...change})),
  ]) {
    const before=requests.length;
    await assert.rejects(request(reply),{message:'Resultado indisponível. Não repita o envio.'});
    assert.equal(requests.length,before+1);
  }
  for(const {url,options} of requests) {
    assert.equal(url.href,argv[1]+'/api/campaigns/campaign/send-test/'+operationId);
    assert.equal(options.method,'GET');
    assert.equal(options.redirect,'error');
    assert.equal(options.body,undefined);
    assert.equal(options.headers.cookie,'posta_session='+input.session);
  }
  let calls=0;
  for(const [args,data] of [[argv,{email:'private',password:'private'}],[argv,{...input,tenant:'other'}],
    [[...argv,'--operation',id],input],[[argv[0],argv[1],'..',id],input],
    [[argv[0],'http://example.invalid','campaign',id],input],[argv.slice(0,3),input]]) {
    await assert.rejects(run(args,data,async()=>{calls++;}));
  }
  assert.equal(calls,0);
});
