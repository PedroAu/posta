#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

// A sessão é fornecida somente por stdin; tenant e ator vêm da sessão na API.
export async function run(argv, input, fetcher = fetch) {
  const [command, base, campaign, revision, ...extra] = argv;
  if (!['review', 'inspect', 'approve'].includes(command) || !base || !campaign || extra.length || (command === 'review' ? revision !== undefined : !revision)) {
    throw new Error('Uso: review <url> <campanha> ou inspect|approve <url> <campanha> <revisão>; JSON de sessão via stdin');
  }
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('URL deve ser uma origem HTTPS ou HTTP de loopback');
  }
  let session = input?.session;
  let ephemeral = false;
  if (!session && typeof input?.email === 'string' && typeof input?.password === 'string') {
    const login = await fetcher(new URL('/api/auth/login', url), {
      method: 'POST', redirect: 'error',
      headers: { origin: url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: input.email, password: input.password }),
    });
    if (!login.ok) throw new Error('Autenticação recusada');
    const cookies = login.headers.getSetCookie?.() ?? [login.headers.get('set-cookie') || ''];
    session = cookies.map((cookie) => /^posta_session=([a-f0-9]{64})(?:;|$)/.exec(cookie)?.[1]).find(Boolean);
    if (!session) throw new Error('Sessão inválida');
    ephemeral = true;
  }
  if (typeof session !== 'string' || !/^[a-f0-9]{64}$/.test(session)) throw new Error('Sessão inválida');
  const root = `/api/campaigns/${encodeURIComponent(campaign)}/revisions`;
  const path = command === 'review' ? root : `${root}/${encodeURIComponent(revision)}${command === 'approve' ? '/approve' : ''}`;
  const body = command === 'review' ? { purpose: input.purpose, windowStart: input.windowStart, windowEnd: input.windowEnd } : {};
  let result;
  let operationError;
  try {
  const response = await fetcher(new URL(path, url), {
    method: command === 'inspect' ? 'GET' : 'POST',
    redirect: 'error',
    headers: { cookie: `posta_session=${session}`, origin: url.origin, ...(command === 'inspect' ? {} : { 'content-type': 'application/json' }) },
    ...(command === 'inspect' ? {} : { body: JSON.stringify(body) }),
  });
  result = await response.json();
  if (!response.ok) throw new Error(`API recusou a operação (HTTP ${response.status})`);
  } catch (error) {
    operationError = error;
  }
  if (ephemeral) {
    const logout = await fetcher(new URL('/api/auth/logout', url), { method: 'POST', redirect: 'error', headers: { cookie: `posta_session=${session}`, origin: url.origin } });
    if (!logout.ok) throw new Error('Não foi possível revogar a sessão temporária');
  }
  if (operationError) throw operationError;
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await run(process.argv.slice(2), JSON.parse(readFileSync(0, 'utf8')));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stderr.write('Operação recusada. Confira argumentos, sessão e permissões.\n');
    process.exitCode = 1;
  }
}
