#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {campaignRevisionOperationIdValid, captureCampaignRevisionWritePayload, encodeCampaignRevisionWriteReply, validateCampaignRevisionWriteRejection} from '../server/campaign-revision-write-contract.mjs';
import {campaignRevisionInspectionMaximum, validCampaignRevisionInspectId, validateCampaignRevisionInspection} from '../server/campaign-approval-inspection-contract.mjs';
import {ownerTestInspectOperation,readOwnerTestStatus} from '../server/owner-test-contract.mjs';
import {capturePlainData} from '../server/plain-data.mjs';
import {parseStrictJson} from '../server/intake/strict-json.mjs';

async function readJson(response, maximum) {
  if (!response.body) throw new Error('Resposta vazia.');
  // Count decoded bytes even for compressed or chunked HTTP responses.
  const bytes = Buffer.alloc(maximum);
  let length = 0;
  try {
    for await (const chunk of response.body) {
      if (chunk.byteLength > bytes.length - length) throw new Error('Resposta muito grande.');
      bytes.set(chunk, length);
      length += chunk.byteLength;
    }
    return parseStrictJson(bytes.subarray(0, length), {maxBytes: bytes.length, maxDepth: 5});
  } finally {
    bytes.fill(0, 0, length);
  }
}

const uncertain = () => Object.assign(new Error('Resultado incerto. Repita o mesmo pedido com o mesmo --operation e uma sessão válida.'), {uncertain: true});
const operationError = (status, body) => {
  const reason = status === 409 && ['recovered_cancellation', 'request_conflict'].includes(body?.reason) ? body.reason : undefined;
  const detail = reason === 'recovered_cancellation'
    ? 'Operação cancelada na recuperação. Use outro UUID para uma nova decisão.'
    : reason === 'request_conflict'
      ? 'O UUID já está vinculado a outro pedido.'
      : 'API recusou a operação.';
  return Object.assign(new Error(`${detail} (HTTP ${status})`), {httpStatus: status, reason});
};

async function readReply(response, revision, request, operationId) {
  const {status} = response;
  const operational = operationId !== undefined;
  const rejection = status === 404 || status === 409;
  const expected = request?.action === 'review' ? 201 : 200;
  try {
    if (operational) {
      const echoed = response.headers.get('X-Posta-Operation-Id');
      if (echoed !== null && echoed !== operationId) throw uncertain();
      // Input and authentication can fail before the adapter assigns the ID.
      if ([400, 401, 403, 413].includes(status)) throw operationError(status);
      if (echoed !== operationId || (status !== expected && !rejection)) throw uncertain();
    } else if (!response.ok) {
      throw new Error(`API recusou a operação (HTTP ${status})`);
    } else if (status !== expected) {
      throw new Error(request ? 'Resposta de escrita inválida.' : 'Resposta de inspeção inválida.');
    }
    if (!request) {
      const data = await readJson(response, campaignRevisionInspectionMaximum);
      return {...validateCampaignRevisionInspection(data, revision)};
    }
    // Includes the original purpose restored by the HTTP adapter after FD7.
    const body = await readJson(response, 16 * 1024);
    if (rejection) {
      validateCampaignRevisionWriteRejection(body, status);
      throw operationError(status, body);
    }
    encodeCampaignRevisionWriteReply({status, body}, request);
    return body;
  } finally {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
  }
}

function apiOrigin(base) {
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('URL deve ser uma origem HTTPS ou HTTP de loopback');
  }
  return url;
}

function ownerSessionCookie(headers, secure, startedAt) {
  const cookies = headers.getSetCookie?.() ?? [headers.get('set-cookie')];
  if (cookies.length !== 1 || !cookies[0]) throw new Error();
  const [pair, ...attributes] = cookies[0].split(';');
  const token = /^posta_session=([a-f0-9]{64})$/.exec(pair)?.[1];
  if (!token) throw new Error();
  const seen = new Set();
  let maxAge;
  let expires = Infinity;
  for (const attribute of attributes) {
    const [, name, value] = /^([a-z-]+)(?:=(.*))?$/i.exec(attribute.trim()) ?? [];
    const key = name?.toLowerCase();
    if (seen.has(key)) throw new Error();
    seen.add(key);
    if (key === 'max-age' && /^[1-9][0-9]{0,5}$/.test(value)) maxAge = Number(value);
    else if (key === 'expires' && value) {
      expires = Date.parse(value);
      if (!Number.isFinite(expires) || new Date(expires).toUTCString() !== value) throw new Error();
    } else if (!(key === 'httponly' && value === undefined ||
                 key === 'secure' && secure && value === undefined ||
                 key === 'path' && value === '/' ||
                 key === 'samesite' && value?.toLowerCase() === 'strict')) throw new Error();
  }
  if (!seen.has('httponly') || !seen.has('path') || !seen.has('samesite') ||
      (secure && !seen.has('secure')) || !maxAge || maxAge > 7 * 86400) throw new Error();
  // Bound the local lifetime even when the server's clock is ahead.
  const expiresAt = Math.min(expires, startedAt + maxAge * 1000);
  if (expiresAt <= Date.now()) throw new Error();
  return Object.freeze({token, expiresAt});
}

