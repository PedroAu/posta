import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const transpile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const url = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
test('QA queue ownership404 retires old UUID before the next manual attempt', async () => {
  const saved = { fetch: globalThis.fetch, storage: globalThis.sessionStorage }, store = new Map(), requests = [];
  globalThis.sessionStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) };
  globalThis.fetch = async (_path, options) => { requests.push(options.headers['X-Posta-Operation-Id']); return new Response(JSON.stringify({ error: 'Resultado indisponível.' }), { status: 404 }); };
  try {
    const queue = url(transpile('../src/queue-operation.ts')), auth = url(transpile('../src/auth-operation.ts'));
    const source = transpile('../src/api.ts').replace('"./queue-operation"', JSON.stringify(queue)).replace('"./auth-operation"', JSON.stringify(auth));
    const { api } = await import(url(source));
    await assert.rejects(api('/campaigns/campaign/pause', 'POST', {}));
    assert.equal(requests.length, 1, 'no automatic retry');
    await assert.rejects(api('/campaigns/campaign/pause', 'POST', {}));
    assert.notEqual(requests[0], requests[1], '404 for the previous actor must not pin the next manual intention forever');
  } finally { globalThis.fetch = saved.fetch; if (saved.storage === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = saved.storage; }
});
