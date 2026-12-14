#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {campaignRevisionOperationIdValid, captureCampaignRevisionWritePayload, encodeCampaignRevisionWriteReply, validateCampaignRevisionWriteRejection} from '../server/campaign-revision-write-contract.mjs';
import {campaignRevisionInspectionMaximum, validCampaignRevisionInspectId, validateCampaignRevisionInspection} from '../server/campaign-approval-inspection-contract.mjs';
import {parseStrictJson} from '../server/intake/strict-json.mjs';

async function readInspection(response, revision) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    if (!response.ok) throw new Error(`API recusou a operação (HTTP ${response.status})`);
    throw new Error('Resposta de inspeção inválida.');
  }
  // Count decoded bytes even for compressed or chunked HTTP responses.
  const bytes = Buffer.alloc(campaignRevisionInspectionMaximum);
  let length = 0;
  try {
    for await (const chunk of response.body) {
      if (chunk.byteLength > bytes.length - length) throw new Error('Resposta de inspeção muito grande.');
      bytes.set(chunk, length);
      length += chunk.byteLength;
    }
    const data = parseStrictJson(bytes.subarray(0, length), {maxBytes: bytes.length, maxDepth: 5});
    return {...validateCampaignRevisionInspection(data, revision)};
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

// A sessão é fornecida somente por stdin; tenant e ator vêm da sessão na API.
export async function run(argv, input, fetcher = fetch) {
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
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('URL deve ser uma origem HTTPS ou HTTP de loopback');
  }
  const legacyBody = command === 'review' ? {purpose: input?.purpose, windowStart: input?.windowStart, windowEnd: input?.windowEnd} : {};
  const operationalBody = operationId === undefined ? undefined : captureCampaignRevisionWritePayload(
    command === 'review' ? {action: command, ...legacyBody} : {action: command, revision},
  );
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
      ...(operationalBody || command === 'inspect' ? {signal: AbortSignal.timeout(40000)} : {}),
    });
    if (operationalBody && response.status >= 500) throw uncertain();
    result = command === 'inspect' ? await readInspection(response, revision) : await response.json();
    if (!response.ok) {
      if (operationalBody) {
        if ([404, 409].includes(response.status)) validateCampaignRevisionWriteRejection(result, response.status);
        throw operationError(response.status, result);
      }
      throw new Error(`API recusou a operação (HTTP ${response.status})`);
    }
    if (operationalBody) {
      if (response.status !== (command === 'review' ? 201 : 200)) throw uncertain();
      encodeCampaignRevisionWriteReply({status: response.status, body: result}, operationalBody);
    }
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
    const result = await run(process.argv.slice(2), JSON.parse(readFileSync(0, 'utf8')));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const message = error?.uncertain || error?.httpStatus ? error.message : 'Operação recusada. Confira argumentos, sessão e permissões.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