// Internal composition only. The CLI prints run() results, so keep login separate.
export async function loginOwnerSession(base, input, operationId, fetcher = fetch) {
  let response;
  try {
    const origin = apiOrigin(base);
    const credentials = capturePlainData(input, ['email', 'password']);
    const {email, password} = credentials;
    if (!campaignRevisionOperationIdValid(operationId) || typeof email !== 'string' || !email.trim() ||
        typeof password !== 'string' || !password || !email.isWellFormed() || !password.isWellFormed() ||
        Array.from(password).length > 200) throw new Error();
    const body = JSON.stringify(credentials);
    if (Buffer.byteLength(body) > 8192) throw new Error();
    const endpoint = new URL('/api/auth/login', origin).href;
    const startedAt = Date.now();
    response = await fetcher(new URL(endpoint), {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(40000),
      headers: {origin: origin.origin, 'content-type': 'application/json', 'x-posta-operation-id': operationId},
      body,
    });
    if (response.status !== 200 || response.redirected || (response.url && response.url !== endpoint) ||
        response.headers.get('x-posta-operation-id') !== operationId ||
        response.headers.get('cache-control')?.toLowerCase() !== 'no-store') throw new Error();
    const result = await readJson(response, 4096);
    if (result?.ok !== true || Object.keys(result).length !== 1) throw new Error();
    return ownerSessionCookie(response.headers, origin.protocol === 'https:', startedAt);
  } catch {
    throw new Error('Autenticação recusada ou indisponível.');
  } finally {
    if (response && !response.bodyUsed) await response.body?.cancel().catch(() => {});
  }
}

// Internal composition only, like loginOwnerSession. One POST with the
// caller's UUID; a lost reply is retried by the caller with the same UUID.
export async function logoutOwnerSession(base, session, operationId, fetcher = fetch) {
  let response, terminal;
  try {
    const origin = apiOrigin(base);
    if (!campaignRevisionOperationIdValid(operationId) || typeof session !== 'string' ||
        !/^[a-f0-9]{64}$/.test(session)) throw new Error();
    const endpoint = new URL('/api/auth/logout', origin).href;
    response = await fetcher(new URL(endpoint), {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(40000),
      headers: {origin: origin.origin, cookie: `posta_session=${session}`,
        'content-type': 'application/json', 'x-posta-operation-id': operationId},
      body: '{}',
    });
    if (response.redirected || (response.url && response.url !== endpoint) ||
        response.headers.get('x-posta-operation-id') !== operationId ||
        response.headers.get('cache-control')?.toLowerCase() !== 'no-store') throw new Error();
    // 401 and 409 are decided before any effect: retrying cannot succeed.
    if (response.status === 401) terminal = 'Sessão inválida, expirada ou já encerrada. Não repita.';
    if (response.status === 409) terminal = 'O UUID já está vinculado a outro pedido. Não repita.';
    if (response.status !== 200) throw new Error();
    const result = await readJson(response, 4096);
    if (result?.ok !== true || Object.keys(result).length !== 1) throw new Error();
    // The server must clear the cookie it issued, never set a new one.
    const cleared = (response.headers.getSetCookie?.() ?? []).filter(cookie => cookie.startsWith('posta_session='));
    if (cleared.length !== 1 || !/^posta_session=;/.test(cleared[0])) throw new Error();
    return Object.freeze({revoked: true});
  } catch {
    if (terminal) throw Object.assign(new Error(terminal), {terminal: true, httpStatus: response.status});
    throw new Error('Encerramento recusado ou indisponível. Repita com a mesma operação.');
  } finally {
    if (response && !response.bodyUsed) await response.body?.cancel().catch(() => {});
  }
}

// Deliberately separate from review/approve retries, login and logout.
// A missing result never authorizes sending the message again.
async function testStatus(argv, input, fetcher) {
  let response;
  try {
    const [,base,campaign,operationId] = argv;
    if (argv.length !== 4 || !validCampaignRevisionInspectId(campaign) || ['.','..'].includes(campaign) ||
        !campaignRevisionOperationIdValid(operationId) || Object.keys(input).length !== 1 ||
        typeof input.session !== 'string' || !/^[a-f0-9]{64}$/.test(input.session)) throw new Error();
    const url = new URL(`/api/campaigns/${encodeURIComponent(campaign)}/send-test/${operationId}`,apiOrigin(base));
    response = await fetcher(url, {
      method:'GET', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(40000),
      headers:{cookie:`posta_session=${input.session}`},
    });
    if (response.status !== 200) throw new Error();
    const request = {operation:ownerTestInspectOperation,operationId,payload:{campaign}};
    return readOwnerTestStatus(request,await readJson(response,4096));
  } catch {
    throw Object.assign(new Error('Resultado indisponível. Não repita o envio.'),{uncertain:true});
  } finally {
    if (response && !response.bodyUsed) await response.body?.cancel().catch(()=>{});
  }
}

// A sessão é fornecida somente por stdin; tenant e ator vêm da sessão na API.
export async function run(argv, input, fetcher = fetch) {
  if (argv[0] === 'test-status') return testStatus(argv,input,fetcher);
  const flag = argv.indexOf('--operation');
  const operationId = flag === -1 ? undefined : argv[flag + 1];
  const [command, base, campaign, revision, ...extra] = flag === -1 ? argv : argv.slice(0, flag);
  if (flag !== -1 && (flag !== argv.length - 2 || command === 'inspect' ||
      !campaignRevisionOperationIdValid(operationId) || !validCampaignRevisionInspectId(campaign))) {
    throw new Error('Use --operation <UUID v4> após os argumentos de review ou approve.');
  }
  if (!['review', 'inspect', 'approve'].includes(command) || !base || !campaign || extra.length || (command === 'review' ? revision !== undefined : !revision)) {
    throw new Error('Uso: review <url> <campanha> ou inspect|approve <url> <campanha> <revisão>; escritas operacionais usam --operation <UUID>; JSON via stdin');
  }
  if ([campaign, revision].some(id => id === '.' || id === '..')) throw new Error('Identificador inválido.');
  const url = apiOrigin(base);
  const legacyBody = command === 'review' ? {purpose: input?.purpose, windowStart: input?.windowStart, windowEnd: input?.windowEnd} : {};
  const request = command === 'inspect' ? undefined : captureCampaignRevisionWritePayload(
    command === 'review' ? {action: command, ...legacyBody} : {action: command, revision},
  );
  const operationalBody = operationId === undefined ? undefined : request;
  let session = input?.session;
  let ephemeral = false;
  if (!session && typeof input?.email === 'string' && typeof input?.password === 'string') {
    const login = await fetcher(new URL('/api/auth/login', url), {
      method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(40000),
      headers: { origin: url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: input.email, password: input.password }),
    });
    await login.body?.cancel().catch(() => {});
    if (!login.ok) throw new Error('Autenticação recusada');
    const cookies = login.headers.getSetCookie?.() ?? [login.headers.get('set-cookie') || ''];
    session = cookies.map((cookie) => /^posta_session=([a-f0-9]{64})(?:;|$)/.exec(cookie)?.[1]).find(Boolean);
    if (!session) throw new Error('Sessão inválida');
    ephemeral = true;
  }
  if (typeof session !== 'string' || !/^[a-f0-9]{64}$/.test(session)) throw new Error('Sessão inválida');
  const root = `/api/campaigns/${encodeURIComponent(campaign)}`;
  const revisions = `${root}/revisions`;
  const path = operationalBody ? `${root}/revision-operations/${operationId}`
    : command === 'review' ? revisions : `${revisions}/${encodeURIComponent(revision)}${command === 'approve' ? '/approve' : ''}`;
  let result;
  let failed;
  try {
    const response = await fetcher(new URL(path, url), {
      method: command === 'inspect' ? 'GET' : 'POST',
      redirect: 'error',
      headers: {cookie: `posta_session=${session}`, origin: url.origin, ...(command === 'inspect' ? {} : {'content-type': 'application/json'})},
      ...(command === 'inspect' ? {} : {body: JSON.stringify(operationalBody ?? legacyBody)}),
      signal: AbortSignal.timeout(40000),
    });
    result = await readReply(response, revision, request, operationId);
  } catch (error) {
    failed = operationalBody && !error?.httpStatus && !error?.uncertain ? uncertain() : error;
  }
  if (ephemeral) {
    try {
      const logout = await fetcher(new URL('/api/auth/logout', url), {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(40000), headers: {cookie: `posta_session=${session}`, origin: url.origin}});
      await logout.body?.cancel().catch(() => {});
      if (!logout.ok) throw new Error('Não foi possível revogar a sessão temporária');
    } catch (error) {
      if (!operationalBody) throw error;
      if (!failed) throw uncertain();
    }
  }
  if (failed) throw failed;
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length === 3 && process.argv[2] === '--help') {
      process.stdout.write([
        'review <origem> <campanha> [--operation <UUID>]',
        'inspect <origem> <campanha> <revisão>',
        'approve <origem> <campanha> <revisão> [--operation <UUID>]',
        'test-status <origem> <campanha> <UUID original>',
        'Para test-status, forneça apenas session no JSON da entrada padrão.',
        'A consulta lê o registro local. Em caso de dúvida, não repita o envio.',
      ].join('\n')+'\n');
    } else {
      const result = await run(process.argv.slice(2), parseStrictJson(readFileSync(0)));
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }
  } catch (error) {
    const message = error?.uncertain || error?.httpStatus ? error.message : 'Operação recusada. Confira argumentos, sessão e permissões.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
